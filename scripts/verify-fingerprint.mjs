#!/usr/bin/env node
/**
 * One-to-one check of the disguise.
 *
 * Captures the requests this extension actually sends, compares them field by
 * field against `docs/fingerprint.json` (the official 1.3.3 requests, derived
 * from the client's own bundle), and reports every difference together with the
 * provenance of the expected value.
 *
 * The check is a full-shape comparison, not a whitelist: a header that is
 * neither in the spec nor in the transport's own set fails, because a header the
 * official client cannot produce is exactly the divergence this exists to catch.
 *
 *   node scripts/verify-fingerprint.mjs           # offline, against a local recorder
 *   node scripts/verify-fingerprint.mjs --live    # also replay the chat request at the real gateway
 *
 * Exit 0 = every field matches, 1 = drift, 2 = could not run.
 *
 * The recorder is a real HTTP server, so the request under test is the one the
 * production code path builds — not a re-implementation of it.
 */

import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const LIVE = process.argv.includes("--live");
const SPEC = JSON.parse(readFileSync("docs/fingerprint.json", "utf8"));
const ORIGIN = "https://xiaohuanxiong.com";

const TOKEN = (() => {
	const explicit = process.env.XHX_ACCESS_TOKEN?.trim();
	if (explicit) return explicit;
	try {
		const store = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8"));
		return typeof store?.xhx?.access === "string" ? store.xhx.access.trim() : "";
	} catch {
		return "";
	}
})();

/** A JWT-shaped token: the device store keys on the account id inside it. */
function fakeJwt() {
	const enc = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ sub: "verify-fingerprint", exp: 4_102_444_800 })}.sig`;
}

const CATALOG = {
	code: 0,
	data: {
		categories: [
			{
				type: "chat",
				models: [
					{
						name: "sn-glm-5-4",
						description: "GLM-5.4",
						display_description: "适合复杂办公任务、代码开发和调试等任务",
						visible: true,
						context_window: 1_000_000,
						max_tokens: 100_000,
						params: {
							raccoon_thinking: {
								supported: true,
								can_disable: false,
								default_level: "level_1",
								display_levels: [{ value: "level_1" }, { value: "level_3" }, { value: "level_5" }],
							},
						},
					},
				],
			},
		],
	},
};

const SSE = [
	`data: ${JSON.stringify({ id: "verify", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}`,
	"",
	`data: ${JSON.stringify({
		id: "verify",
		choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	})}`,
	"",
	"data: [DONE]",
	"",
].join("\n");

/** Records every request and answers the endpoints the extension calls. */
function startRecorder() {
	const seen = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			seen.push({ method: req.method, path: req.url, headers: { ...req.headers }, body });
			if (req.url?.includes("model_catalog")) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(CATALOG));
				return;
			}
			if (req.url?.includes("devices_current_bind")) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ code: 0, data: { device_id: "dev-verify", trusted_device: true } }));
				return;
			}
			if (req.url?.includes("chat/completions")) {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end(SSE);
				return;
			}
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end("{}");
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			resolve({ origin: `http://127.0.0.1:${port}`, seen, close: () => new Promise((done) => server.close(done)) });
		});
	});
}

