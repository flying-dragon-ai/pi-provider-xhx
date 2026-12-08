/**
 * Extension-overhead benchmark: how much of a turn is ours.
 *
 * The live gateway dominates wall time with network and model latency, so it
 * cannot show what this extension costs. This bench removes the network
 * entirely: `streamSimple` is given a `fetch` that returns a pre-built SSE body
 * from memory, so every millisecond measured is work this extension does —
 * header construction, transcript conversion, body serialisation, SSE parsing,
 * event emission.
 *
 *   node bench/overhead-bench.mjs [--turns 200] [--chunks 40] [--json]
 *   node bench/overhead-bench.mjs --mode socket      # sanity check over a real socket
 *
 * Outputs `METRIC name=value` lines for the autoresearch harness.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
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
const CHUNKS = argOf("--chunks", 40);
const WARMUP = argOf("--warmup", 20);
const HISTORY = argOf("--history", 20);
const ROUNDS = argOf("--rounds", 3);
const MODE = args.includes("--mode") ? args[args.indexOf("--mode") + 1] : "stub";
const asJson = args.includes("--json");

process.env.XHX_MIN_INTERVAL_MS = "0";

/**
 * Seed a device store so the header builder takes its real path. Without a
 * bound record the lookup short-circuits and the bench measures a cheaper turn
 * than production runs.
 *
 * The store is seeded under a throwaway HOME rather than through
 * `XHX_DEVICE_STORE`, so the path resolution runs the same branch production
 * runs (env unset → `join(homedir(), …)`) without touching the real store.
 */
const BENCH_USER = "pu-01a1eee6-1984-7528-9031-30f0d900cfc9";
const benchHome = fs.mkdtempSync(path.join(os.tmpdir(), "xhx-bench-"));
process.env.USERPROFILE = benchHome;
process.env.HOME = benchHome;
delete process.env.XHX_DEVICE_STORE;
const storePath = path.join(benchHome, ".pi", "agent", "xhx-device.json");
fs.mkdirSync(path.dirname(storePath), { recursive: true });
fs.writeFileSync(
	storePath,
	JSON.stringify({
		[BENCH_USER]: {
			clientDeviceId: "11111111-2222-4333-8444-555555555555",
			deviceId: "dev661a4f8ed8f787b0445668aa5f7-cc21-4abf-9ec7-0fbfda0e1078",
			boundAt: "2026-12-02T12:33:23.701Z",
		},
	}),
);

/** One SSE frame per chunk, the shape the gateway actually sends. */
function frame(index, chunks) {
	if (index === 0) {
		return `data: ${JSON.stringify({ id: "chatcmpl-bench", object: "chat.completion.chunk", created: 1, model: "sn-glm-5-3-flash", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] })}\n\n`;
	}
	if (index === chunks + 1) {
		return `data: ${JSON.stringify({ id: "chatcmpl-bench", object: "chat.completion.chunk", created: 1, model: "sn-glm-5-3-flash", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 32, completion_tokens: chunks, total_tokens: 32 + chunks } })}\n\ndata: [DONE]\n\n`;
	}
	return `data: ${JSON.stringify({ id: "chatcmpl-bench", object: "chat.completion.chunk", created: 1, model: "sn-glm-5-3-flash", choices: [{ index: 0, delta: { content: `tok${index} ` } }] })}\n\n`;
}

/** The whole answer as one buffer, plus the frame boundaries for chunked delivery. */
function buildPayload(chunks) {
	const parts = [];
	for (let i = 0; i <= chunks + 1; i += 1) parts.push(frame(i, chunks));
	const text = parts.join("");
	return { text, bytes: Buffer.from(text, "utf8"), parts };
}

const payload = buildPayload(CHUNKS);

/** A fetch that answers from memory: no socket, no server, no DNS. */
function stubFetch() {
	return async () => {
		const encoder = new TextEncoder();
		const body = new ReadableStream({
			start(controller) {
				for (const part of payload.parts) controller.enqueue(encoder.encode(part));
				controller.close();
			},
		});
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
	};
}

/** The same answer over a real loopback socket, to confirm the stub is not flattering. */
function startMock() {
	const server = http.createServer((req, res) => {
		if (!req.url?.endsWith("/chat/completions")) {
			res.writeHead(404).end();
			return;
		}
		req.resume();
		req.on("end", () => {
			res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
			let index = 0;
			const pump = () => {
				if (index > CHUNKS + 1) {
					res.end();
					return;
				}
				res.write(frame(index, CHUNKS));
				index += 1;
				setImmediate(pump);
			};
			pump();
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			resolve({ origin: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) });
		});
	});
}

let mock;
if (MODE === "socket") {
	mock = await startMock();
	process.env.XHX_ORIGIN = mock.origin;
}

