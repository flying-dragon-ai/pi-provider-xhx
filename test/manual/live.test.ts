/**
 * Live smoke test against the real gateway. Skipped unless a token is supplied:
 *
 *   XHX_ACCESS_TOKEN=eyJ… npx vitest run test/manual/live.test.ts
 *
 * It exercises the real `streamXhx` path — header set, device lookup, SSE
 * parsing — which the mock cannot prove. One request, 32 output tokens.
 */

import { describe, expect, it } from "vitest";
import type { Model } from "@earendil-works/pi-ai/compat";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { streamXhx } from "../../src/stream.ts";

const token = process.env.XHX_ACCESS_TOKEN?.trim() ?? "";

function model(): Model<"openai-completions"> {
	return {
		id: "sn-glm-5-3-flash",
		name: "GLM-5.3 Flash",
		provider: "xhx",
		api: "openai-completions",
		baseUrl: "https://xiaohuanxiong.com/api/web/llm/v2",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
}

describe.skipIf(token === "")("live gateway", () => {
	it("answers a chat turn through the real stream path", async () => {
		const context = normalizeContext({
			messages: [{ role: "user", content: "reply with the single word: ok", timestamp: Date.now() }],
		});

		let final: { stopReason?: string; errorMessage?: string; content?: unknown[] } | undefined;
		for await (const event of streamXhx(model(), context, { apiKey: token, maxTokens: 32 })) {
			if (event.type === "done" || event.type === "error") {
				final = event.type === "done" ? event.message : event.error;
			}
		}

		expect(final?.errorMessage ?? "").toBe("");
		expect(final?.stopReason).toBe("stop");
		const text = (final?.content ?? [])
			.filter((part): part is { type: "text"; text: string } => (part as { type: string }).type === "text")
			.map((part) => part.text)
			.join("");
		expect(text.toLowerCase()).toContain("ok");
	}, 60_000);
});
