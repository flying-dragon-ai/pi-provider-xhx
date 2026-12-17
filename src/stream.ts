/**
 * Streaming entry point.
 *
 * Two upstream paths, tried in order:
 *
 *   1. `/llm/v2/chat/completions` with `stream: true`. Verified against the live
 *      gateway: it answers real SSE frames, so text, thinking and tool calls are
 *      forwarded as they arrive and the first token lands in seconds.
 *   2. `/llm/v1/chat/completions` without streaming, for protocol and gateway
 *      failures only. An account refusal ends the turn on either route.
 *
 * The fallback is only taken before any content event is emitted, so a stream
 * that dies mid-answer surfaces as an error instead of silently restarting.
 * Only protocol failures disable streaming for later turns.
 */

import { setImmediate as nextTurn } from "node:timers/promises";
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
import { getInitialSystemMessage, resolveTranscript } from "@earendil-works/pi-ai/utils/transcript";
import { llmBase, llmBaseV1, resolveOrigin } from "./constants.ts";
import { describeError, isTimeoutFailure, isTransportFailure } from "./errors.ts";
import { chatHeaders } from "./chat-headers.ts";
import { type FetchLike, type GatewayResponse, officialFetch, type ResponseBody } from "./transport.ts";
import {
	AccountParkedError,
	assertAccountNotParked,
	parseErrorEnvelope,
	RiskBlockError,
	throwIfRiskBlock,
} from "./restrictions.ts";

export { resetRestrictions } from "./restrictions.ts";

