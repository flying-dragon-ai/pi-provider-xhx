/**
 * Streaming entry point.
 *
 * Two upstream paths, tried in order:
 *
 *   1. `/llm/v2/chat/completions` with `stream: true`. Verified against the live
 *      gateway: it answers real SSE frames, so text, thinking and tool calls are
 *      forwarded as they arrive and the first token lands in seconds.
 *   2. `/llm/v1/chat/completions` without streaming. v2 sits behind a risk
 *      control that can answer `429` / `code 200108` and block the account, and
 *      v1's own streaming path is broken upstream (it answers
 *      `invalid upstream stream response` inside an SSE frame). v1 non-streaming
 *      always works, so it is the safety net.
 *
 * The fallback is only taken before any content event is emitted, so a stream
 * that dies mid-answer surfaces as an error instead of silently restarting.
 * A refusal is remembered for a while so later turns skip the failing path.
 */

import { createHash } from "node:crypto";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type ImageContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type Tool,
	type ToolCall,
	type TranscriptContext,
	type Usage,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai/compat";
import { parseToolCallArguments } from "@earendil-works/pi-ai/utils/json-parse";
import { resolveTranscript, resolveTranscriptTools } from "@earendil-works/pi-ai/utils/transcript";
import { llmBase, llmBaseV1, resolveOrigin } from "./constants.ts";
import { describeError, isTimeoutFailure, isTransportFailure } from "./errors.ts";
import { chatHeaders } from "./chat-headers.ts";
import { jwtUserId } from "./jwt.ts";

function envInt(env: Record<string, string> | undefined, key: string): number | undefined {
	const raw = (env?.[key] ?? process.env[key])?.trim();
	const parsed = raw ? Number(raw) : Number.NaN;
	const integer = Math.trunc(parsed);
	return Number.isFinite(parsed) && integer > 0 ? integer : undefined;
}

/** Like `envInt`, but `0` is meaningful: it turns the feature off. */
function envMs(env: Record<string, string> | undefined, key: string): number | undefined {
	const raw = (env?.[key] ?? process.env[key])?.trim();
	if (raw === undefined || raw === "") return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : undefined;
}

function minRequestIntervalMs(env?: Record<string, string>): number {
	const raw = (env?.XHX_MIN_INTERVAL_MS ?? process.env.XHX_MIN_INTERVAL_MS)?.trim();
	const parsed = raw ? Number(raw) : Number.NaN;
	return Number.isFinite(parsed) && parsed >= 0 ? Math.max(0, Math.trunc(parsed)) : 400;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
	const activeSignal = signal;
	if (activeSignal.aborted) return Promise.reject(activeSignal.reason ?? new Error("Request was aborted"));
	return new Promise((resolve, reject) => {
		const timer = setTimeout(onDone, ms);
		function cleanup() {
			clearTimeout(timer);
			activeSignal.removeEventListener("abort", onAbort);
		}
		function onDone() {
			cleanup();
			resolve();
		}
		function onAbort() {
			cleanup();
			reject(activeSignal.reason ?? new Error("Request was aborted"));
		}
		activeSignal.addEventListener("abort", onAbort, { once: true });
		if (activeSignal.aborted) onAbort();
	});
}

let lastRequestAt = 0;
let throttleQueue: Promise<void> = Promise.resolve();

async function throttle(signal?: AbortSignal, env?: Record<string, string>): Promise<void> {
	if (signal?.aborted) throw signal.reason ?? new Error("Request was aborted");
	const interval = minRequestIntervalMs(env);
	if (interval <= 0) return;
	const run = throttleQueue.then(async () => {
		if (signal?.aborted) throw signal.reason ?? new Error("Request was aborted");
		const wait = lastRequestAt + interval - Date.now();
		if (wait > 0) await sleep(wait, signal);
		lastRequestAt = Date.now();
	});
	// A cancelled waiter must not poison the queue for every later request.
	throttleQueue = run.catch(() => {});
	await run;
}

function requestTimeoutMs(env?: Record<string, string>): number {
	const raw = (env?.XHX_TIMEOUT_MS ?? process.env.XHX_TIMEOUT_MS)?.trim();
	const parsed = raw ? Number(raw) : Number.NaN;
	const integer = Math.trunc(parsed);
	return Number.isFinite(parsed) && integer > 0 ? integer : 600_000;
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(Math.max(1, Math.trunc(timeoutMs)));
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}


/** The gateway's thinking field, mapped from pi's level through the model's map. */
function thinkingValue(model: Model<Api>, level: SimpleStreamOptions["reasoning"]): string | undefined {
	const map = model.thinkingLevelMap;
	if (!map) return undefined;
	// pi has no "off" level: an absent level means the user turned thinking off.
	// The official client's rule (1.3.2, `stripReservedLocalAgentMeta`): send an
	// explicit "off" only when the model can disable thinking, because omitting
	// the field delegates to a gateway default that may enable reasoning. For a
	// model that cannot disable it, omit the field and let `default_level` apply —
	// sending the floor instead is a shape the client never produces.
	if (!level) return map.off === "off" ? "off" : undefined;
	const mapped = map[level];
	return typeof mapped === "string" && mapped !== "" ? mapped : undefined;
}

