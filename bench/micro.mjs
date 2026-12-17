/**
 * Where a turn's microseconds go, and what the alternatives cost.
 *
 * `overhead-bench.mjs` says a turn costs ~100 us. This splits that number into
 * the parts a change can reach, and prices the obvious alternatives so a
 * rewrite is a measurement rather than a guess.
 *
 *   node bench/micro.mjs
 *
 * Every number is microseconds per turn over 20k iterations, after a 2k warmup.
 * The host is noisy: treat a difference under ~10% as unmeasured.
 */

import { Readable } from "node:stream";

const CHUNKS = 40;
const N = 20_000;

function frame(index, chunks) {
	if (index === 0) {
		return `data: ${JSON.stringify({ id: "chatcmpl-bench", object: "chat.completion.chunk", created: 1, model: "sn-glm-5-3-flash", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] })}\n\n`;
	}
	if (index === chunks + 1) {
		return `data: ${JSON.stringify({ id: "chatcmpl-bench", object: "chat.completion.chunk", created: 1, model: "sn-glm-5-3-flash", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 32, completion_tokens: chunks, total_tokens: 32 + chunks } })}\n\ndata: [DONE]\n\n`;
	}
	return `data: ${JSON.stringify({ id: "chatcmpl-bench", object: "chat.completion.chunk", created: 1, model: "sn-glm-5-3-flash", choices: [{ index: 0, delta: { content: `tok${index} ` } }] })}\n\n`;
}

const parts = [];
for (let i = 0; i <= CHUNKS + 1; i += 1) parts.push(frame(i, CHUNKS));
const text = parts.join("");
const buffers = parts.map((part) => Buffer.from(part, "utf8"));
const payloads = text
	.split("\n")
	.filter((line) => line.startsWith("data:") && line !== "data: [DONE]")
	.map((line) => line.slice(5).trim());

const messages = [];
for (let i = 0; i < 20; i += 1) {
	messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i} `.repeat(20) });
}
const body = { model: "sn-glm-5-3-flash", messages, stream: true, max_tokens: 8192 };

function time(label, fn) {
	for (let i = 0; i < 2000; i += 1) fn();
	const started = performance.now();
	for (let i = 0; i < N; i += 1) fn();
	console.log(`${(((performance.now() - started) * 1000) / N).toFixed(2).padStart(8)} us  ${label}`);
}

async function timeAsync(label, fn) {
	for (let i = 0; i < 2000; i += 1) await fn();
	const started = performance.now();
	for (let i = 0; i < N; i += 1) await fn();
	console.log(`${(((performance.now() - started) * 1000) / N).toFixed(2).padStart(8)} us  ${label}`);
}

function webBody() {
	const encoder = new TextEncoder();
	return new ReadableStream({
		start(controller) {
			for (const part of parts) controller.enqueue(encoder.encode(part));
			controller.close();
		},
	});
}

console.log("— request path —");
time("JSON.stringify(body)", () => JSON.stringify(body));
time("AbortSignal.timeout", () => AbortSignal.timeout(600_000));
time("Object.fromEntries(headers)", () => Object.fromEntries(new Headers({ "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })));
time("process.env read", () => process.env.XHX_TIMEOUT_MS);

console.log("\n— response path —");
time("JSON.parse x42", () => {
	for (const payload of payloads) JSON.parse(payload);
});
time("TextDecoder x42 (stream)", () => {
	const decoder = new TextDecoder();
	for (const buffer of buffers) decoder.decode(buffer, { stream: true });
});
time("Buffer.toString x42", () => {
	for (const buffer of buffers) buffer.toString("utf8");
});

console.log("\n— transport —");
await timeAsync("web stream: 42 read()", async () => {
	const reader = webBody().getReader();
	for (;;) {
		const { done } = await reader.read();
		if (done) break;
	}
});
await timeAsync("web stream: for await", async () => {
	for await (const _chunk of webBody()) {
		// drain
	}
});
await timeAsync("node stream: for await", async () => {
	for await (const _chunk of Readable.from(buffers)) {
		// drain
	}
});
await timeAsync("Readable.toWeb + 42 read()", async () => {
	const reader = Readable.toWeb(Readable.from(buffers)).getReader();
	for (;;) {
		const { done } = await reader.read();
		if (done) break;
	}
});

console.log("\n— event emission —");
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai/compat");
await timeAsync("44 event pushes", async () => {
	const stream = createAssistantMessageEventStream();
	const partial = { role: "assistant", content: [] };
	for (let i = 0; i < 44; i += 1) stream.push({ type: "text_delta", contentIndex: 0, delta: "x", partial });
	stream.end();
	for await (const _event of stream) {
		// drain
	}
});

console.log(`\n${buffers.length} chunks, ${payloads.length} data frames, ${text.length} chars`);
