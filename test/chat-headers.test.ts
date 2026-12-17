import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai/compat";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { chatHeaders } from "../src/chat-headers.ts";
import { resetRestrictions, resetStreamingVerdict, streamXhx } from "../src/stream.ts";
import { makeJwt, startMockUpstream, type MockUpstream } from "./mock-upstream.ts";

const TOKEN = makeJwt({ sub: "user-1", exp: 4_102_444_800 });

/** The 1.3.3 relay sends these two headers and nothing else. */
const OFFICIAL_KEYS = ["content-type", "authorization"];

/** Headers the official client cannot produce on a chat request. */
const ABSENT_ON_CHAT = [
	"user-agent",
	"accept",
	"accept-encoding",
	"accept-language",
	"sec-fetch-mode",
	"x-client-name",
	"x-client-platform",
	"x-client-version",
	"x-client-os-version",
	"x-client-channel",
	"x-client-page",
	"x-client-device-id",
	"x-request-id",
	"x-org-code",
	"x-stainless-lang",
	"x-raccoon-session-id",
];

describe("official desktop chat headers", () => {
	it("sends the two headers the 1.3.3 relay sends", () => {
		const headers = chatHeaders({ apiKey: TOKEN });
		expect(Object.keys(headers).map((key) => key.toLowerCase())).toEqual(OFFICIAL_KEYS);
		expect(headers).toEqual({
			"content-type": "application/json",
			authorization: `Bearer ${TOKEN}`,
		});
	});

	it("strips a bearer prefix the caller already added", () => {
		expect(chatHeaders({ apiKey: `Bearer ${TOKEN}` }).authorization).toBe(`Bearer ${TOKEN}`);
	});

	it("carries none of the retired 1.1.9 or 1.3.2 identity headers", () => {
		const keys = Object.keys(chatHeaders({ apiKey: TOKEN })).map((key) => key.toLowerCase());
		for (const retired of ABSENT_ON_CHAT) {
			expect(keys).not.toContain(retired);
		}
	});
});

describe("200109 reproduction against a strict upstream", () => {
	let mock: MockUpstream;

	beforeEach(async () => {
		resetStreamingVerdict();
		resetRestrictions();
		mock = await startMockUpstream({ enforceOfficialChatIdentity: true });
		process.env.XHX_ORIGIN = mock.origin;
		process.env.XHX_MIN_INTERVAL_MS = "0";
	});

	afterEach(async () => {
		delete process.env.XHX_ORIGIN;
		await mock.close();
	});

	function model(): Model<"openai-completions"> {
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
		};
	}

	async function collect(stream: AsyncIterable<{ type: string }>): Promise<AssistantMessage> {
		for await (const event of stream) {
			if (event.type === "done") return (event as unknown as { message: AssistantMessage }).message;
			if (event.type === "error") return (event as unknown as { error: AssistantMessage }).error;
		}
		throw new Error("stream ended without a result");
	}

	it("rejects any fingerprint the 1.3.3 client cannot produce and accepts the relay shape", async () => {
		const token = mock.validAccessToken();
		const legacy = await fetch(`${mock.origin}/api/web/llm/v2/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				"User-Agent": "AsyncOpenAI/Python 2.8.0",
				"X-Stainless-Lang": "python",
				"x-client-name": "raccoon-work",
				"x-client-platform": "desktop-windows",
				"x-client-version": "1.3.2",
				"x-client-channel": "official",
			},
			body: JSON.stringify({ model: "sn-glm-5-3-flash", messages: [{ role: "user", content: "hello" }], stream: true }),
		});
		expect(legacy.status).toBe(429);
		await expect(legacy.json()).resolves.toMatchObject({ error: { code: 200109 } });

		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] });
		const result = await collect(streamXhx(model(), context, { apiKey: token }));
		expect(result.stopReason).toBe("stop");

		const fixed = mock.requests.filter((request) => request.path.endsWith("/chat/completions"))[1];
		expect(fixed?.headers["content-type"]).toBe("application/json");
		expect(fixed?.headers["authorization"]).toBe(`Bearer ${token}`);
		for (const absent of ABSENT_ON_CHAT) {
			expect(fixed?.headers[absent]).toBeUndefined();
		}
	});

	it("carries the same shape on the v1 fallback", async () => {
		await mock.close();
		mock = await startMockUpstream({ enforceOfficialChatIdentity: true, streamBroken: true });
		process.env.XHX_ORIGIN = mock.origin;

		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] });
		const result = await collect(streamXhx(model(), context, { apiKey: mock.validAccessToken() }));
		expect(result.stopReason).toBe("stop");

		const calls = mock.requests.filter((request) => request.path.endsWith("/chat/completions"));
		expect(calls).toHaveLength(2);
		expect(calls[0]?.path).toContain("/llm/v2/");
		expect(calls[1]?.path).toContain("/llm/v1/");
		for (const call of calls) {
			expect(call.headers["content-type"]).toBe("application/json");
			for (const absent of ABSENT_ON_CHAT) {
				expect(call.headers[absent]).toBeUndefined();
			}
		}
	});
});