function textOf(content: string | TextContent[]): string {
	return typeof content === "string" ? content : content.map((part) => part.text).join("\n");
}

function imageUrl(part: ImageContent): string {
	return `data:${part.mimeType};base64,${part.data}`;
}

type OpenAIMessage = Record<string, unknown>;

/** Convert pi's transcript into the OpenAI chat shape the gateway accepts. */
export function toOpenAIMessages(messages: readonly Message[]): OpenAIMessage[] {
	const out: OpenAIMessage[] = [];
	for (const message of messages) {
		if (message.role === "system") {
			const sections = message.sections
				? Object.entries(message.sections)
						.filter(([, value]) => value !== null)
						.map(([name, value]) => `${name}: ${value}`)
						.join("\n")
				: "";
			const body = [textOf(message.content), sections].filter((part) => part !== "").join("\n\n");
			if (body !== "") out.push({ role: "system", content: body });
			continue;
		}
		if (message.role === "user") {
			if (typeof message.content === "string") {
				out.push({ role: "user", content: message.content });
			} else {
				out.push({
					role: "user",
					content: message.content.map((part) =>
						part.type === "text"
							? { type: "text", text: part.text }
							: { type: "image_url", image_url: { url: imageUrl(part) } },
					),
				});
			}
			continue;
		}
		if (message.role === "assistant") {
			const text = message.content
				.filter((part): part is TextContent => part.type === "text")
				.map((part) => part.text)
				.join("");
			const thinking = message.content
				.filter((part) => part.type === "thinking")
				.map((part) => (part as { thinking: string }).thinking)
				.join("\n");
			const toolCalls = message.content
				.filter((part): part is ToolCall => part.type === "toolCall")
				.map((call) => ({
					id: call.id,
					type: "function",
					function: { name: call.name, arguments: JSON.stringify(call.arguments) },
				}));
			if (text === "" && toolCalls.length === 0) continue;
			const entry: OpenAIMessage = { role: "assistant", content: text };
			if (thinking !== "") entry.reasoning_content = thinking;
			if (toolCalls.length > 0) entry.tool_calls = toolCalls;
			out.push(entry);
			continue;
		}
		const result = message.content
			.filter((part): part is TextContent => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		out.push({
			role: "tool",
			tool_call_id: message.toolCallId,
			content: result === "" ? (message.isError ? "error" : "") : result,
		});
	}
	return out;
}

/** Convert pi's tool declarations into OpenAI function tools. */
export function toOpenAITools(tools: readonly Tool[]): unknown[] {
	return tools.map((tool) => ({
		type: "function",
		function: { name: tool.name, description: tool.description, parameters: tool.parameters },
	}));
}

interface CompletionUsage {
	prompt_tokens?: number;
	completion_tokens?: number;
	total_tokens?: number;
	prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
	completion_tokens_details?: { reasoning_tokens?: number };
}

interface CompletionResponse {
	id?: string;
	model?: string;
	choices: {
		finish_reason?: string | null;
		message: {
			content?: string | null;
			reasoning_content?: string | null;
			tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
		};
	}[];
	usage?: CompletionUsage;
}

interface StreamDelta {
	content?: string | null;
	reasoning_content?: string | null;
	tool_calls?: {
		index?: number;
		id?: string;
		function?: { name?: string; arguments?: string };
	}[];
}

interface StreamChunk {
	id?: string;
	model?: string;
	choices?: { index?: number; delta?: StreamDelta; finish_reason?: string | null }[];
	usage?: CompletionUsage;
	code?: number | string;
	message?: string;
	msg?: string;
	error?: { message?: string };
	status?: { code?: number | string; message?: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseCompletion(raw: string): CompletionResponse {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new Error(`响应不是合法 JSON：${raw.slice(0, 200)}`);
	}
	if (!isRecord(value)) throw new Error("上游响应不是 JSON 对象");

	const code = value.code;
	if ((typeof code === "number" && code !== 0) || (typeof code === "string" && code !== "" && code !== "0")) {
		const error = isRecord(value.error) ? value.error : {};
		const detail = value.message ?? value.msg ?? error.message ?? "";
		throw new Error(`上游错误：code=${String(code)} ${String(detail)}`.trim());
	}
	if (!Array.isArray(value.choices) || value.choices.length === 0 || !isRecord(value.choices[0])) {
		throw new Error(`上游响应缺少 choices：${raw.slice(0, 200)}`);
	}
	const choice = value.choices[0];
	if (!isRecord(choice.message)) throw new Error("上游响应缺少 choices[0].message");
	if (choice.finish_reason !== undefined && choice.finish_reason !== null && typeof choice.finish_reason !== "string") {
		throw new Error("上游 finish_reason 不是字符串");
	}
	for (const field of ["content", "reasoning_content"] as const) {
		const fieldValue = choice.message[field];
		if (fieldValue !== undefined && fieldValue !== null && typeof fieldValue !== "string") {
			throw new Error(`上游 message.${field} 不是字符串`);
		}
	}
	if (choice.message.tool_calls !== undefined) {
		if (!Array.isArray(choice.message.tool_calls)) throw new Error("上游 message.tool_calls 不是数组");
		for (const call of choice.message.tool_calls) {
			if (!isRecord(call)) throw new Error("上游 tool_call 不是对象");
			if (call.id !== undefined && typeof call.id !== "string") throw new Error("上游 tool_call.id 不是字符串");
			if (call.function !== undefined && !isRecord(call.function)) throw new Error("上游 tool_call.function 不是对象");
			if (isRecord(call.function)) {
				if (call.function.name !== undefined && typeof call.function.name !== "string") {
					throw new Error("上游 tool_call.function.name 不是字符串");
				}
				if (call.function.arguments !== undefined && typeof call.function.arguments !== "string") {
					throw new Error("上游 tool_call.function.arguments 不是字符串");
				}
			}
		}
	}
	return value as unknown as CompletionResponse;
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function tokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function usageFrom(usage: CompletionUsage | undefined): Usage {
	const source = usage ?? {};
	const prompt = tokenCount(source.prompt_tokens);
	const cacheRead = tokenCount(source.prompt_tokens_details?.cached_tokens);
	const cacheWrite = tokenCount(source.prompt_tokens_details?.cache_write_tokens);
	const input = Math.max(0, prompt - cacheRead - cacheWrite);
	const output = tokenCount(source.completion_tokens);
	const result: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	if (source.completion_tokens_details) {
		result.reasoning = tokenCount(source.completion_tokens_details.reasoning_tokens);
	}
	return result;
}

function finishStopReason(reason: string | null | undefined): "stop" | "length" | "toolUse" {
	switch (reason) {
		case "stop":
		case "end":
			return "stop";
		case "length":
			return "length";
		case "function_call":
		case "tool_calls":
			return "toolUse";
		case undefined:
		case null:
			throw new Error("上游响应缺少 finish_reason");
		default:
			throw new Error(`Provider finish_reason: ${reason}`);
	}
}

function describeFailure(error: unknown, timeoutMs: number): string {
	const message = describeError(error);
	// The park message is already complete and describes a request that was never
	// sent; appending the upstream explanation would contradict it.
	if (error instanceof AccountParkedError) return message;
	if (message.includes("200109")) {
		return `${message}\n\nThe gateway's risk control has temporarily restricted this account for abnormal usage or non-official client access. The restriction lifts on its own after a few hours and cannot be appealed early. Retrying inside that window only adds flagged traffic — wait it out, or sign in with another account.\n\nSince 1.2.0 the chat request carries the official desktop 1.3.2 identity, so a restriction raised by an older half-fingerprint request cannot recur. A block that is still active was issued before the fix and has to expire on its own.`;
	}
	if (message.includes("200108")) {
		return `${message}\n\nThe gateway has flagged this account for abnormal usage and blocked model calls. It does not clear on its own in a reasonable time: open the 小浣熊 app, click the avatar in the bottom-left, choose 「问题反馈」 and ask them to lift the restriction — or sign in with another account.`;
	}
	if (GATEWAY_FAILURE_TEXT.test(message)) {
		return `${message}\n\n上游网关（nginx）在转发请求时失败，不是模型或账号的问题。通常是网关侧的短暂故障，重试即可；连续出现说明网关正在维护或过载，等几分钟再试。`;
	}
	if (isTimeoutFailure(message)) {
		return `${message}\n\n上游在 ${timeoutMs}ms 内没有返回完整响应。可用 XHX_TIMEOUT_MS 调整上限。`;
	}
	if (isTransportFailure(message)) {
		return `${message}\n\n到网关的连接在响应完成前被中断。常见原因：本地代理的空闲超时（xaiproxy-bridge 的 PI_PROXY_IDLE_TIMEOUT）、上游网关超时、或网络抖动。`;
	}
	return message;
}

function errorEvent(model: Model<Api>, message: string): AssistantMessageEvent {
	return {
		type: "error",
		reason: "error",
		error: {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "error",
			errorMessage: message,
			timestamp: Date.now(),
		},
	};
}

function abortedEvent(model: Model<Api>): AssistantMessageEvent {
	return {
		type: "error",
		reason: "aborted",
		error: {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "aborted",
			errorMessage: "Request was aborted",
			timestamp: Date.now(),
		},
	};
}

/**
 * A refused streaming attempt is remembered so later turns skip it instead of
 * paying a failed round trip every time. A risk-control block is remembered for
 * longer than a plain protocol failure.
 */
const STREAM_VERDICT_TTL_MS = 10 * 60 * 1000;
const STREAM_BLOCKED_TTL_MS = 30 * 60 * 1000;
let streamingDisabledUntil = 0;

function streamingAllowed(): boolean {
	return Date.now() >= streamingDisabledUntil;
}

function disableStreaming(ttlMs = STREAM_VERDICT_TTL_MS): void {
	streamingDisabledUntil = Date.now() + ttlMs;
}

/** Test seam: forget a remembered streaming verdict. */
export function resetStreamingVerdict(): void {
	streamingDisabledUntil = 0;
}

/**
 * `200109` is an account-level restriction with a measured lifetime: still
 * blocked at 2h33m, recovered by 3h21m (Coding2API, 2026-12-07). Every request
 * sent inside that window is more flagged traffic, so the account is parked
 * locally instead of re-probing the gateway on each turn.
 *
 * Keyed by the account, not the token: pi rotates the access token on its own
 * schedule, and a rotation must not silently drop the park and send a probe to
 * a restricted account. Signing in with another account still gets its own key,
 * so it does not inherit this cooldown. In memory only — a restart costs one
 * probe, which is the right trade against a stale on-disk block.
 */
const RESTRICTION_TTL_MS = 3.5 * 60 * 60 * 1000;
const restrictions = new Map<string, number>();

function restrictionKey(apiKey: string): string {
	const account = jwtUserId(apiKey);
	if (account !== "") return `account:${account}`;
	return `token:${createHash("sha256").update(apiKey).digest("hex").slice(0, 16)}`;
}

function restrictionRemainingMs(apiKey: string, env?: Record<string, string>): number {
	const override = envMs(env, "XHX_RESTRICTION_COOLDOWN_MS");
	if (override === 0) return 0;
	const until = restrictions.get(restrictionKey(apiKey));
	return until === undefined ? 0 : Math.max(0, until - Date.now());
}

function armRestriction(apiKey: string, env?: Record<string, string>): void {
	const ttl = envMs(env, "XHX_RESTRICTION_COOLDOWN_MS") ?? RESTRICTION_TTL_MS;
	if (ttl <= 0) return;
	restrictions.set(restrictionKey(apiKey), Date.now() + ttl);
}

/** Test seam: forget every remembered account restriction. */
export function resetRestrictions(): void {
	restrictions.clear();
}

/**
 * The account is parked locally, so no request was sent. This is deliberately
 * its own error type: the message must not claim an HTTP status or an upstream
 * body it never received, and `describeFailure` must not bolt the upstream
 * `200109` explanation onto it a second time.
 */
class AccountParkedError extends Error {
	constructor(readonly remainingMs: number) {
		super(
			`账号处于本地冷却，本次请求没有发往网关。剩余 ${Math.ceil(remainingMs / 60_000)} 分钟` +
				`（约 ${new Date(Date.now() + remainingMs).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })} 解除）。\n\n` +
				"上一次请求被上游以 200109 拒绝，账号级限制期间继续请求只会增加被标记的流量，所以本地先停手。" +
				"换号（/login xhx）或等窗口结束；要立刻重试可设 XHX_RESTRICTION_COOLDOWN_MS=0。\n\n" +
				"解除后发出的请求形态：官方桌面端 1.3.2（raccoon-work / Electron 41.0.1）。",
		);
		this.name = "AccountParkedError";
	}
}

/**
 * The gateway refused the account itself. Thrown instead of falling back so a
 * restricted account is not hit a second time on the v1 route in the same turn.
 */
class RiskBlockError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RiskBlockError";
	}
}
function looksLikeBrokenStream(text: string): boolean {
	if (/invalid upstream stream response/i.test(text)) return true;
	try {
		const value: unknown = JSON.parse(text);
		if (!isRecord(value)) return false;
		const code = value.code ?? (isRecord(value.status) ? value.status.code : undefined);
		return (typeof code === "number" && code !== 0) || (typeof code === "string" && code !== "" && code !== "0");
	} catch {
		return false;
	}
}

/** Business codes the gateway uses to refuse an account, not a request. */
const RISK_BLOCK_CODES = ["200108", "200109"];

/** True when the frame carries the gateway's risk-control block. */
function isRiskBlock(code: unknown, detail: string): boolean {
	return RISK_BLOCK_CODES.some((blocked) => String(code) === blocked || detail.includes(blocked));
}

/** Yield the payload of every `data:` line in an SSE body. */
async function* ssePayloads(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline).replace(/\r$/, "");
				buffer = buffer.slice(newline + 1);
				if (line.startsWith("data:")) yield line.slice(5).trim();
				newline = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		const tail = buffer.replace(/\r$/, "");
		if (tail.startsWith("data:")) yield tail.slice(5).trim();
	} finally {
		reader.releaseLock();
	}
}