function envInt(env: Record<string, string> | undefined, key: string): number | undefined {
	const raw = (env?.[key] ?? process.env[key])?.trim();
	const parsed = raw ? Number(raw) : Number.NaN;
	const integer = Math.trunc(parsed);
	return Number.isFinite(parsed) && integer > 0 ? integer : undefined;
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

/**
 * A fixed interval is itself a fingerprint. A desktop app driven by a person
 * does not issue requests at exactly 400 ms, and a perfectly regular cadence is
 * the cheapest thing for a rate model to key on. The jitter is bounded to 40%
 * of the interval so the spacing stays a risk-control measure rather than
 * becoming a delay.
 */
function intervalJitter(interval: number): number {
	return Math.floor(Math.random() * interval * 0.4);
}

let lastRequestAt = 0;
let throttleQueue: Promise<void> = Promise.resolve();

async function throttle(signal?: AbortSignal, env?: Record<string, string>): Promise<void> {
	if (signal?.aborted) throw signal.reason ?? new Error("Request was aborted");
	const interval = minRequestIntervalMs(env);
	if (interval <= 0) return;
	const run = throttleQueue.then(async () => {
		if (signal?.aborted) throw signal.reason ?? new Error("Request was aborted");
		const wait = lastRequestAt + interval + intervalJitter(interval) - Date.now();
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
			const prompt = textOf(message.content);
			const body = prompt && sections ? `${prompt}\n\n${sections}` : prompt || sections;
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
			// One pass over the parts. Three filter/map/join chains allocated three
			// arrays per assistant message and walked the content three times.
			let text = "";
			let thinking = "";
			let hasThinking = false;
			let toolCalls: { id: string; type: "function"; function: { name: string; arguments: string } }[] | undefined;
			for (const part of message.content) {
				if (part.type === "text") {
					text += part.text;
				} else if (part.type === "thinking") {
					thinking = hasThinking ? `${thinking}\n${part.thinking}` : part.thinking;
					hasThinking = true;
				} else if (part.type === "toolCall") {
					(toolCalls ??= []).push({
						id: part.id,
						type: "function",
						function: { name: part.name, arguments: JSON.stringify(part.arguments) },
					});
				}
			}
			if (text === "" && !toolCalls) continue;
			const entry: OpenAIMessage = { role: "assistant", content: text };
			if (thinking !== "") entry.reasoning_content = thinking;
			if (toolCalls) entry.tool_calls = toolCalls;
			out.push(entry);
			continue;
		}
		let result = "";
		let hasText = false;
		for (const part of message.content) {
			if (part.type !== "text") continue;
			result = hasText ? `${result}\n${part.text}` : part.text;
			hasText = true;
		}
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
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseCompletion(ctx: AttemptContext, raw: string): CompletionResponse {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new Error(`响应不是合法 JSON：${raw.slice(0, 200)}`);
	}
	if (!isRecord(value)) throw new Error("上游响应不是 JSON 对象");
	throwIfRiskBlock(ctx.apiKey, value, undefined, ctx.options?.env);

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
	if (error instanceof RiskBlockError && error.code === 200109) {
		return (
			`${message}\n\n` +
			"The gateway refused the request with an account restriction. The response does not identify the exact trigger or when the restriction will end. " +
			"Pause requests from this integration. If the restriction also appears in the official app, contact support through 「问题反馈」."
		);
	}
	if (error instanceof RiskBlockError && error.code === 200108) {
		return `${message}\n\nThe gateway has blocked model calls for this account. To ask for a review, open the 小浣熊 app and choose 「问题反馈」.`;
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

/** Remember protocol failures; account refusals do not tell us whether streaming works. */
const STREAM_VERDICT_TTL_MS = 10 * 60 * 1000;
let streamingDisabledUntil = 0;

function streamingAllowed(): boolean {
	return Date.now() >= streamingDisabledUntil;
}

function disableStreaming(): void {
	streamingDisabledUntil = Date.now() + STREAM_VERDICT_TTL_MS;
}

/** Test seam: forget a remembered streaming verdict. */
export function resetStreamingVerdict(): void {
	streamingDisabledUntil = 0;
}


function looksLikeBrokenStream(text: string, envelope: Record<string, unknown> | undefined): boolean {
	if (/invalid upstream stream response/i.test(text)) return true;
	const status = envelope?.status;
	const code = envelope?.code ?? (isRecord(status) ? status.code : undefined);
	return (typeof code === "number" && code !== 0) || (typeof code === "string" && code !== "" && code !== "0");
}

/** Visit nonempty lines in order. A false result stops and cancels the body.
 * Only suspend for a transport read or an actual async consumer, not for every line.
 */
async function readResponseLines(
	body: ResponseBody,
	visit: (line: string) => boolean | Promise<boolean>,
): Promise<boolean> {
	const source = "getReader" in body ? body.getReader() : body[Symbol.asyncIterator]();
	const web = "read" in source;
	const decoder = new TextDecoder();
	let tail = "";
	let reachedEnd = false;
	try {
		for (;;) {
			const packet = web ? await source.read() : await source.next();
			if (packet.done) {
				reachedEnd = true;
				break;
			}
			// Scan only new bytes decoded this time. A fragmented line can be much
			// larger than one network read, especially for tool arguments.
			const chunk = decoder.decode(packet.value, { stream: true });
			let start = 0;
			let newline = chunk.indexOf("\n");
			while (newline >= 0) {
				let line = tail + chunk.slice(start, newline);
				tail = "";
				if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
				if (line !== "") {
					const result = visit(line);
					if (result !== true && !(await result)) return false;
				}
				start = newline + 1;
				newline = chunk.indexOf("\n", start);
			}
			tail += chunk.slice(start);
		}
		tail += decoder.decode();
		if (tail.endsWith("\r")) tail = tail.slice(0, -1);
		return tail === "" || visit(tail);
	} finally {
		if (web) {
			if (!reachedEnd) void source.cancel().catch(() => {});
			source.releaseLock();
		} else if (!reachedEnd) {
			await source.return?.();
		}
	}
}

interface StreamState {
	output: AssistantMessage;
	started: boolean;
	textBlock?: { type: "text"; text: string };
	thinkingBlock?: { type: "thinking"; thinking: string; thinkingSignature: string };
	// Provider tool indexes and pi content indexes are independent. Deltas may
	// resume a block after newer ones have been opened.
	textIndex: number;
	thinkingIndex: number;
	toolBlocks?: Map<number, { block: ToolCall; args: string; contentIndex: number }>;
	finishReason?: string | null;
	usage?: CompletionUsage;
}

function ensureStarted(state: StreamState, stream: AssistantMessageEventStream): void {
	if (state.started) return;
	state.started = true;
	stream.push({ type: "start", partial: state.output });
}

function appendText(state: StreamState, stream: AssistantMessageEventStream, delta: string): void {
	if (!state.textBlock) {
		ensureStarted(state, stream);
		state.textBlock = { type: "text", text: "" };
		state.textIndex = state.output.content.push(state.textBlock) - 1;
		stream.push({ type: "text_start", contentIndex: state.textIndex, partial: state.output });
	}
	state.textBlock.text += delta;
	stream.push({
		type: "text_delta",
		contentIndex: state.textIndex,
		delta,
		partial: state.output,
	});
}

function appendThinking(state: StreamState, stream: AssistantMessageEventStream, delta: string): void {
	if (!state.thinkingBlock) {
		ensureStarted(state, stream);
		state.thinkingBlock = { type: "thinking", thinking: "", thinkingSignature: "reasoning_content" };
		state.thinkingIndex = state.output.content.push(state.thinkingBlock) - 1;
		stream.push({ type: "thinking_start", contentIndex: state.thinkingIndex, partial: state.output });
	}
	state.thinkingBlock.thinking += delta;
	stream.push({
		type: "thinking_delta",
		contentIndex: state.thinkingIndex,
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
	const tools = (state.toolBlocks ??= new Map());
	let entry = tools.get(index);
	if (!entry) {
		const block: ToolCall = {
			type: "toolCall",
			id: call.id ?? `call_${index}`,
			name: call.function?.name ?? "",
			arguments: {},
		};
		const contentIndex = state.output.content.push(block) - 1;
		entry = { block, args: "", contentIndex };
		tools.set(index, entry);
		stream.push({ type: "toolcall_start", contentIndex, partial: state.output });
	}
	if (call.id && entry.block.id.startsWith("call_")) entry.block.id = call.id;
	if (call.function?.name && entry.block.name === "") entry.block.name = call.function.name;
	const fragment = call.function?.arguments ?? "";
	if (fragment !== "") {
		entry.args += fragment;
		stream.push({
			type: "toolcall_delta",
			contentIndex: entry.contentIndex,
			delta: fragment,
			partial: state.output,
		});
	}
}

function closeBlocks(state: StreamState, stream: AssistantMessageEventStream): void {
	if (state.thinkingBlock) {
		stream.push({
			type: "thinking_end",
			contentIndex: state.thinkingIndex,
			content: state.thinkingBlock.thinking,
			partial: state.output,
		});
	}
	if (state.textBlock) {
		stream.push({
			type: "text_end",
			contentIndex: state.textIndex,
			content: state.textBlock.text,
			partial: state.output,
		});
	}
	if (!state.toolBlocks) return;
	for (const entry of state.toolBlocks.values()) {
		Object.assign(entry.block, parseToolCallArguments(entry.args));
		stream.push({
			type: "toolcall_end",
			contentIndex: entry.contentIndex,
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

/** Classify an HTTP failure before considering a route fallback or budget retry. */
async function handleHttpFailure(
	ctx: AttemptContext,
	response: GatewayResponse,
	allowRouteFallback = false,
): Promise<void> {
	// An error stream can stay open after a refusal. Stop as soon as its code arrives.
	let raw: string;
	if (response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
		const lines: string[] = [];
		await readResponseLines(response.body, (line) => {
			if (line.startsWith("data:")) {
				throwIfRiskBlock(ctx.apiKey, parseErrorEnvelope(line.slice(5)), response.status, ctx.options?.env);
			}
			lines.push(line);
			return true;
		});
		raw = lines.join("\n");
	} else {
		raw = await response.text();
	}
	throwIfRiskBlock(ctx.apiKey, parseErrorEnvelope(raw), response.status, ctx.options?.env);
	if (allowRouteFallback && isGatewayFailure(response.status)) return;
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
	// With system messages collapsed, pi has already replayed tool additions
	// and removals into the leading message. Don't scan the transcript again.
	const tools = getInitialSystemMessage(normalized.messages)?.toolsAdded;
	const thinking = thinkingValue(model, options?.reasoning);
	const body: Record<string, unknown> = {
		model: model.id,
		messages: toOpenAIMessages(normalized.messages),
		stream,
		max_tokens: budget,
	};
	if (tools && tools.length > 0) {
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
	fetchImpl: FetchLike;
}

/** Run one request and return the response, after the shared pre-flight work. */
async function send(ctx: AttemptContext, body: Record<string, unknown>, url: string): Promise<GatewayResponse> {
	const payload: Record<string, unknown> = ctx.options?.onPayload
		? (((await ctx.options.onPayload(body, ctx.model)) ?? body) as Record<string, unknown>)
		: body;
	await throttle(ctx.options?.signal, ctx.options?.env);
	// Another turn may have received an account refusal while this request waited.
	assertAccountNotParked(ctx.apiKey);
	const headers = chatHeaders({ apiKey: ctx.apiKey });
	const response = await ctx.fetchImpl(url, {
		method: "POST",
		headers,
		body: JSON.stringify(payload),
		signal: requestSignal(ctx.options?.signal, ctx.timeoutMs),
	});
	if (ctx.options?.onResponse) {
		try {
			await ctx.options.onResponse(
				{ status: response.status, headers: Object.fromEntries(response.headers) },
				ctx.model,
			);
		} catch (error) {
			// The reader hasn't taken ownership yet. Don't leave a live SSE
			// connection behind or let cancellation mask the observer error.
			const unread = response.body;
			if (unread && "cancel" in unread) void unread.cancel().catch(() => {});
			else unread?.destroy();
			throw error;
		}
	}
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
		await handleHttpFailure(ctx, response, true);
		return false;
	}
	const contentType = response.headers.get("content-type") ?? "";
	if (!response.body || !contentType.includes("text/event-stream")) {
		const raw = await response.text();
		const envelope = parseErrorEnvelope(raw);
		throwIfRiskBlock(ctx.apiKey, envelope, undefined, ctx.options?.env);
		if (looksLikeBrokenStream(raw, envelope)) {
			disableStreaming();
			return false;
		}
		throw new Error(`上游没有返回事件流：${raw.slice(0, 300)}`);
	}

	const onProviderEvent = ctx.options?.onProviderStreamEvent;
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
		textIndex: -1,
		thinkingIndex: -1,
	};

	const completed = await readResponseLines(response.body, (line) => {
		if (!line.startsWith("data:")) return true;
		// SSE puts one optional space after the colon. Slicing past it avoids the
		// second allocation `trim()` would make; the JSON parser tolerates any
		// whitespace that is left.
		const payload = line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5);
		if (payload === "" || payload === "[DONE]") return true;
		let parsed: unknown;
		try {
			parsed = JSON.parse(payload);
		} catch {
			// A keep-alive or vendor-specific line costs one frame, not the answer.
			return true;
		}
		if (!isRecord(parsed)) return true;
		// A hook observes each raw frame before normalization. Never let the next
		// frame overtake it, even when both arrive in one read.
		const pending = onProviderEvent?.(parsed, ctx.model);
		if (pending !== undefined) return Promise.resolve(pending).then(() => applyFrame(parsed));
		return applyFrame(parsed);
	});
	if (!completed) return false;

	function applyFrame(parsed: Record<string, unknown>): boolean | Promise<boolean> {
		if (parsed.code !== undefined || parsed.status !== undefined || parsed.error !== undefined) {
			throwIfRiskBlock(ctx.apiKey, parsed, undefined, ctx.options?.env);
			const status = isRecord(parsed.status) ? parsed.status : undefined;
			const code = parsed.code ?? status?.code;
			if ((typeof code === "number" && code !== 0) || (typeof code === "string" && code !== "" && code !== "0")) {
				if (!state.started) {
					disableStreaming();
					return false;
				}
				const error = isRecord(parsed.error) ? parsed.error : undefined;
				const detail = parsed.message ?? parsed.msg ?? error?.message ?? status?.message ?? "";
				throw new Error(`上游错误：code=${String(code)} ${String(detail)}`.trim());
			}
		}
		const chunk = parsed as unknown as StreamChunk;
		if (chunk.id && !state.output.responseId) state.output.responseId = chunk.id;
		if (chunk.model && chunk.model !== ctx.model.id && !state.output.responseModel) {
			state.output.responseModel = chunk.model;
		}
		if (chunk.usage) state.usage = chunk.usage;
		const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
		if (!choice) return true;
		if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
			state.finishReason = choice.finish_reason;
			state.output.rawStopReason = choice.finish_reason;
		}
		const delta = choice.delta;
		if (!delta) return true;
		const wasStarted = state.started;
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
		// Let pi consume the first delta before a coalesced read queues the
		// entire answer. Subsequent deltas need no extra scheduling.
		if (!wasStarted && state.started) return nextTurn(true);
		return true;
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
	state.output.stopReason = state.toolBlocks ? "toolUse" : finishStopReason(state.finishReason);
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
	if (!response.ok) await handleHttpFailure(ctx, response);
	const raw = await response.text();
	const parsed = parseCompletion(ctx, raw);
	const pending = ctx.options?.onProviderStreamEvent?.(parsed, ctx.model);
	if (pending !== undefined) await pending;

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
			assertAccountNotParked(apiKey);
			// One origin read per turn: both routes derive from it.
			const origin = resolveOrigin(options?.env);
			const ctx: AttemptContext = {
				model,
				options,
				stream,
				apiKey,
				timeoutMs,
				streamUrl: `${llmBase(origin)}/chat/completions`,
				plainUrl: `${llmBaseV1(origin)}/chat/completions`,
				fetchImpl: options?.fetch ?? officialFetch,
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
				stream.push(errorEvent(model, describeFailure(error, timeoutMs)));
			}
			stream.end();
		}
	})();

	return stream;
}
