#!/usr/bin/env node
/**
 * Print the exact bytes this extension puts on the wire.
 *
 * `verify-fingerprint.mjs` is a whitelist: it proves the expected headers are
 * present and the forbidden ones absent. It cannot see what the transport adds
 * on its own — `host`, `connection`, `accept-encoding`, `content-length` — nor
 * the order the headers go out in. Both are part of the shape a gateway can
 * compare, so this tool records the raw request head instead of a parsed map.
 *
 *   node scripts/dump-wire.mjs            # chat + catalog, raw head and body
 *   node scripts/dump-wire.mjs --json     # machine-readable capture
 *
 * Exit 0 = captured, 2 = could not run.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const JSON_OUT = process.argv.includes("--json");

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
						visible: true,
						context_window: 1_000_000,
						max_tokens: 100_000,
					},
				],
			},
		],
	},
};

const SSE = [
	`data: ${JSON.stringify({ id: "wire", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}`,
	"",
	`data: ${JSON.stringify({ id: "wire", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
	"",
	"data: [DONE]",
	"",
].join("\n");

function fakeJwt() {
	const enc = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ sub: "dump-wire", exp: 4_102_444_800 })}.sig`;
}

/**
 * A raw TCP listener, so the capture is the bytes the client wrote — not a
 * parsed header map that has already lost order and case.
 */
function startRecorder() {
	const seen = [];
	const server = createServer((socket) => {
		let buffer = Buffer.alloc(0);
		let head = "";
		let bodyLength = 0;
		let body = Buffer.alloc(0);
		let responded = false;

		const respond = () => {
			if (responded) return;
			responded = true;
			const isCatalog = head.includes("model_catalog");
			const payload = isCatalog ? JSON.stringify(CATALOG) : SSE;
			const type = isCatalog ? "application/json" : "text/event-stream";
			socket.end(
				`HTTP/1.1 200 OK\r\nContent-Type: ${type}\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
			);
		};

		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			if (head === "") {
				const split = buffer.indexOf("\r\n\r\n");
				if (split === -1) return;
				head = buffer.subarray(0, split).toString("latin1");
				const match = /^content-length:\s*(\d+)$/im.exec(head);
				bodyLength = match ? Number(match[1]) : 0;
				body = buffer.subarray(split + 4);
			}
			if (body.length >= bodyLength) {
				seen.push({ head, body: body.subarray(0, bodyLength).toString("utf8") });
				respond();
			}
		});
		socket.on("error", () => {});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			resolve({ origin: `http://127.0.0.1:${port}`, seen, close: () => new Promise((done) => server.close(done)) });
		});
	});
}

async function loadSources() {
	const cache = join("node_modules", ".cache");
	mkdirSync(cache, { recursive: true });
	const dir = mkdtempSync(join(cache, "xhx-wire-"));
	await build({
		entryPoints: ["src/stream.ts", "src/catalog.ts"],
		bundle: true,
		platform: "node",
		format: "esm",
		outdir: dir,
		external: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"],
		logLevel: "silent",
	});
	const stream = await import(pathToFileURL(join(dir, "stream.js")).href);
	const catalog = await import(pathToFileURL(join(dir, "catalog.js")).href);
	return { stream, catalog, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function model(baseUrl) {
	return {
		id: "sn-glm-5-4",
		name: "GLM-5.4",
		provider: "xhx",
		api: "openai-completions",
		baseUrl,
		reasoning: true,
		thinkingLevelMap: { off: "level_1", minimal: "level_1", low: "level_1", medium: "level_3", high: "level_5", xhigh: "level_5", max: "level_5" },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 100_000,
	};
}

async function main() {
	const recorder = await startRecorder();
	const { stream, catalog, cleanup } = await loadSources();
	process.env.XHX_ORIGIN = recorder.origin;
	process.env.XHX_MIN_INTERVAL_MS = "0";

	const token = fakeJwt();
	try {
		const { normalizeContext } = await import("@earendil-works/pi-ai/utils/transcript");
		const context = normalizeContext({ messages: [{ role: "user", content: "dump the wire", timestamp: Date.now() }] });
		for await (const event of stream.streamXhx(model(`${recorder.origin}/api/web/llm/v2`), context, { apiKey: token, maxTokens: 64 })) {
			if (event.type === "error") throw new Error(event.error?.errorMessage ?? "stream failed");
		}
		await catalog.fetchCatalog(token);

		if (JSON_OUT) {
			console.log(JSON.stringify(recorder.seen, null, 2));
		} else {
			for (const entry of recorder.seen) {
				console.log("=".repeat(78));
				console.log(entry.head);
				console.log("-".repeat(78));
				console.log(entry.body);
				console.log();
			}
		}
	} finally {
		cleanup();
		await recorder.close();
	}
	process.exit(0);
}

await main();
