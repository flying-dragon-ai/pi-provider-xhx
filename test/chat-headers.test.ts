import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai/compat";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { chatHeaders } from "../src/chat-headers.ts";
import { resetRestrictions, resetStreamingVerdict, streamXhx } from "../src/stream.ts";
import { makeJwt, startMockUpstream, type MockUpstream } from "./mock-upstream.ts";

const TOKEN = makeJwt({ sub: "user-1", exp: 4_102_444_800 });
const BODY = { model: "sn-glm-5-3-flash", messages: [{ role: "user", content: "hello" }] };

const OFFICIAL_KEYS = [
	"content-type",
	"accept",
	"user-agent",
	"x-stainless-lang",
	"x-stainless-package-version",
	"x-stainless-os",
	"x-stainless-arch",
	"x-stainless-runtime",
	"x-stainless-runtime-version",
	"authorization",
	"x-stainless-async",
	"x-raccoon-session-id",
	"x-raccoon-turn-id",
	"x-raccoon-title",
	"x-raccoon-call-kind",
	"x-client-name",
	"x-client-platform",
	"x-client-version",
	"x-client-os-version",
	"x-client-channel",
	"x-stainless-retry-count",
	"x-stainless-read-timeout",
];

describe("official desktop agent chat headers", () => {
	it("sends the complete, ordered SDK + agent + desktop identity", () => {
		const headers = chatHeaders({ apiKey: TOKEN, body: BODY, env: { RACCOON_CLIENT_OS_VERSION: "10.0.22631" } });
		expect(Object.keys(headers).map((key) => key.toLowerCase())).toEqual(OFFICIAL_KEYS);
		expect(headers).toMatchObject({
			"Content-Type": "application/json",
			Accept: "application/json",
			"User-Agent": "AsyncOpenAI/Python 2.8.0",
			"X-Stainless-Lang": "python",
			"X-Stainless-Package-Version": "2.8.0",
			"X-Stainless-OS": "Windows",
			"X-Stainless-Arch": "x64",
			"X-Stainless-Runtime": "CPython",
			"X-Stainless-Runtime-Version": "3.12.13",
			Authorization: `Bearer ${TOKEN}`,
			"X-Stainless-Async": "async:asyncio",
			"X-RACCOON-Title": "codex",
			"X-RACCOON-Call-Kind": "main",
			"x-client-name": "@raccoon/office-desktop",
			"x-client-platform": "desktop-windows-x64",
			"x-client-version": "v1.3.2",
			"x-client-os-version": "10.0.22631",
			"x-client-channel": "official",
			"X-Stainless-Retry-Count": "0",
			"X-Stainless-Read-Timeout": "1200.0",
		});
		expect(headers["X-RACCOON-Session-ID"]).toMatch(/^sess-0-[0-9a-f]{8}$/);
		expect(headers["X-RACCOON-Turn-ID"]).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
		);
	});

	it("keeps a conversation's session id stable but mints a turn id per request", () => {
		const first = chatHeaders({ apiKey: TOKEN, body: BODY, env: { RACCOON_CLIENT_OS_VERSION: "10.0.22631" } });
		const second = chatHeaders({ apiKey: TOKEN, body: BODY, env: { RACCOON_CLIENT_OS_VERSION: "10.0.22631" } });
		const other = chatHeaders({
			apiKey: TOKEN,
			body: { ...BODY, messages: [{ role: "user", content: "a different conversation" }] },
			env: { RACCOON_CLIENT_OS_VERSION: "10.0.22631" },
		});
		expect(first["X-RACCOON-Session-ID"]).toBe(second["X-RACCOON-Session-ID"]);
		expect(first["X-RACCOON-Turn-ID"]).not.toBe(second["X-RACCOON-Turn-ID"]);
		expect(other["X-RACCOON-Session-ID"]).not.toBe(first["X-RACCOON-Session-ID"]);
	});

	it("prefers pi's conversation id over the transcript so compaction cannot churn the session", () => {
		const before = chatHeaders({
			apiKey: TOKEN,
			body: BODY,
			sessionId: "pi-session-abc",
			env: { RACCOON_CLIENT_OS_VERSION: "10.0.22631" },
		});
		const afterCompaction = chatHeaders({
			apiKey: TOKEN,
			body: { ...BODY, messages: [{ role: "user", content: "a rewritten summary of the conversation" }] },
			sessionId: "pi-session-abc",
			env: { RACCOON_CLIENT_OS_VERSION: "10.0.22631" },
		});
		const otherSession = chatHeaders({
			apiKey: TOKEN,
			body: BODY,
			sessionId: "pi-session-xyz",
			env: { RACCOON_CLIENT_OS_VERSION: "10.0.22631" },
		});
		expect(afterCompaction["X-RACCOON-Session-ID"]).toBe(before["X-RACCOON-Session-ID"]);
		expect(otherSession["X-RACCOON-Session-ID"]).not.toBe(before["X-RACCOON-Session-ID"]);
	});

	it("passes through an official incoming session id and never forwards its raw input header", () => {
		const headers = chatHeaders({
			apiKey: TOKEN,
			body: BODY,
			headers: { "x-session-id": "sess-3-deadbeef", "x-extra": "kept" },
			env: { RACCOON_CLIENT_OS_VERSION: "10.0.22631" },
		});
		expect(headers["X-RACCOON-Session-ID"]).toBe("sess-3-deadbeef");
		expect(headers["x-session-id"]).toBeUndefined();
		expect(headers["x-extra"]).toBe("kept");
	});

	it("filters relay/device/helper headers and cannot be half-overridden", () => {
		const headers = chatHeaders({
			apiKey: TOKEN,
			body: BODY,
			headers: {
				"X-Request-Id": "relay_js_1",
				"X-Client-Device-ID": "not-on-this-chain",
				"X-Client-Page": "chat",
				"X-Stainless-Raw-Response": "true",
				"User-Agent": "third-party-client",
				"x-client-version": "v1.1.0",
				"x-custom": "kept",
			},
			env: { RACCOON_CLIENT_OS_VERSION: "10.0.22631" },
		});
		expect(headers["X-Request-Id"]).toBeUndefined();
		expect(headers["x-client-device-id"]).toBeUndefined();
		expect(headers["X-Client-Page"]).toBeUndefined();
		expect(headers["X-Stainless-Raw-Response"]).toBeUndefined();
		expect(headers["User-Agent"]).toBe("AsyncOpenAI/Python 2.8.0");
		expect(headers["x-client-version"]).toBe("v1.3.2");
		expect(headers["x-custom"]).toBe("kept");
	});

	it("omits empty, personal and invalid organization codes", () => {
		for (const code of ["", "personal", "not\nascii", "x".repeat(257)]) {
			const headers = chatHeaders({
				apiKey: TOKEN,
				body: BODY,
				env: { XHX_ORG_CODE: code, RACCOON_CLIENT_OS_VERSION: "10.0.22631" },
			});
			expect(headers["X-Org-Code"]).toBeUndefined();
		}
		const headers = chatHeaders({
			apiKey: TOKEN,
			body: BODY,
			env: { XHX_ORG_CODE: "org-123", RACCOON_CLIENT_OS_VERSION: "10.0.22631" },
		});
		expect(headers["X-Org-Code"]).toBe("org-123");
		const keys = Object.keys(headers).map((key) => key.toLowerCase());
		expect(keys.indexOf("x-org-code")).toBe(keys.indexOf("x-client-channel") + 1);
		expect(keys.indexOf("x-stainless-retry-count")).toBe(keys.indexOf("x-org-code") + 1);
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

	it("reproduces the legacy half-fingerprint rejection and verifies the fixed request", async () => {
		const token = mock.validAccessToken();
		const legacy = await fetch(`${mock.origin}/api/web/llm/v2/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0",
				"x-client-name": "@raccoon/office-desktop",
				"x-client-platform": "desktop-windows-x64",
				"x-client-version": "v1.1.0",
				"x-client-channel": "official",
				"x-client-device-id": "old-device-id",
				"X-Org-Code": "",
			},
			body: JSON.stringify({ model: "sn-glm-5-3-flash", messages: [{ role: "user", content: "hello" }], stream: true }),
		});
		expect(legacy.status).toBe(429);
		await expect(legacy.json()).resolves.toMatchObject({ error: { code: 200109 } });

		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] });
		const result = await collect(streamXhx(model(), context, { apiKey: token }));
		expect(result.stopReason).toBe("stop");
		const fixed = mock.requests.filter((request) => request.path.endsWith("/chat/completions"))[1];
		expect(fixed?.headers["user-agent"]).toBe("AsyncOpenAI/Python 2.8.0");
		expect(fixed?.headers["x-client-version"]).toBe("v1.3.2");
		expect(fixed?.headers["x-client-device-id"]).toBeUndefined();
		expect(fixed?.headers["x-raccoon-session-id"]).toMatch(/^sess-0-[0-9a-f]{8}$/);
		expect(fixed?.headers["x-client-os-version"]).toMatch(/^10\.0\.\d+$/);
		expect(fixed?.headers["x-stainless-read-timeout"]).toBe("1200.0");
	});
	it("carries the same official fingerprint on the v1 fallback, with a fresh turn id per attempt", async () => {
		await mock.close();
		mock = await startMockUpstream({ enforceOfficialChatIdentity: true, streamBroken: true });
		process.env.XHX_ORIGIN = mock.origin;

		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] });
		const result = await collect(streamXhx(model(), context, { apiKey: mock.validAccessToken(), sessionId: "conv-1" }));
		expect(result.stopReason).toBe("stop");

		const calls = mock.requests.filter((request) => request.path.endsWith("/chat/completions"));
		expect(calls).toHaveLength(2);
		expect(calls[0]?.path).toContain("/llm/v2/");
		expect(calls[1]?.path).toContain("/llm/v1/");
		for (const call of calls) {
			expect(call.headers["user-agent"]).toBe("AsyncOpenAI/Python 2.8.0");
			expect(call.headers["x-stainless-package-version"]).toBe("2.8.0");
			expect(call.headers["x-client-version"]).toBe("v1.3.2");
			expect(call.headers["x-raccoon-session-id"]).toMatch(/^sess-0-[0-9a-f]{8}$/);
		}
		expect(calls[0]?.headers["x-raccoon-session-id"]).toBe(calls[1]?.headers["x-raccoon-session-id"]);
		expect(calls[0]?.headers["x-raccoon-turn-id"]).not.toBe(calls[1]?.headers["x-raccoon-turn-id"]);
	});

});
