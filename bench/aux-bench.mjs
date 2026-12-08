/**
 * Auxiliary-path benchmark: the one-shot calls around a session.
 *
 * These run once per session or per command, so they are not hot — but they sit
 * on the session-start path and on `/xhx`, and a slow parse there is a visible
 * pause. Measured against a local mock that answers instantly, so the number is
 * this extension's own work: fetch setup, JSON parse, mapping.
 *
 *   node bench/aux-bench.mjs [--turns 200] [--json]
 */

import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
	const at = args.indexOf(name);
	return at >= 0 ? Number(args[at + 1]) : fallback;
};
const TURNS = argOf("--turns", 200);
const asJson = args.includes("--json");

process.env.XHX_MIN_INTERVAL_MS = "0";

/** Seven models, the shape the live catalog returns. */
const CATALOG = {
	code: 0,
	data: {
		categories: [
			{
				type: "chat",
				models: Array.from({ length: 7 }, (_, i) => ({
					name: `sn-model-${i}`,
					description: `model-${i}`,
					display_description: `Model ${i}`,
					tags: ["chat"],
					context_window: 131072,
					max_tokens: 8192,
					params: {
						raccoon_thinking: {
							managed: true,
							supported: true,
							can_disable: false,
							default_level: "level_1",
							display_levels: [
								{ value: "level_1", label: "Minimal" },
								{ value: "level_3", label: "Medium" },
								{ value: "level_5", label: "Max" },
							],
						},
					},
				})),
			},
		],
	},
};

const BALANCE = { code: 0, data: { total: 12345, used: 2345, remaining: 10000, topup: 0 } };

function startMock() {
	const server = http.createServer((req, res) => {
		const url = req.url ?? "";
		req.resume();
		req.on("end", () => {
			const body = url.includes("model_catalog") ? CATALOG : url.includes("balance") ? BALANCE : { code: 0, data: {} };
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			resolve({ origin: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) });
		});
	});
}

const mock = await startMock();
process.env.XHX_ORIGIN = mock.origin;

const { default: xhxExtension } = await import(pathToFileURL(path.join(root, "dist/index.js")).href);
const providers = new Map();
xhxExtension({ registerProvider: (id, config) => providers.set(id, config), registerCommand: () => {}, on: () => () => {} });
const provider = providers.get("xhx");
if (!provider) throw new Error("provider not registered");

const credential = { type: "oauth", access: "a.b.c", refresh: "r" };
const context = { credential, allowNetwork: true, signal: AbortSignal.timeout(5_000) };

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};

async function timeIt(label, fn) {
	for (let i = 0; i < 20; i += 1) await fn();
	const runs = [];
	for (let i = 0; i < TURNS; i += 1) {
		const started = performance.now();
		await fn();
		runs.push(performance.now() - started);
	}
	return { label, ms: Number(median(runs).toFixed(3)), min: Number(Math.min(...runs).toFixed(3)) };
}

const results = [];
results.push(await timeIt("refreshModels (catalog fetch + parse + map)", () => provider.refreshModels(context)));

const summary = { turns: TURNS, results };
if (asJson) {
	console.log(JSON.stringify(summary, null, 2));
} else {
	for (const row of results) console.log(`METRIC ${row.label.split(" ")[0]}_ms=${row.min}`);
	console.log("# auxiliary paths, local mock, median / min over " + TURNS + " runs");
	for (const row of results) console.log(`  ${row.label.padEnd(46)} median ${row.ms}ms  min ${row.min}ms`);
}

await mock.close();
