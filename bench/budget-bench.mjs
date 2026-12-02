/**
 * Output-budget benchmark against the live gateway.
 *
 * One run = one budget policy (`XHX_BUDGET_MODE`) over a fixed, diverse prompt
 * set. The metric is whether the user got a complete answer, plus what it cost.
 *
 *   node bench/budget-bench.mjs --variant floor --json
 *
 * Success per case (objective, not tuned to any implementation):
 *   - no error event
 *   - stopReason !== "length"
 *   - non-empty text OR at least one tool call
 *
 * Cost is the final message's usage; an internal escalation retry is not
 * exercised on the streaming path (it cannot be, once bytes are emitted), so
 * this number is the real per-answer cost of the shipped path.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const args = process.argv.slice(2);
const variant = args.includes("--variant") ? args[args.indexOf("--variant") + 1] : "baseline";
const asJson = args.includes("--json");

const authPath = path.join(process.env.USERPROFILE ?? process.env.HOME ?? "", ".pi/agent/auth.json");
const auth = JSON.parse(fs.readFileSync(authPath, "utf8"));
const token = (auth.xhx || auth.providers?.xhx)?.access;
if (!token) throw new Error("no xhx credential in auth.json");

process.env.XHX_BUDGET_MODE = variant;
process.env.XHX_MIN_INTERVAL_MS = "400";

const { default: xhxExtension } = await import(pathToFileURL(path.join(root, "dist/index.js")).href);
const { normalizeContext } = await import("@earendil-works/pi-ai/utils/transcript");

const providers = new Map();
xhxExtension({
	registerProvider: (id, config) => providers.set(id, config),
	registerCommand: () => {},
	on: () => () => {},
});
const provider = providers.get("xhx");
if (!provider) throw new Error("provider not registered");

const readFileTool = {
	name: "read_file",
	description: "Read a text file from disk",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

const CASES = [
	{
		id: "short",
		model: "sn-glm-5-3-flash",
		prompt: "用一句话说明什么是 TCP 三次握手。",
	},
	{
		id: "long",
		model: "sn-glm-5-3-flash",
		prompt: "写一份 800 字的产品需求文档大纲，主题：离线优先的笔记应用。要求分章节展开。",
	},
	{
		id: "reasoning",
		model: "sn-kimi-k3-1-pro",
		prompt: "证明不存在最大的素数，要求逐步推导。",
		reasoning: "max",
	},
	{
		id: "tool",
		model: "sn-glm-5-3-flash",
		prompt: "用 read_file 读取 /etc/hostname，不要解释。",
		tools: [readFileTool],
	},
	{
		id: "tiny-budget",
		model: "sn-kimi-k3-1-pro",
		// Same prompt as "reasoning", only the budget differs: this isolates the
		// budget variable instead of confounding it with prompt difficulty.
		prompt: "证明不存在最大的素数，要求逐步推导。",
		reasoning: "max",
		maxTokens: 256,
	},
];

function modelFor(id) {
	const base = provider.models.find((m) => m.id === id);
	if (!base) throw new Error(`model ${id} not registered`);
	return { ...base, provider: "xhx", api: "openai-completions" };
}

async function runCase(testCase) {
	const model = modelFor(testCase.model);
	const context = normalizeContext({
		messages: [{ role: "user", content: testCase.prompt, timestamp: Date.now() }],
		...(testCase.tools ? { tools: testCase.tools } : {}),
	});
	const options = { apiKey: token };
	if (testCase.reasoning) options.reasoning = testCase.reasoning;
	if (testCase.maxTokens !== undefined) options.maxTokens = testCase.maxTokens;

	const startedAt = Date.now();
	let final;
	let errorMessage;
	for await (const event of provider.streamSimple(model, context, options)) {
		if (event.type === "done") final = event.message;
		if (event.type === "error") errorMessage = event.error.errorMessage;
	}
	const wallMs = Date.now() - startedAt;

	const text = (final?.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	const toolCalls = (final?.content ?? []).filter((part) => part.type === "toolCall").length;
	const stopReason = final?.stopReason ?? "error";
	const ok = errorMessage === undefined && stopReason !== "length" && (text.trim() !== "" || toolCalls > 0);

	return {
		id: testCase.id,
		ok,
		stopReason,
		errorMessage: errorMessage ?? null,
		textChars: text.length,
		toolCalls,
		outputTokens: final?.usage.output ?? 0,
		reasoningTokens: final?.usage.reasoning ?? 0,
		inputTokens: final?.usage.input ?? 0,
		wallMs,
	};
}

const cases = [];
for (const testCase of CASES) {
	try {
		cases.push(await runCase(testCase));
	} catch (error) {
		cases.push({
			id: testCase.id,
			ok: false,
			stopReason: "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			textChars: 0,
			toolCalls: 0,
			outputTokens: 0,
			reasoningTokens: 0,
			inputTokens: 0,
			wallMs: 0,
		});
	}
}

const passed = cases.filter((c) => c.ok).length;
const summary = {
	variant,
	success_rate: Number((passed / cases.length).toFixed(4)),
	passed,
	total: cases.length,
	output_tokens: cases.reduce((sum, c) => sum + c.outputTokens, 0),
	reasoning_tokens: cases.reduce((sum, c) => sum + c.reasoningTokens, 0),
	wall_ms: cases.reduce((sum, c) => sum + c.wallMs, 0),
	cases,
};

if (asJson) {
	console.log(JSON.stringify(summary, null, 2));
} else {
	console.log(
		`${summary.variant}: success ${summary.passed}/${summary.total} (${summary.success_rate}), ` +
			`output ${summary.output_tokens} tok, reasoning ${summary.reasoning_tokens} tok, ${summary.wall_ms} ms`,
	);
	for (const c of cases) {
		console.log(
			`  ${c.ok ? "ok  " : "FAIL"} ${c.id.padEnd(12)} stop=${c.stopReason.padEnd(7)} ` +
				`chars=${String(c.textChars).padStart(5)} tools=${c.toolCalls} out=${String(c.outputTokens).padStart(5)} ` +
				`reason=${String(c.reasoningTokens).padStart(5)} ${c.wallMs}ms` +
				(c.errorMessage ? ` err=${c.errorMessage.slice(0, 80)}` : ""),
		);
	}
}
