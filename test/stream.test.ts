import { rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai/compat";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { fetchBalance, claimDailyGrant, fetchDailyGrantState, fetchEntitlement } from "../src/api.ts";
import { refreshXhx } from "../src/auth.ts";
import { fetchCatalog } from "../src/catalog.ts";
import { bindDevice, heartbeatDevice, resetDeviceStore } from "../src/device.ts";
import { resetRestrictions, resetStreamingVerdict, streamXhx, toOpenAIMessages } from "../src/stream.ts";
import { officialFetch } from "../src/transport.ts";
import { makeJwt, startMockUpstream, type MockUpstream } from "./mock-upstream.ts";

let mock: MockUpstream;

beforeEach(async () => {
	resetStreamingVerdict();
	resetRestrictions();
	// Every test starts with no bound device: the store is cached in memory, so
	// a leftover file from an earlier run would otherwise leak into the next one.
	rmSync(process.env.XHX_DEVICE_STORE ?? "", { force: true });
	resetDeviceStore();
	mock = await startMockUpstream();
	process.env.XHX_ORIGIN = mock.origin;
});

afterEach(async () => {
	vi.restoreAllMocks();
	process.env.XHX_MIN_INTERVAL_MS = "0";
	delete process.env.XHX_ORIGIN;
	await mock.close();
});

function model(overrides: Partial<Model<"openai-completions">> = {}): Model<"openai-completions"> {
	return {
		id: "sn-glm-5-3-flash",
		name: "GLM-5.3 Flash",
		provider: "xhx",
		api: "openai-completions",
		baseUrl: `${mock.origin}/api/web/llm/v2`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 131072,
		maxTokens: 8192,
		...overrides,
	};
}

const userContext = normalizeContext({ messages: [{ role: "user", content: "你好", timestamp: Date.now() }] });

async function collect(stream: AsyncIterable<{ type: string }>): Promise<{ types: string[]; final?: AssistantMessage }> {
	const types: string[] = [];
	let final: AssistantMessage | undefined;
	for await (const event of stream) {
		types.push(event.type);
		if (event.type === "done") final = (event as unknown as { message: AssistantMessage }).message;
		if (event.type === "error") final = (event as unknown as { error: AssistantMessage }).error;
	}
	return { types, final };
}

describe("toOpenAIMessages", () => {
	it("converts system, user, assistant and tool messages", () => {
		const messages = toOpenAIMessages([
			{ role: "system", content: "be brief", timestamp: 0 },
			{ role: "user", content: "read a.txt", timestamp: 0 },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "先想一想", thinkingSignature: "reasoning_content" },
					{ type: "text", text: "好的" },
					{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
				],
				api: "openai-completions",
				provider: "xhx",
				model: "sn-glm-5-3-flash",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 0,
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				content: [{ type: "text", text: "hello" }],
				isError: false,
				timestamp: 0,
			},
		]);
		expect(messages[0]).toEqual({ role: "system", content: "be brief" });
		expect(messages[1]).toEqual({ role: "user", content: "read a.txt" });
		expect(messages[2]).toMatchObject({
			role: "assistant",
			content: "好的",
			reasoning_content: "先想一想",
			tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
		});
		expect(messages[3]).toEqual({ role: "tool", tool_call_id: "call_1", content: "hello" });
	});

	it("turns images into data URLs", () => {
		const messages = toOpenAIMessages([
			{
				role: "user",
				content: [
					{ type: "text", text: "这是什么" },
					{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
				],
				timestamp: 0,
			},
		]);
		const content = messages[0]?.content as { type: string; image_url?: { url: string } }[];
		expect(content[1]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } });
	});
});

