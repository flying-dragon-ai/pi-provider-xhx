import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai/compat";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { chatHeaders } from "../src/chat-headers.ts";
import { resetRestrictions, resetStreamingVerdict, streamXhx } from "../src/stream.ts";
import { makeJwt, startMockUpstream, type MockUpstream } from "./mock-upstream.ts";

const TOKEN = makeJwt({ sub: "user-1", exp: 4_102_444_800 });
const ENV = { RACCOON_CLIENT_OS_VERSION: "10.0.22631" };

const OFFICIAL_KEYS = [
	"content-type",
	"accept",
	"user-agent",
	"authorization",
	"x-client-name",
	"x-client-platform",
	"x-client-version",
	"x-client-os-version",
	"x-client-channel",
];

describe("official desktop chat headers", () => {
	it("sends the 1.3.2 desktop identity and nothing the client cannot produce", () => {
		const headers = chatHeaders({ apiKey: TOKEN, env: ENV });
		expect(Object.keys(headers).map((key) => key.toLowerCase())).toEqual(OFFICIAL_KEYS);
		expect(headers).toMatchObject({
			"Content-Type": "application/json",
			Accept: "application/json",
			"User-Agent":
				"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) raccoon-work/1.3.2 Chrome/146.7680.72 Electron/41.0.1 Safari/537.36",
			Authorization: `Bearer ${TOKEN}`,
			"x-client-name": "raccoon-work",
			"x-client-platform": "desktop-windows-x64",
			"x-client-version": "1.3.2",
			"x-client-os-version": "10.0.22631",
			"x-client-channel": "official",
		});
	});

	it("carries none of the retired 1.1.9 Python-agent headers", () => {
		const headers = chatHeaders({ apiKey: TOKEN, env: ENV });
		const keys = Object.keys(headers).map((key) => key.toLowerCase());
		for (const retired of [
			"x-stainless-lang",
			"x-stainless-package-version",
			"x-stainless-os",
			"x-stainless-arch",
			"x-stainless-runtime",
			"x-stainless-runtime-version",
			"x-stainless-async",
			"x-stainless-retry-count",
			"x-stainless-read-timeout",
			"x-raccoon-session-id",
			"x-raccoon-turn-id",
			"x-raccoon-title",
			"x-raccoon-call-kind",
		]) {
			expect(keys).not.toContain(retired);
		}
		expect(headers["User-Agent"]).not.toContain("AsyncOpenAI");
	});

	it("filters relay/device/helper headers and cannot be half-overridden", () => {
		const headers = chatHeaders({
			apiKey: TOKEN,
			headers: {
				"X-Request-Id": "relay_js_1",
				"X-Client-Device-ID": "not-on-this-chain",
				"X-Client-Page": "chat",
				"X-Stainless-Raw-Response": "true",
				"User-Agent": "third-party-client",
				"x-client-version": "v1.1.0",
				"x-custom": "kept",
			},
			env: ENV,
		});
		expect(headers["X-Request-Id"]).toBeUndefined();
		expect(headers["x-client-device-id"]).toBeUndefined();
		expect(headers["X-Client-Page"]).toBeUndefined();
		expect(headers["X-Stainless-Raw-Response"]).toBeUndefined();
		expect(headers["User-Agent"]).toContain("raccoon-work/1.3.2");
		expect(headers["x-client-version"]).toBe("1.3.2");
		expect(headers["x-custom"]).toBe("kept");
	});

	it("omits empty, personal and invalid organization codes", () => {
		for (const code of ["", "personal", "not\nascii", "x".repeat(257)]) {
			const headers = chatHeaders({ apiKey: TOKEN, env: { XHX_ORG_CODE: code, ...ENV } });
			expect(headers["X-Org-Code"]).toBeUndefined();
		}
		const headers = chatHeaders({ apiKey: TOKEN, env: { XHX_ORG_CODE: "org-123", ...ENV } });
		expect(headers["X-Org-Code"]).toBe("org-123");
		const keys = Object.keys(headers).map((key) => key.toLowerCase());
		expect(keys.indexOf("x-org-code")).toBe(keys.indexOf("x-client-channel") + 1);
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

	it("rejects the retired Python-agent fingerprint and accepts the desktop identity", async () => {
		const token = mock.validAccessToken();
		const legacy = await fetch(`${mock.origin}/api/web/llm/v2/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				"User-Agent": "AsyncOpenAI/Python 2.8.0",
				"X-Stainless-Lang": "python",
				"X-Stainless-Package-Version": "2.8.0",
				"x-client-name": "@raccoon/office-desktop",
				"x-client-platform": "desktop-windows-x64",
				"x-client-version": "v1.1.9",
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
		expect(fixed?.headers["user-agent"]).toContain("raccoon-work/1.3.2");
		expect(fixed?.headers["x-client-name"]).toBe("raccoon-work");
		expect(fixed?.headers["x-client-version"]).toBe("1.3.2");
		expect(fixed?.headers["x-client-device-id"]).toBeUndefined();
		expect(fixed?.headers["x-stainless-lang"]).toBeUndefined();
		expect(fixed?.headers["x-raccoon-session-id"]).toBeUndefined();
		expect(fixed?.headers["x-client-os-version"]).toMatch(/^10\.0\.\d+$/);
	});

	it("carries the same identity on the v1 fallback", async () => {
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
			expect(call.headers["user-agent"]).toContain("raccoon-work/1.3.2");
			expect(call.headers["x-client-name"]).toBe("raccoon-work");
			expect(call.headers["x-client-version"]).toBe("1.3.2");
		}
	});
});