const { default: xhxExtension } = await import(pathToFileURL(path.join(root, "dist/index.js")).href);
const { normalizeContext } = await import("@earendil-works/pi-ai/utils/transcript");

const providers = new Map();
xhxExtension({ registerProvider: (id, config) => providers.set(id, config), registerCommand: () => {}, on: () => () => {} });
const provider = providers.get("xhx");
if (!provider) throw new Error("provider not registered");

const base = provider.models.find((m) => m.id === "sn-glm-5-3-flash");
if (!base) throw new Error("model not registered");
const model = { ...base, provider: "xhx", api: "openai-completions" };

// A transcript of realistic size: the body builder walks every message.
const history = [];
for (let i = 0; i < HISTORY; i += 1) {
	history.push({ role: "user", content: `question ${i} `.repeat(20), timestamp: Date.now() });
	history.push({ role: "assistant", content: [{ type: "text", text: `answer ${i} `.repeat(40) }], timestamp: Date.now() });
}
history.push({ role: "user", content: "final question", timestamp: Date.now() });
const context = normalizeContext({ messages: history });

const fetchImpl = MODE === "socket" ? undefined : stubFetch();

/** A JWT-shaped token: the header builder reads the account id out of it. */
const b64 = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const benchToken = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: BENCH_USER, exp: 4102444800 })}.sig`;

async function oneTurn() {
	const started = performance.now();
	let firstToken = 0;
	let events = 0;
	let final;
	const options = { apiKey: benchToken };
	if (fetchImpl) options.fetch = fetchImpl;
	for await (const event of provider.streamSimple(model, context, options)) {
		events += 1;
		if (firstToken === 0 && event.type === "text_delta") firstToken = performance.now() - started;
		if (event.type === "done" || event.type === "error") final = event;
	}
	return {
		total: performance.now() - started,
		firstToken,
		events,
		ok: final?.type === "done",
		error: final?.type === "error" ? final.error.errorMessage : null,
	};
}

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};
const pct = (values, p) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};

for (let i = 0; i < WARMUP; i += 1) await oneTurn();

// Several rounds, each reporting its own median: the run-to-run spread comes
// from machine state, not from sampling, so the median of round medians is the
// stable number to compare across code changes.
const roundMedians = [];
const roundFirsts = [];
const allRuns = [];
for (let round = 0; round < ROUNDS; round += 1) {
	const runs = [];
	for (let i = 0; i < TURNS; i += 1) runs.push(await oneTurn());
	allRuns.push(...runs);
	roundMedians.push(median(runs.map((r) => r.total)));
	roundFirsts.push(median(runs.filter((r) => r.firstToken > 0).map((r) => r.firstToken)));
}

const failures = allRuns.filter((r) => !r.ok);
const totals = allRuns.map((r) => r.total);
const firsts = allRuns.filter((r) => r.firstToken > 0).map((r) => r.firstToken);
const events = allRuns.map((r) => r.events);

const summary = {
	mode: MODE,
	turns: TURNS,
	chunks: CHUNKS,
	payload_kb: Number((payload.bytes.length / 1024).toFixed(1)),
	failures: failures.length,
	turn_ms_median: Number(median(roundMedians).toFixed(3)),
	turn_ms_min: Number(Math.min(...totals).toFixed(3)),
	turn_ms_p95: Number(pct(totals, 95).toFixed(3)),
	first_token_ms_median: Number(median(roundFirsts).toFixed(3)),
	events_median: median(events),
	events_per_sec: Number(((median(events) / median(roundMedians)) * 1000).toFixed(1)),
	rss_mb: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
};

if (asJson) {
	console.log(JSON.stringify(summary, null, 2));
} else {
	console.log(`METRIC turn_ms=${summary.turn_ms_min}`);
	console.log(`METRIC turn_ms_median=${summary.turn_ms_median}`);
	console.log(`METRIC first_token_ms=${summary.first_token_ms_median}`);
	console.log(`METRIC turn_ms_p95=${summary.turn_ms_p95}`);
	console.log(`METRIC events_per_sec=${summary.events_per_sec}`);
	console.log(`METRIC rss_mb=${summary.rss_mb}`);
	console.log(`METRIC failures=${summary.failures}`);
	console.log(
		`# mode=${MODE} turns=${TURNS} chunks=${CHUNKS} payload=${summary.payload_kb}KB events=${summary.events_median} ` +
			`turn=${summary.turn_ms_median}ms p95=${summary.turn_ms_p95}ms first=${summary.first_token_ms_median}ms`,
	);
	if (failures.length > 0) console.log(`# first failure: ${failures[0].error}`);
}

if (mock) await mock.close();