interface StreamState {
	output: AssistantMessage;
	started: boolean;
	textBlock?: { type: "text"; text: string };
	thinkingBlock?: { type: "thinking"; thinking: string; thinkingSignature: string };
	toolBlocks: Map<number, { block: ToolCall; args: string }>;
	finishReason?: string | null;
	usage?: CompletionUsage;
}

function ensureStarted(state: StreamState, stream: AssistantMessageEventStream): void {
	if (state.started) return;
	state.started = true;
	stream.push({ type: "start", partial: state.output });
}

function appendText(state: StreamState, stream: AssistantMessageEventStream, delta: string): void {
	ensureStarted(state, stream);
	if (!state.textBlock) {
		const block = { type: "text" as const, text: "" };
		state.output.content.push(block);
		state.textBlock = block;
		stream.push({ type: "text_start", contentIndex: state.output.content.length - 1, partial: state.output });
	}
	state.textBlock.text += delta;
	stream.push({
		type: "text_delta",
		contentIndex: state.output.content.length - 1,
		delta,
		partial: state.output,
	});
}

function appendThinking(state: StreamState, stream: AssistantMessageEventStream, delta: string): void {
	ensureStarted(state, stream);
	if (!state.thinkingBlock) {
		const block = { type: "thinking" as const, thinking: "", thinkingSignature: "reasoning_content" };
		state.output.content.push(block);
		state.thinkingBlock = block;
		stream.push({ type: "thinking_start", contentIndex: state.output.content.length - 1, partial: state.output });
	}
	state.thinkingBlock.thinking += delta;
	stream.push({
		type: "thinking_delta",
		contentIndex: state.output.content.length - 1,
		delta,
		partial: state.output,
	});
}

