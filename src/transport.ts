/**
 * The transport the official desktop client uses for chat.
 *
 * `startHostedModelRelay` calls `node:https.request` with
 * `agent: new https.Agent({ keepAlive: false })`. That matters for the
 * fingerprint: `fetch` (undici) adds `accept`, `accept-language`,
 * `sec-fetch-mode`, `user-agent` and `accept-encoding` on its own, and none of
 * those appear on an official chat request. A raw `https.request` adds only
 * `Host`, `Connection` and `Content-Length`.
 *
 * The response is handed back as a `GatewayResponse` rather than a `Response`.
 * Wrapping the socket in a web `ReadableStream` costs about 10 us per turn in
 * the read loop — measured against the same bytes read straight off the Node
 * stream. `readResponseLines` accepts both Node and web streams.
 */

import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { Readable } from "node:stream";

/** The official client disables keep-alive, so every request carries `Connection: close`. */
const httpAgent = new HttpAgent({ keepAlive: false });
const httpsAgent = new HttpsAgent({ keepAlive: false });

/** A response body as either transport hands it over. */
export type ResponseBody = ReadableStream<Uint8Array> | Readable;

/**
 * The part of `Response` this extension uses. A real `Response` satisfies it, so
 * an injected `fetch` keeps working unchanged.
 */
export interface GatewayResponse {
	readonly ok: boolean;
	readonly status: number;
	readonly headers: Headers;
	readonly body: ResponseBody | null;
	text(): Promise<string>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<GatewayResponse>;

function headersOf(init: RequestInit): Record<string, string> {
	const out: Record<string, string> = {};
	const source = init.headers;
	if (source === undefined) return out;
	if (source instanceof Headers) {
		source.forEach((value, key) => {
			out[key] = value;
		});
		return out;
	}
	if (Array.isArray(source)) {
		for (const entry of source) {
			const [key, value] = entry;
			if (key !== undefined && value !== undefined) out[key] = value;
		}
		return out;
	}
	for (const [key, value] of Object.entries(source)) {
		if (value !== undefined) out[key] = String(value);
	}
	return out;
}

function bodyOf(init: RequestInit): string | Buffer | undefined {
	const body = init.body;
	if (body === undefined || body === null) return undefined;
	if (typeof body === "string") return body;
	if (body instanceof Uint8Array) return Buffer.from(body);
	throw new TypeError("officialFetch accepts a string or byte body only");
}

async function collectText(stream: Readable): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

export function officialFetch(url: string, init: RequestInit): Promise<GatewayResponse> {
	const target = new URL(url);
	const secure = target.protocol === "https:";
	const send = secure ? httpsRequest : httpRequest;
	const body = bodyOf(init);
	const signal = init.signal;
	// Reject before creating a ClientRequest: destroying one before its error
	// listener is installed can terminate the host process.
	if (signal?.aborted) return Promise.reject(signal.reason);

	return new Promise<GatewayResponse>((resolve, reject) => {
		const request = send(
			target,
			{
				method: init.method ?? "GET",
				agent: secure ? httpsAgent : httpAgent,
				headers: headersOf(init),
			},
			(response) => {
				const status = response.statusCode ?? 502;
				const headers = new Headers();
				for (const [key, value] of Object.entries(response.headers)) {
					if (value === undefined) continue;
					if (Array.isArray(value)) for (const item of value) headers.append(key, item);
					else headers.set(key, value);
				}
				response.once("close", cleanup);
				resolve({
					ok: status >= 200 && status < 300,
					status,
					headers,
					// 204 and 304 carry no body.
					body: status === 204 || status === 304 ? null : response,
					text: () => collectText(response),
				});
			},
		);

		function cleanup(): void {
			signal?.removeEventListener("abort", abort);
		}

		function abort(): void {
			request.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Request was aborted"));
		}

		request.on("error", (error) => {
			cleanup();
			reject(error);
		});
		if (signal != null) {
			if (signal.aborted) abort();
			else signal.addEventListener("abort", abort, { once: true });
		}
		request.end(body);
	});
}
