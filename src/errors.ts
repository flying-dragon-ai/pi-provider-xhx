/**
 * Error text for the operator.
 *
 * `fetch` reports every transport failure as `TypeError: fetch failed` and keeps
 * the real reason in `cause` (ECONNRESET, UND_ERR_SOCKET, a TLS error, a proxy
 * closing an idle connection). Printing only `message` turns all of those into
 * one useless line, so the chain is flattened here instead.
 */

const CAUSE_KEYS = ["code", "errno", "syscall", "hostname", "address", "port"] as const;
const MAX_DEPTH = 4;

function describeOne(error: Error): string {
	const parts = [error.message !== "" ? error.message : error.name];
	const record = error as unknown as Record<string, unknown>;
	const extra: string[] = [];
	for (const key of CAUSE_KEYS) {
		const value = record[key];
		if (typeof value === "string" || typeof value === "number") extra.push(`${key}=${value}`);
	}
	if (extra.length > 0) parts.push(`(${extra.join(", ")})`);
	return parts.join(" ");
}

/** Flatten an error and its `cause` chain into one line. */
export function describeError(error: unknown, depth = 0): string {
	if (error === null || error === undefined) return "";
	if (typeof error === "string") return error;
	if (!(error instanceof Error)) return String(error);
	const head = describeOne(error);
	const cause = (error as { cause?: unknown }).cause;
	if (cause === undefined || cause === null || depth >= MAX_DEPTH) return head;
	const nested = describeError(cause, depth + 1);
	return nested === "" ? head : `${head} <- ${nested}`;
}

/** True when the text describes a connection that died before the response completed. */
export function isTransportFailure(text: string): boolean {
	return /fetch failed|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|UND_ERR_|socket hang up|other side closed|premature close/i.test(
		text,
	);
}

/** True when the text describes a request that ran out of its own time budget. */
export function isTimeoutFailure(text: string): boolean {
	return /TimeoutError|timed out|timeout|aborted due to timeout/i.test(text);
}