function appendToolCall(
	state: StreamState,
	stream: AssistantMessageEventStream,
	index: number,
	call: NonNullable<StreamDelta["tool_calls"]>[number],
): void {
	ensureStarted(state, stream);
	let entry = state.toolBlocks.get(index);
	if (!entry) {
		const block: ToolCall = {
			type: "toolCall",
			id: call.id ?? `call_${index}`,
			name: call.function?.name ?? "",
			arguments: {},
		};
		state.output.content.push(block);
		entry = { block, args: "" };
		state.toolBlocks.set(index, entry);
		stream.push({ type: "toolcall_start", contentIndex: state.output.content.length - 1, partial: state.output });
	}
	if (call.id && entry.block.id.startsWith("call_")) entry.block.id = call.id;
	if (call.function?.name && entry.block.name === "") entry.block.name = call.function.name;
	const fragment = call.function?.arguments ?? "";
	if (fragment !== "") {
		entry.args += fragment;
		stream.push({
			type: "toolcall_delta",
			contentIndex: state.output.content.length - 1,
			delta: fragment,
			partial: state.output,
		});
	}
}

function closeBlocks(state: StreamState, stream: AssistantMessageEventStream): void {
	if (state.thinkingBlock) {
		stream.push({
			type: "thinking_end",
			contentIndex: state.output.content.indexOf(state.thinkingBlock),
			content: state.thinkingBlock.thinking,
			partial: state.output,
		});
	}
	if (state.textBlock) {
		stream.push({
			type: "text_end",
			contentIndex: state.output.content.indexOf(state.textBlock),
			content: state.textBlock.text,
			partial: state.output,
		});
	}
	for (const entry of state.toolBlocks.values()) {
		Object.assign(entry.block, parseToolCallArguments(entry.args));
		stream.push({
			type: "toolcall_end",
			contentIndex: state.output.content.indexOf(entry.block),
			toolCall: entry.block,
			partial: state.output,
		});
	}
}