describe("streamXhx", () => {
	it("returns text, thinking and usage from one response", async () => {
		const { types, final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(types[0]).toBe("start");
		expect(types.at(-1)).toBe("done");
		expect(final?.stopReason).toBe("stop");
		expect(final?.content).toEqual([
			{ type: "thinking", thinking: "先想一想", thinkingSignature: "reasoning_content" },
			{ type: "text", text: "你好，世界" },
		]);
		expect(final?.usage.input).toBe(10);
		expect(final?.usage.output).toBe(5);
		expect(final?.usage.totalTokens).toBe(15);
	});

	it("sends the official client's request shape", async () => {
		await collect(streamXhx(model({ maxTokens: 100_000 }), userContext, { apiKey: mock.validAccessToken(), maxTokens: 100_000 }));
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		const body = JSON.parse(request?.body ?? "{}") as Record<string, unknown>;
		expect(body.model).toBe("sn-glm-5-3-flash");
		expect(request?.path).toBe("/api/web/llm/v2/chat/completions");
		expect(body.stream).toBe(true);
		expect(body.max_tokens).toBe(100_000);
		// The 1.3.3 relay sends two headers and nothing else.
		expect(body.verbose).toBeUndefined();
		expect(request?.headers.authorization).toBe(`Bearer ${mock.validAccessToken()}`);
		expect(request?.headers["content-type"]).toBe("application/json");
		for (const absent of [
			"user-agent",
			"accept",
			"accept-encoding",
			"x-client-name",
			"x-client-version",
			"x-org-code",
			"x-stainless-package-version",
			"x-raccoon-session-id",
		]) {
			expect(request?.headers[absent]).toBeUndefined();
		}
	});

	it("sends raccoon_thinking_level for the selected level", async () => {
		const thinkingModel = model({
			reasoning: true,
			thinkingLevelMap: { off: "level_1", minimal: "level_1", low: "level_1", medium: "level_3", high: "level_5", xhigh: "level_5", max: "level_5" },
		});
		await collect(streamXhx(thinkingModel, userContext, { apiKey: mock.validAccessToken(), reasoning: "medium" }));
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		const body = JSON.parse(request?.body ?? "{}") as Record<string, unknown>;
		expect(body.raccoon_thinking_level).toBe("level_3");
		// The catalog key is not a request field: sending it is silently ignored.
		expect(body.raccoon_thinking).toBeUndefined();
	});

	it("omits the field when no level is selected and the model cannot disable thinking", async () => {
		const thinkingModel = model({
			reasoning: true,
			thinkingLevelMap: { off: "level_1", minimal: "level_1", low: "level_1", medium: "level_3", high: "level_5", xhigh: "level_5", max: "level_5" },
		});
		await collect(streamXhx(thinkingModel, userContext, { apiKey: mock.validAccessToken() }));
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		const body = JSON.parse(request?.body ?? "{}") as Record<string, unknown>;
		// The official client omits the field and lets the catalog default apply.
		expect(body.raccoon_thinking_level).toBeUndefined();
	});

	it("sends an explicit off when the model can disable thinking", async () => {
		const thinkingModel = model({
			reasoning: true,
			thinkingLevelMap: { off: "off", minimal: "level_1", low: "level_1", medium: "level_3", high: "level_5", xhigh: "level_5", max: "level_5" },
		});
		await collect(streamXhx(thinkingModel, userContext, { apiKey: mock.validAccessToken() }));
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		const body = JSON.parse(request?.body ?? "{}") as Record<string, unknown>;
		expect(body.raccoon_thinking_level).toBe("off");
	});

	it("assembles tool calls", async () => {
		const context = normalizeContext({
			messages: [{ role: "user", content: "TOOLCALL read a.txt", timestamp: Date.now() }],
			tools: [
				{
					name: "read_file",
					description: "Read a file",
					parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				},
			],
		});
		const { types, final } = await collect(streamXhx(model(), context, { apiKey: mock.validAccessToken() }));
		expect(types).toContain("toolcall_start");
		expect(types).toContain("toolcall_end");
		expect(final?.stopReason).toBe("toolUse");
		expect(final?.content).toEqual([
			{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.txt" } },
		]);
	});

	it("handles an empty text response", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "empty" });
		process.env.XHX_ORIGIN = mock.origin;

		const { final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(final?.stopReason).toBe("stop");
		expect(final?.content).toEqual([]);
	});

	it("keeps a surrogate pair intact", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "unicode" });
		process.env.XHX_ORIGIN = mock.origin;

		const { final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(final?.content).toEqual([{ type: "text", text: "🙂 done" }]);
	});

	it("reports a body that is not JSON", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "malformed" });
		process.env.XHX_ORIGIN = mock.origin;

		const { types, final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(types.at(-1)).toBe("error");
		expect(final?.stopReason).toBe("error");
	});

	it("reports a response that dies mid-body", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "truncate" });
		process.env.XHX_ORIGIN = mock.origin;

		const { types, final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(types.at(-1)).toBe("error");
		expect(final?.stopReason).toBe("error");
	});

	it("reports an unauthorized request as an error event", async () => {
		const { types, final } = await collect(streamXhx(model(), userContext, { apiKey: "stale-token" }));
		expect(types.at(-1)).toBe("error");
		expect(final?.stopReason).toBe("error");
		expect(final?.errorMessage).toMatch(/401/);
	});

	it("explains a risk-control block", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "blocked" });
		process.env.XHX_ORIGIN = mock.origin;

		const { final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(final?.stopReason).toBe("error");
		expect(final?.errorMessage).toContain("200108");
		expect(final?.errorMessage).toContain("问题反馈");
	});

	it("explains a temporary account restriction", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "restricted" });
		process.env.XHX_ORIGIN = mock.origin;

		const { final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(final?.stopReason).toBe("error");
		expect(final?.errorMessage).toContain("200109");
		expect(final?.errorMessage).toContain("does not identify the exact trigger or when the restriction will end");
		expect(final?.errorMessage).toContain("问题反馈");
	});

	it("keeps the bound device id off the desktop chat path", async () => {
		const store = process.env.XHX_DEVICE_STORE;
		expect(store).toBeTruthy();
		writeFileSync(store!, JSON.stringify({ "7591340": { clientDeviceId: "device-under-test" } }));
		resetDeviceStore();

		await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		expect(request?.headers["x-client-device-id"]).toBeUndefined();
	});

	it("parks the account after a 200109 instead of re-probing", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "restricted" });
		process.env.XHX_ORIGIN = mock.origin;

		const first = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(first.final?.errorMessage).toContain("200109");
		const afterFirst = mock.requests.filter((r) => r.path.endsWith("/chat/completions")).length;

		const second = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(second.final?.errorMessage).toContain("本地冷却");
		expect(mock.requests.filter((r) => r.path.endsWith("/chat/completions")).length).toBe(afterFirst);
	});

	it("sends no background, account or refresh requests during a chat hold", async () => {
		const token = mock.validAccessToken();
		await bindDevice(token, "7591340");
		const refused = await collect(streamXhx(model(), userContext, {
			apiKey: token,
			fetch: async () => Response.json({ code: 200109 }, { status: 429 }),
		}));
		expect(refused.final?.errorMessage).toContain("200109");

		const fetch = vi.spyOn(globalThis, "fetch");
		const rotated = makeJwt({ user_id: "7591340", exp: 4_000_000_000 });
		const calls = await Promise.allSettled([
			fetchCatalog(rotated), fetchBalance(rotated), fetchEntitlement(rotated),
			claimDailyGrant(rotated), fetchDailyGrantState(rotated), bindDevice(rotated, "7591340"),
			refreshXhx({ access: rotated, refresh: "fixture", expires: 0 }, new AbortController().signal),
		]);
		expect(await heartbeatDevice(rotated, "7591340")).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
		for (const result of calls) {
			expect(result).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("本地冷却") } });
		}
	});

	it("stops chat when the catalog observes a restriction first, then expires the hold locally", async () => {
		const token = mock.validAccessToken();
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({ status: { code: "200109" } }, { status: 503 }),
		);
		await expect(fetchCatalog(token)).rejects.toThrow(/200109/);
		clock.mockReturnValue(start + 12_600_000 - 1);
		const parked = await collect(streamXhx(model(), userContext, { apiKey: token }));
		expect(parked.final?.errorMessage).toContain("本地冷却");
		expect(fetch).toHaveBeenCalledTimes(1);
		clock.mockReturnValue(start + 12_600_000);
		expect(fetch).toHaveBeenCalledTimes(1);
		await expect(fetchBalance(token)).resolves.toBeDefined();
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it.each([
		["balance", fetchBalance],
		["device binding", (token: string) => bindDevice(token, "7591340")],
		["token refresh", (token: string) => refreshXhx(
			{ access: token, refresh: "fixture", expires: 0 }, new AbortController().signal,
		)],
	] as const)("shares a business-level refusal from %s with the other endpoints", async (_name, request) => {
		const token = mock.validAccessToken();
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({ code: "200109", message: "restricted" }),
		);
		await expect(request(token)).rejects.toThrow(/200109/);
		await expect(fetchCatalog(token)).rejects.toThrow(/本地冷却/);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("does not rebind or retry when a heartbeat reports an account restriction", async () => {
		const token = mock.validAccessToken();
		await bindDevice(token, "7591340");
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({ error: { code: 200109, message: "device_bind_required" } }, { status: 429 }),
		);
		expect(await heartbeatDevice(token, "7591340")).toBe(false);
		await expect(fetchBalance(token)).rejects.toThrow(/本地冷却/);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("describes the local park honestly instead of inventing an HTTP 429", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "restricted" });
		process.env.XHX_ORIGIN = mock.origin;

		await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		const parked = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		const message = parked.final?.errorMessage ?? "";

		// No request was sent, so the text must not claim a status or a body.
		expect(message).not.toContain("HTTP 429");
		expect(message).not.toContain('{"error"');
		expect(message).toContain("本次请求没有发往网关");
		expect(message).toContain("本地冷却结束");
		expect(message).toContain("不代表上游已解除限制");
		expect(message).not.toContain("XHX_RESTRICTION_COOLDOWN_MS");
		// The upstream explanation belongs to the first refusal, not to the park.
		expect(message).not.toContain("non-official client access");
	});

	it("keeps the park across a token rotation for the same account", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "restricted" });
		process.env.XHX_ORIGIN = mock.origin;

		await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		const afterFirst = mock.requests.filter((r) => r.path.endsWith("/chat/completions")).length;

		// Same account (`user_id`), different token string: pi rotates the access
		// token on its own schedule and the park must survive that.
		const rotated = makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600, user_id: "7591340" });
		const second = await collect(streamXhx(model(), userContext, { apiKey: rotated }));
		expect(second.final?.errorMessage).toContain("本地冷却");
		expect(mock.requests.filter((r) => r.path.endsWith("/chat/completions")).length).toBe(afterFirst);
	});

	it("does not fall back to v1 after an HTTP 429 account refusal", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "restricted" });
		process.env.XHX_ORIGIN = mock.origin;

		const { final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(final?.errorMessage).toContain("200109");
		// One request, not two: a restricted account must not be hit again on v1.
		expect(mock.requests.filter((r) => r.path.endsWith("/chat/completions"))).toHaveLength(1);
	});

	it.each([
		["HTTP 200 JSON", () => Response.json({ code: 200109, message: "restricted" })],
		["HTTP 503 JSON", () => Response.json({ error: { code: "200109", message: "restricted" } }, { status: 503 })],
		["HTTP 503 SSE", () => new Response('data: {"status":{"code":200109}}\n\n', {
			status: 503, headers: { "content-type": "text/event-stream" },
		})],
		["HTTP 503 with a text content type", () => new Response('{"error":{"code":200109}}', { status: 503 })],
		["SSE error envelope", () => new Response('data: {"error":{"code":200109,"message":"restricted"}}\n\n', {
			headers: { "content-type": "text/event-stream" },
		})],
		["SSE restriction after content", () => new Response(
			'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"status":{"code":"200109","message":"restricted"}}\n\n',
			{ headers: { "content-type": "text/event-stream" } },
		)],
	] as const)("stops after an account restriction in %s", async (_name, makeResponse) => {
		const requests: string[] = [];
		const fetch: typeof globalThis.fetch = async (input) => {
			requests.push(String(input));
			return makeResponse();
		};
		const options = { apiKey: mock.validAccessToken(), fetch };

		const first = await collect(streamXhx(model(), userContext, options));
		expect(first.final?.errorMessage).toContain("200109");
		expect(requests).toEqual([`${mock.origin}/api/web/llm/v2/chat/completions`]);

		const second = await collect(streamXhx(model(), userContext, options));
		expect(second.final?.errorMessage).toContain("本地冷却");
		expect(requests).toHaveLength(1);
	});

	it("records a split HTTP error event before cancelling the still-open response", async () => {
		const apiKey = mock.validAccessToken();
		let followup: Promise<unknown> | undefined;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				const encoder = new TextEncoder();
				controller.enqueue(encoder.encode('event: error\r\ndata: {"error":{"code":"200'));
				controller.enqueue(encoder.encode('109"}}\r\n\r\n'));
			},
			cancel() {
				followup = fetchBalance(apiKey).catch((error: unknown) => error);
			},
		});
		let calls = 0;
		const fetch: typeof globalThis.fetch = async () => {
			calls += 1;
			return new Response(body, {
				status: 503, headers: { "content-type": "text/event-stream; charset=utf-8" },
			});
		};
		const { final } = await collect(streamXhx(model(), userContext, { apiKey, fetch }));
		expect(final?.errorMessage).toContain("200109");
		expect(await followup).toMatchObject({ message: expect.stringContaining("本地冷却") });
		expect(calls).toBe(1);
	});

	it("cancels a refused event stream without changing the streaming verdict for other accounts", async () => {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('data: {"code":200108,"message":"blocked"}\n\n'));
			},
			cancel() { cancelled = true; },
		});
		const fetch: typeof globalThis.fetch = async () => new Response(body, {
			headers: { "content-type": "text/event-stream" },
		});
		const deniedAccount = makeJwt({ user_id: "denied-fixture" });
		const { final } = await collect(streamXhx(model(), userContext, { apiKey: deniedAccount, fetch }));
		expect(final?.errorMessage).toContain("200108");
		expect(cancelled).toBe(true);

		const healthy = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(healthy.final?.stopReason).toBe("stop");
		expect(mock.requests.map((request) => request.path)).toEqual(["/api/web/llm/v2/chat/completions"]);
	});

	it("does not park the account when an unrelated error mentions 200109", async () => {
		let requests = 0;
		const fetch: typeof globalThis.fetch = async () => {
			requests++;
			return Response.json({ error: { code: "invalid_token", message: "Invalid token (request 200109)" } }, { status: 401 });
		};
		const options = { apiKey: mock.validAccessToken(), fetch };

		for (let turn = 0; turn < 2; turn++) {
			const { final } = await collect(streamXhx(model(), userContext, options));
			expect(final?.errorMessage).toContain("HTTP 401");
			expect(final?.errorMessage).not.toContain("account restriction");
		}
		expect(requests).toBe(2);
	});

	it("blocks a prepared request when another turn gets refused before dispatch", async () => {
		let preparationStarted!: () => void;
		let resumePreparation!: () => void;
		const preparing = new Promise<void>((resolve) => { preparationStarted = resolve; });
		const hold = new Promise<void>((resolve) => { resumePreparation = resolve; });
		let requests = 0;
		const fetch: typeof globalThis.fetch = async () => {
			requests++;
			return Response.json({ error: { code: 200109 } }, { status: 429 });
		};
		const options = { apiKey: mock.validAccessToken(), fetch };
		const waiting = collect(streamXhx(model(), userContext, {
			...options,
			onPayload: async () => {
				preparationStarted();
				await hold;
			},
		}));

		await preparing;
		const refused = await collect(streamXhx(model(), userContext, options));
		resumePreparation();
		const parked = await waiting;

		expect(refused.final?.errorMessage).toContain("200109");
		expect(parked.final?.errorMessage).toContain("本地冷却");
		expect(requests).toBe(1);
	});

	it("rejects a pre-aborted transport request without opening a connection", async () => {
		const reason = new Error("cancelled before dispatch");
		await expect(officialFetch(mock.origin, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
		expect(mock.requests).toHaveLength(0);
	});

	it("converts cancellation into an aborted result", async () => {
		const controller = new AbortController();
		controller.abort();
		const { final } = await collect(
			streamXhx(model(), userContext, { apiKey: mock.validAccessToken(), signal: controller.signal }),
		);
		expect(final?.stopReason).toBe("aborted");
	});

	it("forwards image input as an OpenAI content array", async () => {
		const context = normalizeContext({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "这张图里是什么？" },
						{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
					],
					timestamp: Date.now(),
				},
			],
		});
		await collect(streamXhx(model({ input: ["text", "image"] }), context, { apiKey: mock.validAccessToken() }));
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		const body = JSON.parse(request?.body ?? "{}") as { messages: { content: unknown }[] };
		const content = body.messages[0]?.content as { type: string; image_url?: { url: string } }[];
		expect(Array.isArray(content)).toBe(true);
		expect(
			content.some((part) => part.type === "image_url" && part.image_url?.url.startsWith("data:image/png;base64,")),
		).toBe(true);
	});

	it("reports an upstream business error returned with HTTP 200", async () => {
		await mock.close();
		mock = await startMockUpstream({ streamBroken: true, chatResponse: { code: 200108, message: "blocked by gateway" } });
		process.env.XHX_ORIGIN = mock.origin;
		const { types, final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(types.at(-1)).toBe("error");
		expect(final?.errorMessage).toContain("200108");
		expect(final?.errorMessage).toContain("blocked by gateway");
	});

	it("rejects a successful response without choices", async () => {
		await mock.close();
		mock = await startMockUpstream({ streamBroken: true, chatResponse: { id: "chatcmpl-empty", choices: [] } });
		process.env.XHX_ORIGIN = mock.origin;
		const { final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(final?.stopReason).toBe("error");
		expect(final?.errorMessage).toContain("choices");
	});

	it("maps content filtering to an error instead of a successful stop", async () => {
		await mock.close();
		mock = await startMockUpstream({
			streamBroken: true,
			chatResponse: {
				choices: [{ finish_reason: "content_filter", message: { role: "assistant", content: "filtered" } }],
			},
		});
		process.env.XHX_ORIGIN = mock.origin;
		const { final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(final?.stopReason).toBe("error");
		expect(final?.errorMessage).toContain("content_filter");
	});

	it("preserves malformed tool arguments for tool validation", async () => {
		await mock.close();
		mock = await startMockUpstream({
			streamBroken: true,
			chatResponse: {
				choices: [{
					finish_reason: "tool_calls",
					message: {
						role: "assistant",
						content: null,
						tool_calls: [{ id: "call_bad", type: "function", function: { name: "read_file", arguments: "{\"path\":" } }],
					},
				}],
			},
		});
		process.env.XHX_ORIGIN = mock.origin;
		const { final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(final?.stopReason).toBe("toolUse");
		expect(final?.content[0]).toMatchObject({
			arguments: {},
			argumentsError: expect.stringContaining("Received arguments"),
		});
	});

	it("separates cached tokens and records reasoning usage", async () => {
		await mock.close();
		mock = await startMockUpstream({
			streamBroken: true,
			chatResponse: {
				choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
				usage: {
					prompt_tokens: 100,
					completion_tokens: 20,
					total_tokens: 120,
					prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 },
					completion_tokens_details: { reasoning_tokens: 5 },
				},
			},
		});
		process.env.XHX_ORIGIN = mock.origin;
		const { final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(final?.usage).toMatchObject({
			input: 50,
			output: 20,
			cacheRead: 40,
			cacheWrite: 10,
			reasoning: 5,
			totalTokens: 120,
		});
	});

	it("serializes concurrent requests through the minimum interval", async () => {
		process.env.XHX_MIN_INTERVAL_MS = "80";
		await Promise.all(Array.from({ length: 3 }, () =>
			collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() })),
		));
		const calls = mock.requests.filter((request) => request.path.endsWith("/chat/completions"));
		expect(calls).toHaveLength(3);
		for (let index = 1; index < calls.length; index += 1) {
			const gap = (calls[index]?.receivedAt ?? 0) - (calls[index - 1]?.receivedAt ?? 0);
			expect(gap).toBeGreaterThanOrEqual(65);
		}
	});

	it("honors injected fetch, callbacks, tool choice and sampling parameters", async () => {
		const context = normalizeContext({
			messages: [{ role: "user", content: "hello", timestamp: 0 }],
			tools: [{ name: "read_file", description: "Read", parameters: { type: "object" } }],
		});
		let fetchCalls = 0;
		let responseCallbackFinished = false;
		const injectedFetch: typeof fetch = async (input, init) => {
			fetchCalls += 1;
			return fetch(input, init);
		};
		const { final } = await collect(streamXhx(
			model({ headers: { "X-Model-Header": "present" }, samplingParams: { top_p: 0.7 } }),
			context,
			{
				apiKey: mock.validAccessToken(),
				fetch: injectedFetch,
				env: { XHX_ORIGIN: mock.origin, XHX_ORG_CODE: "org-from-options" },
				toolChoice: "none",
				samplingParams: { top_k: 10 },
				onResponse: async () => {
					await new Promise((resolve) => setTimeout(resolve, 20));
					responseCallbackFinished = true;
				},
			},
		));
		expect(final?.stopReason).toBe("stop");
		expect(fetchCalls).toBe(1);
		expect(responseCallbackFinished).toBe(true);
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		const body = JSON.parse(request?.body ?? "{}") as Record<string, unknown>;
		expect(body.tool_choice).toBe("none");
		expect(body.top_p).toBe(0.7);
		expect(body.top_k).toBe(10);
		// Caller headers are dropped: the official chat request carries two headers.
		expect(request?.headers["x-model-header"]).toBeUndefined();
		expect(request?.headers["x-org-code"]).toBeUndefined();
	});

	it("reports every raw frame to onProviderStreamEvent on the streaming path", async () => {
		const seen: unknown[] = [];
		await collect(
			streamXhx(model(), userContext, {
				apiKey: mock.validAccessToken(),
				onProviderStreamEvent: (data) => {
					seen.push(data);
				},
			}),
		);
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.some((frame) => (frame as { choices?: unknown }).choices !== undefined)).toBe(true);
	});

	it("releases the unread response when onResponse rejects before streaming", async () => {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			cancel() {
				cancelled = true;
				throw new Error("cancel failed");
			},
		});
		const { types, final } = await collect(streamXhx(model(), userContext, {
			apiKey: mock.validAccessToken(),
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
			onResponse: async () => { throw new Error("response hook rejected"); },
		}));
		expect(types).toEqual(["error"]);
		expect(final?.errorMessage).toContain("response hook rejected");
		expect(cancelled).toBe(true);
	});

	it("cancels a buffered response when the raw-event observer rejects", async () => {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				const frame = 'data: {"choices":[{"delta":{"content":"x"}}]}\n\n';
				controller.enqueue(new TextEncoder().encode(frame + frame));
			},
			cancel() { cancelled = true; },
		});
		let calls = 0;
		const { types, final } = await collect(streamXhx(model(), userContext, {
			apiKey: mock.validAccessToken(),
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
			onProviderStreamEvent: async () => {
				calls++;
				throw new Error("observer rejected");
			},
		}));
		expect(calls).toBe(1);
		expect(types).toEqual(["error"]);
		expect(final?.errorMessage).toContain("observer rejected");
		expect(cancelled).toBe(true);
		expect(body.locked).toBe(false);
	});

	it("honors the request timeout", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatDelayMs: 100 });
		process.env.XHX_ORIGIN = mock.origin;
		const { final } = await collect(streamXhx(model(), userContext, {
			apiKey: mock.validAccessToken(),
			timeoutMs: 10,
		}));
		expect(final?.stopReason).toBe("error");
	});

	it("collapses system updates and removes deleted tools", async () => {
		const context = normalizeContext({
			systemPrompt: "base prompt",
			tools: [
				{ name: "keep", description: "Keep", parameters: { type: "object" } },
				{ name: "remove", description: "Remove", parameters: { type: "object" } },
			],
			messages: [
				{ role: "system", content: "later instruction", toolsRemoved: [{ name: "remove" }], timestamp: 0 },
				{ role: "user", content: "hello", timestamp: 0 },
			],
		});
		await collect(streamXhx(model(), context, { apiKey: mock.validAccessToken() }));
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		const body = JSON.parse(request?.body ?? "{}") as {
			messages: { role: string; content?: unknown }[];
			tools?: { function: { name: string } }[];
		};
		expect(body.messages.filter((message) => message.role === "system")).toEqual([
			{ role: "system", content: "base prompt\n\nlater instruction" },
		]);
		expect(body.tools?.map((tool) => tool.function.name)).toEqual(["keep"]);
	});
	it("surfaces the transport cause instead of a bare fetch failed", async () => {
		const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
		const failingFetch: typeof fetch = async () => {
			throw new TypeError("fetch failed", { cause });
		};
		const { types, final } = await collect(streamXhx(model(), userContext, {
			apiKey: mock.validAccessToken(),
			fetch: failingFetch,
		}));
		expect(types.at(-1)).toBe("error");
		expect(final?.errorMessage).toContain("UND_ERR_SOCKET");
		expect(final?.errorMessage).toContain("PI_PROXY_IDLE_TIMEOUT");
	});

	it("names the timeout budget when the request runs out of time", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatDelayMs: 200 });
		process.env.XHX_ORIGIN = mock.origin;
		const { final } = await collect(streamXhx(model(), userContext, {
			apiKey: mock.validAccessToken(),
			timeoutMs: 20,
		}));
		expect(final?.stopReason).toBe("error");
		expect(final?.errorMessage).toContain("XHX_TIMEOUT_MS");
	});
	it("streams text and thinking as separate deltas", async () => {
		const events: { type: string; delta?: string }[] = [];
		for await (const event of streamXhx(model(), userContext, { apiKey: mock.validAccessToken() })) {
			events.push(event as { type: string; delta?: string });
		}
		const types = events.map((event) => event.type);
		expect(types[0]).toBe("start");
		expect(types.at(-1)).toBe("done");
		expect(types.filter((type) => type === "thinking_delta")).toHaveLength(2);
		expect(types.filter((type) => type === "text_delta")).toHaveLength(2);
		expect(events.filter((event) => event.type === "text_delta").map((event) => event.delta)).toEqual([
			"你好",
			"，世界",
		]);
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		expect(JSON.parse(request?.body ?? "{}").stream).toBe(true);
	});

	it("lets pi consume the first delta before a buffered answer finishes", async () => {
		const data = Array.from({ length: 64 }, () => 'data: {"choices":[{"delta":{"content":"x"}}]}\n\n').join("") +
			'data: {"choices":[{"finish_reason":"stop"}]}\n\n';
		const stream = streamXhx(model(), userContext, {
			apiKey: mock.validAccessToken(),
			fetch: async () => new Response(data, { headers: { "content-type": "text/event-stream" } }),
		});
		let deltas = 0;
		for await (const event of stream) {
			if (event.type === "text_delta" && ++deltas === 1) {
				expect(event.partial.stopReason).toBe("pending");
				const block = event.partial.content[event.contentIndex];
				expect(block?.type === "text" && block.text.length < 64).toBe(true);
			}
		}
		expect(deltas).toBe(64);
	});

	it("keeps split UTF-8, CRLF and the unterminated final frame in hook order", async () => {
		const raw = '\uFEFF: hello\r\ndata: {"id":"1","choices":[{"delta":{"content":"中文🐾"}}]}\r\n\r\n' +
			'data: {"id":"2","choices":[{"delta":{"content":"!"}}]}\n' +
			'data: {"id":"3","choices":[{"finish_reason":"stop"}]}';
		const bytes = new TextEncoder().encode(raw);
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				const end = bytes.indexOf(13, 16);
				for (let i = 0; i <= end; i++) controller.enqueue(bytes.subarray(i, i + 1));
				controller.enqueue(bytes.subarray(end + 1));
				controller.close();
			},
		});
		const order: string[] = [];
		const { final } = await collect(streamXhx(model(), userContext, {
			apiKey: mock.validAccessToken(),
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
			onProviderStreamEvent: async (frame) => {
				const { id } = frame as { id: string };
				order.push(`start${id}`);
				await Promise.resolve();
				order.push(`end${id}`);
			},
		}));
		expect(order).toEqual(["start1", "end1", "start2", "end2", "start3", "end3"]);
		expect(final?.content).toEqual([{ type: "text", text: "中文🐾!" }]);
		expect(body.locked).toBe(false);
	});

	it("routes interleaved deltas to their original pi content blocks", async () => {
		const deltas = [
			{ reasoning_content: "a", content: "b" },
			{ tool_calls: [
				{ index: 7, id: "first", function: { name: "read", arguments: '{"path":' } },
				{ index: 2, id: "second", function: { name: "list", arguments: "{" } },
			] },
			{ reasoning_content: "c", content: "d" },
			{ tool_calls: [{ index: 7, function: { arguments: '"a.txt"}' } }] },
			{ tool_calls: [{ index: 2, function: { arguments: "}" } }] },
		];
		const body = deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).join("");
		const events = streamXhx(model(), userContext, {
			apiKey: mock.validAccessToken(),
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
		});
		const fragments = new Map<number, string>();
		const ended: number[] = [];
		for await (const event of events) {
			if ("delta" in event) {
				fragments.set(event.contentIndex, (fragments.get(event.contentIndex) ?? "") + event.delta);
			}
			if ("contentIndex" in event && event.type.endsWith("_end")) ended.push(event.contentIndex);
		}
		expect([...fragments]).toEqual([[0, "ac"], [1, "bd"], [2, '{"path":"a.txt"}'], [3, "{}"]]);
		expect(ended).toEqual([0, 1, 2, 3]);
	});

	it("assembles a tool call split across stream chunks", async () => {
		const context = normalizeContext({
			messages: [{ role: "user", content: "TOOLCALL read a.txt", timestamp: Date.now() }],
			tools: [
				{
					name: "read_file",
					description: "Read a file",
					parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				},
			],
		});
		const { types, final } = await collect(streamXhx(model(), context, { apiKey: mock.validAccessToken() }));
		expect(types).toContain("toolcall_start");
		expect(types).toContain("toolcall_end");
		expect(final?.stopReason).toBe("toolUse");
		expect(final?.content).toEqual([
			{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.txt" } },
		]);
	});

	it("skips keep-alive and unparseable frames without losing the answer", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "noisy" });
		process.env.XHX_ORIGIN = mock.origin;
		const { types, final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(types.at(-1)).toBe("done");
		expect(final?.content).toEqual([
			{ type: "thinking", thinking: "先想一想", thinkingSignature: "reasoning_content" },
			{ type: "text", text: "你好，世界" },
		]);
	});

	it("falls back to a non-streaming call when the upstream refuses to stream", async () => {
		await mock.close();
		mock = await startMockUpstream({ streamBroken: true });
		process.env.XHX_ORIGIN = mock.origin;

		const { types, final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(types.at(-1)).toBe("done");
		expect(final?.content).toEqual([
			{ type: "thinking", thinking: "先想一想", thinkingSignature: "reasoning_content" },
			{ type: "text", text: "你好，世界" },
		]);
		const calls = mock.requests.filter((r) => r.path.endsWith("/chat/completions"));
		expect(calls).toHaveLength(2);
		expect(JSON.parse(calls[0]?.body ?? "{}").stream).toBe(true);
		expect(JSON.parse(calls[1]?.body ?? "{}").stream).toBe(false);

		// The verdict is remembered: the next turn goes straight to non-streaming.
		await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		const after = mock.requests.filter((r) => r.path.endsWith("/chat/completions"));
		expect(after).toHaveLength(3);
		expect(JSON.parse(after[2]?.body ?? "{}").stream).toBe(false);
	});

	it("falls back to the v1 route when the gateway answers 502 on the streaming route", async () => {
		await mock.close();
		mock = await startMockUpstream({ gatewayStatus: 502, gatewayScope: "v2" });
		process.env.XHX_ORIGIN = mock.origin;

		const { types, final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(types.at(-1)).toBe("done");
		expect(final?.content).toEqual([
			{ type: "thinking", thinking: "先想一想", thinkingSignature: "reasoning_content" },
			{ type: "text", text: "你好，世界" },
		]);
		const calls = mock.requests.filter((r) => r.path.endsWith("/chat/completions"));
		expect(calls).toHaveLength(2);
		expect(calls[0]?.path).toContain("/llm/v2/");
		expect(calls[1]?.path).toContain("/llm/v1/");
	});

	it("reports a gateway page as a readable status instead of raw HTML", async () => {
		await mock.close();
		mock = await startMockUpstream({ gatewayStatus: 502 });
		process.env.XHX_ORIGIN = mock.origin;

		const { types, final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(types.at(-1)).toBe("error");
		expect(final?.errorMessage).toContain("HTTP 502 Bad Gateway");
		expect(final?.errorMessage).not.toContain("<html");
		expect(final?.errorMessage).toContain("上游网关");
	});

	it("does not remember a gateway failure as a streaming verdict", async () => {
		await mock.close();
		mock = await startMockUpstream({ gatewayStatus: 502, gatewayScope: "v2" });
		process.env.XHX_ORIGIN = mock.origin;

		await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		const calls = mock.requests.filter((r) => r.path.endsWith("/chat/completions"));
		expect(calls.filter((r) => r.path.includes("/llm/v2/"))).toHaveLength(2);
	});

	it("reports a stream that dies after content instead of restarting it", async () => {
		await mock.close();
		mock = await startMockUpstream({ chatMode: "truncate" });
		process.env.XHX_ORIGIN = mock.origin;
		const { types, final } = await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		expect(types.at(-1)).toBe("error");
		expect(final?.stopReason).toBe("error");
		const calls = mock.requests.filter((r) => r.path.endsWith("/chat/completions"));
		expect(calls).toHaveLength(1);
	});
	it("delivers the first token long before the answer finishes", async () => {
		await mock.close();
		mock = await startMockUpstream({ frameDelayMs: 40 });
		process.env.XHX_ORIGIN = mock.origin;

		const startedAt = Date.now();
		let firstDeltaAt = 0;
		let doneAt = 0;
		for await (const event of streamXhx(model(), userContext, { apiKey: mock.validAccessToken() })) {
			if (event.type === "text_delta" && firstDeltaAt === 0) firstDeltaAt = Date.now();
			if (event.type === "done") doneAt = Date.now();
		}
		expect(firstDeltaAt).toBeGreaterThan(0);
		expect(doneAt).toBeGreaterThan(firstDeltaAt);
		// Five frames at 40 ms: the first text delta must land well before the end.
		expect(firstDeltaAt - startedAt).toBeLessThan(doneAt - startedAt - 40);
	});
	it("sends the catalog output budget instead of a global cap", async () => {
		const big = model({ maxTokens: 100_000 });
		await collect(streamXhx(big, userContext, { apiKey: mock.validAccessToken() }));
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		expect(JSON.parse(request?.body ?? "{}").max_tokens).toBe(100_000);
	});

	it("lets XHX_MAX_TOKENS cap the budget below the catalog value", async () => {
		process.env.XHX_MAX_TOKENS = "16384";
		try {
			const big = model({ maxTokens: 100_000 });
			await collect(streamXhx(big, userContext, { apiKey: mock.validAccessToken() }));
			const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
			expect(JSON.parse(request?.body ?? "{}").max_tokens).toBe(16_384);
		} finally {
			delete process.env.XHX_MAX_TOKENS;
		}
	});

	it("lifts an explicitly tiny budget to the floor", async () => {
		await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken(), maxTokens: 64 }));
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		expect(JSON.parse(request?.body ?? "{}").max_tokens).toBe(2048);
	});

	it("retries once at 8192 when thinking ate the whole budget", async () => {
		await mock.close();
		mock = await startMockUpstream({
			streamBroken: true,
			chatResponse: [
				{
					choices: [
						{
							finish_reason: "length",
							message: { role: "assistant", content: "", reasoning_content: "想了很久" },
						},
					],
					usage: { prompt_tokens: 10, completion_tokens: 256, total_tokens: 266 },
				},
				{
					choices: [{ finish_reason: "stop", message: { role: "assistant", content: "答案" } }],
					usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
				},
			],
		});
		process.env.XHX_ORIGIN = mock.origin;

		const { types, final } = await collect(
			streamXhx(model(), userContext, { apiKey: mock.validAccessToken(), maxTokens: 256 }),
		);
		expect(types.at(-1)).toBe("done");
		expect(final?.content).toEqual([{ type: "text", text: "答案" }]);

		const calls = mock.requests.filter((r) => r.path.endsWith("/chat/completions"));
		const plain = calls.filter((r) => JSON.parse(r.body).stream === false);
		expect(plain).toHaveLength(2);
		expect(JSON.parse(plain[0]?.body ?? "{}").max_tokens).toBe(2048);
		expect(JSON.parse(plain[1]?.body ?? "{}").max_tokens).toBe(8192);
	});

	it("reports an actionable error when the budget is exhausted twice", async () => {
		await mock.close();
		const exhausted = {
			choices: [
				{ finish_reason: "length", message: { role: "assistant", content: "", reasoning_content: "想了很久" } },
			],
		};
		mock = await startMockUpstream({ streamBroken: true, chatResponse: [exhausted, exhausted] });
		process.env.XHX_ORIGIN = mock.origin;

		const { types, final } = await collect(
			streamXhx(model(), userContext, { apiKey: mock.validAccessToken(), maxTokens: 256 }),
		);
		expect(types.at(-1)).toBe("error");
		expect(final?.errorMessage).toContain("全用于思考");
	});
	it("honours XHX_MAX_TOKENS above the catalog value", async () => {
		process.env.XHX_MAX_TOKENS = "200000";
		try {
			await collect(streamXhx(model({ maxTokens: 100_000 }), userContext, { apiKey: mock.validAccessToken() }));
			const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
			expect(JSON.parse(request?.body ?? "{}").max_tokens).toBe(200_000);
		} finally {
			delete process.env.XHX_MAX_TOKENS;
		}
	});

	it("clamps to the range the platform names and retries once", async () => {
		await mock.close();
		mock = await startMockUpstream({ maxTokensRange: { lo: 1, hi: 131_072 } });
		process.env.XHX_ORIGIN = mock.origin;
		process.env.XHX_MAX_TOKENS = "200000";
		try {
			const { types, final } = await collect(
				streamXhx(model({ maxTokens: 100_000 }), userContext, { apiKey: mock.validAccessToken() }),
			);
			expect(types.at(-1)).toBe("done");
			expect(final?.stopReason).toBe("stop");
			const calls = mock.requests.filter((r) => r.path.endsWith("/chat/completions"));
			expect(calls).toHaveLength(2);
			expect(JSON.parse(calls[0]?.body ?? "{}").max_tokens).toBe(200_000);
			expect(JSON.parse(calls[1]?.body ?? "{}").max_tokens).toBe(131_072);
		} finally {
			delete process.env.XHX_MAX_TOKENS;
		}
	});
	it("reports no client identity on a model call", async () => {
		await collect(streamXhx(model(), userContext, { apiKey: mock.validAccessToken() }));
		const request = mock.requests.find((r) => r.path.endsWith("/chat/completions"));
		expect(request?.headers["content-type"]).toBe("application/json");
		for (const absent of ["user-agent", "accept", "x-client-name", "x-client-platform", "x-client-version", "x-client-channel"]) {
			expect(request?.headers[absent]).toBeUndefined();
		}
	});
});
