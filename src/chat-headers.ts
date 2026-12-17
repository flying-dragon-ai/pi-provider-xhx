/**
 * Request identity for the official desktop client's chat path.
 *
 * Desktop 1.3.3 does not send a chat request from the renderer, from an SDK, or
 * from the Python agent. `startHostedModelRelay` in the main process forwards
 * the agent's body to `/api/web/llm/v2/chat/completions` with
 * `node:https.request` and exactly two headers:
 *
 *   content-type: application/json
 *   authorization: Bearer <token>
 *
 * Node adds `Host`, `Connection: close` and `Content-Length`. Nothing else is on
 * the wire: no user agent, no `Accept`, no `x-client-*`, no `accept-encoding`.
 * The 1.1.9 Python-agent set and the 1.3.2 desktop set are both absent from the
 * 1.3.3 bundle, and a request carrying either is a shape the current client
 * cannot produce.
 *
 * Caller headers are dropped rather than merged. A half-overridden fingerprint
 * is the failure mode this module exists to prevent, and every header beyond the
 * two below is a divergence the gateway can compare.
 */

export interface ChatHeadersInput {
	apiKey: string;
}

/** Assemble the official 1.3.3 chat header set, in wire order. */
export function chatHeaders(input: ChatHeadersInput): Record<string, string> {
	const token = input.apiKey.trim().replace(/^Bearer\s+/i, "");
	return {
		"content-type": "application/json",
		authorization: `Bearer ${token}`,
	};
}