/**
 * Output-budget policy.
 *
 * Thinking tokens are billed against `max_tokens`, so a budget that is too small
 * comes back as `finish_reason=length` with an empty body, and a global ceiling
 * silently truncates long answers. The ceiling therefore comes from the catalog
 * (`model.maxTokens`), never from a constant; the floor only exists to keep an
 * explicitly small budget from starving the answer.
 *
 * `XHX_MAX_TOKENS` overrides the catalog value; the platform's own 400 range
 * corrects it when the value is refused.
 */
const MIN_OUTPUT_TOKENS = 2048;
const ESCALATED_OUTPUT_TOKENS = 8192;


function outputBudget(
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
): number {
	// An explicit XHX_MAX_TOKENS wins over both the request and the catalog: it is
	// the operator's own choice, and the 400-range clamp below corrects it if the
	// platform refuses the value.
	const override = envInt(options?.env, "XHX_MAX_TOKENS");
	const requested = Math.trunc(options?.maxTokens ?? model.maxTokens);
	const base = override ?? (requested > 0 ? requested : model.maxTokens);
	return Math.max(base, MIN_OUTPUT_TOKENS);
}

/**
 * The platform states its accepted range in a 400 body, in two dialects:
 *   Range of max_tokens should be [1, 131072]
 *   max_tokens参数非法：限制数值范围[1,131072]
 * The range varies per model and changes over time, so it is read from the
 * error instead of being hardcoded.
 */
class BudgetRangeError extends Error {
	constructor(
		readonly lo: number,
		readonly hi: number,
		message: string,
	) {
		super(message);
		this.name = "BudgetRangeError";
	}
}

