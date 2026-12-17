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
 * The result is wrapped in a `Response` so the rest of the request path does not
 * care which transport produced it.
 */

import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

/** The official client disables keep-alive, so every request carries `Connection: close`. */
const httpAgent = new HttpAgent({ keepAlive: false });
const httpsAgent = new HttpsAgent({ keepAlive: false });

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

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

export function officialFetch(url: string, init: RequestInit): Promise<Response> {
	const target = new URL(url);
	const secure = target.protocol === "https:";
	const send = secure ? httpsRequest : httpRequest;
	const body = bodyOf(init);
	const signal = init.signal;

	return new Promise<Response>((resolve, reject) => {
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
				// 204 and 304 must not carry a body, and `Response` rejects one.
				const empty = status === 204 || status === 304;
				response.once("close", cleanup);
				resolve(
					new Response(empty ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>), {
						status,
						headers,
					}),
				);
			},
		);

		function cleanup(): void {
			signal?.removeEventListener("abort", abort);
		}

		function abort(): void {
			request.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Request was aborted"));
		}

		if (signal != null) {
			if (signal.aborted) {
				abort();
				return;
			}
			signal.addEventListener("abort", abort, { once: true });
		}

		request.on("error", (error) => {
			cleanup();
			reject(error);
		});
		request.end(body);
	});
}
