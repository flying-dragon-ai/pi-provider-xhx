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

	/**
	 * The thinking field is the one thing a mock cannot prove: the gateway
	 * silently ignores a wrong field name and answers 200 with no reasoning.
	 * `sn-sensenova-6-9-flash` defaults to `off`, so a thinking block can only
	 * appear when `raccoon_thinking_level` actually reached the model.
	 */
	it("gets reasoning back when a thinking level is selected", async () => {
		const thinkingModel: Model<"openai-completions"> = {
			...model(),
			id: "sn-sensenova-6-9-flash",
			name: "SenseNova-6.9-Flash",
			reasoning: true,
			thinkingLevelMap: {
				off: "off",
				minimal: "level_1",
				low: "level_1",
				medium: "level_3",
				high: "level_5",
				xhigh: "level_5",
				max: "level_5",
			},
			contextWindow: 1_000_000,
			maxTokens: 100_000,
		};
		const context = normalizeContext({
			messages: [{ role: "user", content: "用一句话解释什么是快速排序。", timestamp: Date.now() }],
		});

		let final: { stopReason?: string; errorMessage?: string; content?: unknown[] } | undefined;
		for await (const event of streamXhx(thinkingModel, context, { apiKey: token, reasoning: "high", maxTokens: 2048 })) {
			if (event.type === "done" || event.type === "error") {
				final = event.type === "done" ? event.message : event.error;
			}
		}

		expect(final?.errorMessage ?? "").toBe("");
		const thinking = (final?.content ?? [])
			.filter((part): part is { type: "thinking"; thinking: string } => (part as { type: string }).type === "thinking")
			.map((part) => part.thinking)
			.join("");
		expect(thinking.trim()).not.toBe("");
	}, 120_000);
});