function maxTokensRangeFromError(text: string): { lo: number; hi: number } | undefined {
	const match = /max_tokens[^\[\]]{0,40}\[\s*(\d+)\s*,\s*(\d+)\s*\]/i.exec(text);
	if (!match) return undefined;
	const lo = Number(match[1]);
	const hi = Number(match[2]);
	return Number.isFinite(lo) && Number.isFinite(hi) && hi > 0 ? { lo, hi } : undefined;
}

/**
 * The gateway answers its own failures with an nginx page, not the
 * `{code,message}` envelope: `<html><head><title>502 Bad Gateway</title>…`.
 * Six hundred characters of that markup tells the operator nothing, so the page
 * is reduced to its title and the status keeps its own line.
 */
const HTML_TITLE = /<title>([^<]{0,120})<\/title>/i;

function upstreamFailureText(status: number, raw: string): string {
	const title = HTML_TITLE.exec(raw)?.[1]?.trim();
	if (title !== undefined && title !== "") {
		// nginx titles already carry the status: "502 Bad Gateway".
		return title.startsWith(String(status)) ? `HTTP ${title}` : `HTTP ${status} ${title}`;
	}
	const text = raw.trim();
	return text === "" ? `HTTP ${status}` : `HTTP ${status} ${text.slice(0, 300)}`;
}

/** Gateway statuses that mean "this route failed", not "this request is wrong". */
function isGatewayFailure(status: number): boolean {
	return status === 502 || status === 503 || status === 504 || status === 520 || status === 524;
}

/** The status line `upstreamFailureText` writes for a gateway page. */
const GATEWAY_FAILURE_TEXT = /HTTP (?:502|503|504|520|524)\b/;

/** Throw a typed error when a 400 names the accepted max_tokens range. */
async function budgetRangeFailure(response: Response): Promise<never> {
	const raw = await response.text();
	if (response.status === 400) {
		const range = maxTokensRangeFromError(raw);
		if (range) throw new BudgetRangeError(range.lo, range.hi, raw.slice(0, 300));
	}
	throw new Error(upstreamFailureText(response.status, raw));
}

/** `length` with an empty body but non-empty thinking: the budget went to reasoning. */
function reasoningExhausted(output: AssistantMessage, stopReason: string): boolean {
	if (stopReason !== "length") return false;
	const hasText = output.content.some((part) => part.type === "text" && part.text.trim() !== "");
	const hasToolCall = output.content.some((part) => part.type === "toolCall");
	const hasThinking = output.content.some(
		(part) => part.type === "thinking" && part.thinking.trim() !== "",
	);
	return !hasText && !hasToolCall && hasThinking;
}

function buildBody(
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	stream: boolean,
	budget: number,
): Record<string, unknown> {
	const normalized = resolveTranscript(context, false);
	const tools = resolveTranscriptTools(normalized.messages, "none").requestTools;
	const thinking = thinkingValue(model, options?.reasoning);
	const body: Record<string, unknown> = {
		model: model.id,
		messages: toOpenAIMessages(normalized.messages),
		stream,
		max_tokens: budget,
	};
	if (tools.length > 0) {
		body.tools = toOpenAITools(tools);
		if (options?.toolChoice !== undefined) body.tool_choice = options.toolChoice;
	}
	if (thinking !== undefined) body.raccoon_thinking_level = thinking;
	if (options?.temperature !== undefined) body.temperature = options.temperature;
	Object.assign(
		body,
		model.samplingParams,
		model.samplingParamsByThinkingLevel?.[options?.reasoning ?? "off"],
		options?.samplingParams,
	);
	return body;
}

interface AttemptContext {
	model: Model<Api>;
	options: SimpleStreamOptions | undefined;
	stream: AssistantMessageEventStream;
	apiKey: string;
	timeoutMs: number;
	streamUrl: string;
	plainUrl: string;
	extraHeaders: Record<string, string | null>;
	fetchImpl: typeof globalThis.fetch;
}

/** Run one request and return the response, after the shared pre-flight work. */
async function send(ctx: AttemptContext, body: Record<string, unknown>, url: string): Promise<Response> {
	const payload: Record<string, unknown> = ctx.options?.onPayload
		? (((await ctx.options.onPayload(body, ctx.model)) ?? body) as Record<string, unknown>)
		: body;
	await throttle(ctx.options?.signal, ctx.options?.env);
	const headers = chatHeaders({
		apiKey: ctx.apiKey,
		headers: ctx.extraHeaders,
		env: ctx.options?.env,
	});
	const response = await ctx.fetchImpl(url, {
		method: "POST",
		headers,
		body: JSON.stringify(payload),
		signal: requestSignal(ctx.options?.signal, ctx.timeoutMs),
	});
	await ctx.options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, ctx.model);
	return response;
}

/**
 * Consume an SSE answer. Returns false when the upstream refused to stream
 * before any content event was emitted, so the caller can fall back.
 */