async function loadSources() {
	// Inside node_modules so the bundled file resolves the peer packages the same
	// way the extension does at runtime.
	const cache = join("node_modules", ".cache");
	mkdirSync(cache, { recursive: true });
	const dir = mkdtempSync(join(cache, "xhx-fingerprint-"));
	await build({
		entryPoints: ["src/stream.ts", "src/catalog.ts", "src/device.ts"],
		bundle: true,
		platform: "node",
		format: "esm",
		outdir: dir,
		external: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"],
		logLevel: "silent",
	});
	const stream = await import(pathToFileURL(join(dir, "stream.js")).href);
	const catalog = await import(pathToFileURL(join(dir, "catalog.js")).href);
	const device = await import(pathToFileURL(join(dir, "device.js")).href);
	return { stream, catalog, device, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function model(baseUrl) {
	return {
		id: "sn-glm-5-4",
		name: "GLM-5.4",
		provider: "xhx",
		api: "openai-completions",
		baseUrl,
		reasoning: true,
		thinkingLevelMap: {
			off: "level_1",
			minimal: "level_1",
			low: "level_1",
			medium: "level_3",
			high: "level_5",
			xhigh: "level_5",
			max: "level_5",
		},
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 100_000,
	};
}

/**
 * Compare one header set against a spec section. Returns rows and a failure
 * count. `transportHeaders` are the ones the HTTP layer adds on its own; they
 * are allowed but still checked when the spec pins a value.
 */
function compareHeaders(label, actual, spec) {
	const rows = [];
	let failures = 0;
	const lower = new Map(Object.entries(actual).map(([key, value]) => [key.toLowerCase(), value]));
	const allowed = new Set([
		...Object.keys(spec.headers),
		...Object.keys(spec.transportHeaders ?? {}),
	]);

	for (const [name, rule] of Object.entries(spec.headers)) {
		const value = lower.get(name);
		if (value === undefined) {
			if (rule.optional === true) continue;
			rows.push({ label, field: name, expected: rule.value ?? rule.pattern, actual: "(absent)", source: rule.source, ok: false });
			failures += 1;
			continue;
		}
		const ok = rule.value !== undefined ? value === rule.value : new RegExp(rule.pattern).test(value);
		rows.push({ label, field: name, expected: rule.value ?? `~${rule.pattern}`, actual: value, source: rule.source, ok });
		if (!ok) failures += 1;
	}

	for (const [name, rule] of Object.entries(spec.transportHeaders ?? {})) {
		const value = lower.get(name);
		if (value === undefined || rule.value === undefined) continue;
		const ok = value === rule.value;
		rows.push({ label, field: name, expected: rule.value, actual: value, source: rule.source, ok });
		if (!ok) failures += 1;
	}

	for (const [name, source] of Object.entries(spec.forbiddenHeaders ?? {})) {
		const value = lower.get(name);
		const ok = value === undefined;
		rows.push({ label, field: name, expected: "(absent)", actual: value ?? "(absent)", source, ok });
		if (!ok) failures += 1;
	}

	// Full shape: a header nobody expected is a divergence, not a detail.
	for (const name of lower.keys()) {
		if (allowed.has(name)) continue;
		rows.push({ label, field: name, expected: "(absent)", actual: lower.get(name), source: "unexpected", ok: false });
		failures += 1;
	}

	return { rows, failures };
}

function compareBody(label, actual, spec) {
	const rows = [];
	let failures = 0;
	const body = JSON.parse(actual || "{}");
	for (const field of spec.required) {
		const ok = Object.hasOwn(body, field);
		rows.push({ label, field, expected: "(present)", actual: ok ? "present" : "(absent)", source: "bundle", ok });
		if (!ok) failures += 1;
	}
	for (const field of spec.forbidden) {
		const ok = !Object.hasOwn(body, field);
		rows.push({
			label,
			field,
			expected: "(absent)",
			actual: ok ? "(absent)" : JSON.stringify(body[field]),
			source: "bundle",
			ok,
		});
		if (!ok) failures += 1;
	}
	return { rows, failures };
}

function print(rows) {
	const width = Math.max(...rows.map((row) => row.field.length), 8);
	for (const row of rows) {
		const mark = row.ok ? "ok  " : "FAIL";
		const actual = row.actual.length > 64 ? `${row.actual.slice(0, 61)}...` : row.actual;
		console.log(`  ${mark} ${row.label.padEnd(13)} ${row.field.padEnd(width)}  ${actual.padEnd(46)} [${row.source}]`);
	}
}

async function main() {
	const recorder = await startRecorder();
	const { stream, catalog, device, cleanup } = await loadSources();
	const storeDir = mkdtempSync(join(tmpdir(), "xhx-verify-"));
	process.env.XHX_ORIGIN = recorder.origin;
	process.env.XHX_MIN_INTERVAL_MS = "0";
	process.env.XHX_DEVICE_STORE = join(storeDir, "device.json");
	delete process.env.XHX_ORG_CODE;

	const token = fakeJwt();
	let rows = [];
	let failures = 0;

	try {
		const { normalizeContext } = await import("@earendil-works/pi-ai/utils/transcript");
		const context = normalizeContext({
			messages: [{ role: "user", content: "verify the fingerprint", timestamp: Date.now() }],
		});
		for await (const event of stream.streamXhx(model(`${recorder.origin}/api/web/llm/v2`), context, {
			apiKey: token,
			maxTokens: 64,
		})) {
			if (event.type === "error") throw new Error(event.error?.errorMessage ?? "stream failed");
		}
		await catalog.fetchCatalog(token);
		await device.bindDevice(token, "verify-fingerprint");

		const chat = recorder.seen.find((entry) => entry.path?.includes("chat/completions"));
		const control = recorder.seen.find((entry) => entry.path?.includes("model_catalog"));
		const bind = recorder.seen.find((entry) => entry.path?.includes("devices_current_bind"));
		if (!chat || !control || !bind) throw new Error("the recorder did not see all three requests");

		const chatHeaders = compareHeaders("chat", chat.headers, SPEC.chat);
		const chatBody = compareBody("chat body", chat.body, SPEC.chat.body);
		const catalogHeaders = compareHeaders("catalog", control.headers, SPEC.catalog);
		const deviceHeaders = compareHeaders("device", bind.headers, SPEC.device);
		const deviceBody = compareBody("device body", bind.body, SPEC.device.body);
		rows = [
			...chatHeaders.rows,
			...chatBody.rows,
			...catalogHeaders.rows,
			...deviceHeaders.rows,
			...deviceBody.rows,
		];
		failures =
			chatHeaders.failures +
			chatBody.failures +
			catalogHeaders.failures +
			deviceHeaders.failures +
			deviceBody.failures;

		console.log(`${SPEC.client} — ${SPEC.derivedFrom}`);
		console.log(`captured ${recorder.seen.length} request(s) from the real code path\n`);
		print(rows);

		if (LIVE) {
			if (TOKEN === "") {
				console.log("\nlive: skipped, no token (set XHX_ACCESS_TOKEN)");
			} else {
				const headers = { ...chat.headers, authorization: `Bearer ${TOKEN}` };
				delete headers.host;
				delete headers["content-length"];
				const response = await fetch(`${ORIGIN}/api/web/llm/v2/chat/completions`, {
					method: "POST",
					headers,
					body: chat.body,
				});
				const text = await response.text();
				const blocked = /200109|200108/.test(text);
				console.log(`\nlive: HTTP ${response.status}${blocked ? " — RISK BLOCK" : ""}`);
				if (!response.ok || blocked) failures += 1;
			}
		}

		console.log(`\n${failures === 0 ? "match: every field agrees with the official client" : `${failures} field(s) differ`}`);
	} finally {
		cleanup();
		rmSync(storeDir, { recursive: true, force: true });
		await recorder.close();
	}

	process.exit(failures === 0 ? 0 : 1);
}

await main();