async function runStreaming(
	ctx: AttemptContext,
	body: Record<string, unknown>,
): Promise<boolean> {
	const response = await send(ctx, body, ctx.streamUrl);
	if (!response.ok) {
		// A gateway 5xx says this route failed, not that streaming is broken: try
		// the v1 non-streaming route for this turn and leave the verdict alone.
		if (isGatewayFailure(response.status)) {
			await response.body?.cancel().catch(() => {});
			return false;
		}
		await budgetRangeFailure(response);
	}
	const contentType = response.headers.get("content-type") ?? "";
	if (!response.body || !contentType.includes("text/event-stream")) {
		const raw = await response.text();
		if (looksLikeBrokenStream(raw)) {
			disableStreaming();
			return false;
		}
		throw new Error(`上游没有返回事件流：${raw.slice(0, 300)}`);
	}

	const state: StreamState = {
		output: {
			role: "assistant",
			content: [],
			api: ctx.model.api,
			provider: ctx.model.provider,
			model: ctx.model.id,
			usage: emptyUsage(),
			stopReason: "pending",
			timestamp: Date.now(),
		},
		started: false,
		toolBlocks: new Map(),
	};

	for await (const payload of ssePayloads(response.body)) {
		if (payload === "" || payload === "[DONE]") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(payload);
		} catch {
			// A keep-alive or vendor-specific line costs one frame, not the answer.
			continue;
		}
		if (!isRecord(parsed)) continue;
		const chunk = parsed as unknown as StreamChunk;
		const status = isRecord(chunk.status) ? chunk.status : undefined;
		const code = chunk.code ?? status?.code;
		if ((typeof code === "number" && code !== 0) || (typeof code === "string" && code !== "" && code !== "0")) {
			const detail = String(chunk.message ?? chunk.msg ?? chunk.error?.message ?? status?.message ?? "");
			if (!state.started) {
				const blocked = isRiskBlock(code, detail);
				disableStreaming(blocked ? STREAM_BLOCKED_TTL_MS : STREAM_VERDICT_TTL_MS);
				// A risk block is about the account, not the route: falling back to v1
				// would send a second request to an account the gateway just refused.
				if (blocked) throw new RiskBlockError(`上游错误：code=${String(code)} ${detail}`.trim());
				return false;
			}
			throw new Error(`上游错误：code=${String(code)} ${detail}`.trim());
		}
		if (chunk.id && !state.output.responseId) state.output.responseId = chunk.id;
		if (chunk.model && chunk.model !== ctx.model.id && !state.output.responseModel) {
			state.output.responseModel = chunk.model;
		}
		if (chunk.usage) state.usage = chunk.usage;
		const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
		if (!choice) continue;
		if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
			state.finishReason = choice.finish_reason;
			state.output.rawStopReason = choice.finish_reason;
		}
		const delta = choice.delta;
		if (!delta) continue;
		if (typeof delta.reasoning_content === "string" && delta.reasoning_content !== "") {
			appendThinking(state, ctx.stream, delta.reasoning_content);
		}
		if (typeof delta.content === "string" && delta.content !== "") {
			appendText(state, ctx.stream, delta.content);
		}
		if (Array.isArray(delta.tool_calls)) {
			for (const [position, call] of delta.tool_calls.entries()) {
				if (!isRecord(call)) continue;
				appendToolCall(state, ctx.stream, typeof call.index === "number" ? call.index : position, call);
			}
		}
	}

	if (!state.started) {
		// The stream ended without a single usable frame.
		disableStreaming();
		return false;
	}

	closeBlocks(state, ctx.stream);
	state.output.usage = usageFrom(state.usage);
	const thinking = thinkingValue(ctx.model, ctx.options?.reasoning);
	if (thinking) state.output.providerThinkingLevel = thinking;
	state.output.stopReason = state.toolBlocks.size > 0 ? "toolUse" : finishStopReason(state.finishReason);
	if (reasoningExhausted(state.output, state.output.stopReason)) {
		throw new Error(
			`模型把 max_tokens（${String(body.max_tokens)}）全用于思考、正文为空（finish_reason=length）。提高 XHX_MAX_TOKENS 后重试，或换一个非思考型模型。`,
		);
	}
	ctx.stream.push({ type: "done", reason: state.output.stopReason, message: state.output });
	ctx.stream.end();
	return true;
}

/** Consume a single non-streaming answer. */
async function runNonStreaming(
	ctx: AttemptContext,
	body: Record<string, unknown>,
	canEscalate: boolean,
	budget: number,
): Promise<number | undefined> {
	const response = await send(ctx, body, ctx.plainUrl);
	if (!response.ok) await budgetRangeFailure(response);
	const raw = await response.text();
	const parsed = parseCompletion(raw);
	await ctx.options?.onProviderStreamEvent?.(parsed, ctx.model);

	const choice = parsed.choices[0];
	if (!choice) throw new Error("上游响应缺少 choices[0]");
	const message = choice.message;
	const text = message.content ?? "";
	const reasoning = message.reasoning_content ?? "";
	const calls = message.tool_calls ?? [];
	const stopReason = finishStopReason(choice.finish_reason);

	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: ctx.model.api,
		provider: ctx.model.provider,
		model: ctx.model.id,
		usage: usageFrom(parsed.usage),
		stopReason: "pending",
		timestamp: Date.now(),
	};
	if (parsed.id) output.responseId = parsed.id;
	if (parsed.model && parsed.model !== ctx.model.id) output.responseModel = parsed.model;
	const thinking = thinkingValue(ctx.model, ctx.options?.reasoning);
	if (thinking) output.providerThinkingLevel = thinking;
	if (choice.finish_reason) output.rawStopReason = choice.finish_reason;

	ctx.stream.push({ type: "start", partial: output });

	if (reasoning !== "") {
		const block = { type: "thinking" as const, thinking: "", thinkingSignature: "reasoning_content" };
		output.content.push(block);
		const index = output.content.length - 1;
		ctx.stream.push({ type: "thinking_start", contentIndex: index, partial: output });
		block.thinking = reasoning;
		ctx.stream.push({ type: "thinking_delta", contentIndex: index, delta: reasoning, partial: output });
		ctx.stream.push({ type: "thinking_end", contentIndex: index, content: reasoning, partial: output });
	}

	if (text !== "") {
		const block = { type: "text" as const, text: "" };
		output.content.push(block);
		const index = output.content.length - 1;
		ctx.stream.push({ type: "text_start", contentIndex: index, partial: output });
		block.text = text;
		ctx.stream.push({ type: "text_delta", contentIndex: index, delta: text, partial: output });
		ctx.stream.push({ type: "text_end", contentIndex: index, content: text, partial: output });
	}

	for (const [position, call] of calls.entries()) {
		const toolCall: ToolCall = {
			type: "toolCall",
			id: call.id ?? `call_${position}`,
			name: call.function?.name ?? "",
			...parseToolCallArguments(call.function?.arguments),
		};
		output.content.push(toolCall);
		const index = output.content.length - 1;
		ctx.stream.push({ type: "toolcall_start", contentIndex: index, partial: output });
		ctx.stream.push({
			type: "toolcall_delta",
			contentIndex: index,
			delta: call.function?.arguments ?? "",
			partial: output,
		});
		ctx.stream.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: output });
	}

	if (reasoningExhausted(output, stopReason)) {
		if (canEscalate) return ESCALATED_OUTPUT_TOKENS;
		throw new Error(
			`模型把 max_tokens（${budget}）全用于思考、正文为空（finish_reason=length）。提高 XHX_MAX_TOKENS 后重试，或换一个非思考型模型。`,
		);
	}
	output.stopReason = stopReason;
	ctx.stream.push({ type: "done", reason: output.stopReason, message: output });
	ctx.stream.end();
	return undefined;
}

export function streamXhx(
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();

	void (async () => {
		const timeoutMs = options?.timeoutMs ?? requestTimeoutMs(options?.env);
		const apiKey = options?.apiKey;
		try {
			if (!apiKey) throw new Error("No 小浣熊 access token. Run /login xhx or set XHX_ACCESS_TOKEN.");
			const parked = restrictionRemainingMs(apiKey, options?.env);
			if (parked > 0) throw new AccountParkedError(parked);

			const ctx: AttemptContext = {
				model,
				options,
				stream,
				apiKey,
				timeoutMs,
				streamUrl: `${llmBase(resolveOrigin(options?.env))}/chat/completions`,
				plainUrl: `${llmBaseV1(resolveOrigin(options?.env))}/chat/completions`,
				extraHeaders: { ...model.headers, ...options?.headers },
				fetchImpl: options?.fetch ?? globalThis.fetch,
			};

			let budget = outputBudget(model, options);
			let escalated = false;
			let clamped = false;

			for (;;) {
				try {
					if (streamingAllowed()) {
						const streamed = await runStreaming(
							ctx,
							buildBody(model, context, options, true, budget),
						);
						if (streamed) return;
					}

					const retry = await runNonStreaming(
						ctx,
						buildBody(model, context, options, false, budget),
						!escalated,
						budget,
					);
					if (retry === undefined) return;
					escalated = true;
					budget = Math.max(budget, retry);
				} catch (error) {
					// The platform named its accepted range: clamp once and retry.
					if (error instanceof BudgetRangeError && !clamped) {
						clamped = true;
						budget = Math.min(Math.max(budget, Math.max(error.lo, MIN_OUTPUT_TOKENS)), error.hi);
						continue;
					}
					throw error;
				}
			}
		} catch (error) {
			if (options?.signal?.aborted) {
				stream.push(abortedEvent(model));
			} else {
				// Park the account only on a fresh upstream refusal. The park error
				// itself is excluded by type, so a turn that never reached the gateway
				// cannot push the deadline out.
				if (apiKey && !(error instanceof AccountParkedError) && describeError(error).includes("200109")) {
					armRestriction(apiKey, options?.env);
				}
				stream.push(errorEvent(model, describeFailure(error, timeoutMs)));
			}
			stream.end();
		}
	})();

	return stream;
}
