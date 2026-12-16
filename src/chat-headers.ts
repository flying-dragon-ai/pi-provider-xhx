/**
 * Request identity for the official desktop client's chat path.
 *
 * Desktop 1.3.2 no longer sends model calls from a Python agent. The
 * `box-agent-acp` runtime that ships beside it contains no `chat/completions`
 * string at all, and the app bundles the OpenAI JavaScript stack instead
 * (`@ai-sdk/openai` 1.3.24 over `openai` 4.104.0). What 1.3.2 puts on a chat
 * request is the same desktop identity it puts on every other request:
 *
 *   x-client-name: raccoon-work      (package.json `clientName`, not the npm name)
 *   x-client-platform / -version / -os-version / -channel
 *
 * The 1.1.9 Python-agent fingerprint — `AsyncOpenAI/Python 2.8.0`, the
 * `X-Stainless-*` set, `X-RACCOON-Session-ID` / `Turn-ID` / `Title` — is gone:
 * none of those strings exist anywhere in the 1.3.2 bundle. Sending them is a
 * shape the current official client cannot produce, which is the failure mode
 * the 1.0.4 fix was written to avoid in the first place.
 *
 * This stays separate from the account/control-plane headers in `device.ts`.
 * Both report the same desktop identity now, but the chat path builds its own
 * copy so a provider-wide header cannot leak into it.
 */

import { execFileSync } from "node:child_process";
import { platform } from "node:os";
import { CLIENT_CHANNEL, CLIENT_NAME, CLIENT_PLATFORM, CLIENT_VERSION, USER_AGENT } from "./constants.ts";

/**
 * Header names that never belong on the chat path. `X-Request-Id` belongs to
 * the mobile/web relay chain, and `x-client-device-id` is control-plane state
 * that the chat call does not carry.
 */
const PROHIBITED_CHAT_HEADERS = new Set([
	"x-request-id",
	"x-client-device-id",
	"x-client-page",
	"x-stainless-raw-response",
	"x-stainless-helper-method",
]);

/** All official identity headers are rebuilt here; caller values cannot drift them. */
const OFFICIAL_CHAT_HEADERS = new Set([
	"content-type",
	"accept",
	"user-agent",
	"authorization",
	"x-client-name",
	"x-client-platform",
	"x-client-version",
	"x-client-os-version",
	"x-client-channel",
	"x-org-code",
]);

/**
 * A header value the HTTP layer will accept and the gateway can compare:
 * visible ASCII, no control characters, bounded length. Invalid values are
 * dropped whole — no escaping and no truncation — because a rewritten value is
 * itself a shape the official client does not send.
 */
function safeHeaderValue(value: unknown): string | undefined {
	const raw = typeof value === "string" ? value.trim() : "";
	if (raw === "" || raw.length > 256 || !/^[\x20-\x7e]+$/.test(raw)) return undefined;
	return raw;
}

function lowerMap(entries: [string, string | null][]): Map<string, string> {
	const map = new Map<string, string>();
	for (const [key, value] of entries) {
		const safe = safeHeaderValue(value);
		if (safe !== undefined) map.set(key.toLowerCase(), safe);
	}
	return map;
}

/** Organization accounts carry the code; personal/empty/invalid values send nothing. */
function orgCode(env?: Record<string, string>, extras?: Map<string, string>): string | undefined {
	const candidate =
		safeHeaderValue(env?.XHX_ORG_CODE ?? process.env.XHX_ORG_CODE) ?? safeHeaderValue(extras?.get("x-org-code"));
	if (candidate === undefined || /^personal$/i.test(candidate)) return undefined;
	return candidate;
}

let cachedOsVersion: string | undefined;

/**
 * The desktop client declares its own OS build. Environment first (tests and
 * mirrors), then the Windows build number, then the documented baseline.
 */
function clientOsVersion(env?: Record<string, string>): string {
	for (const key of ["RACCOON_CLIENT_OS_VERSION", "XHX_CLIENT_OS_VERSION"] as const) {
		const explicit = safeHeaderValue(env?.[key] ?? process.env[key]);
		if (explicit !== undefined) return explicit;
	}
	if (cachedOsVersion !== undefined) return cachedOsVersion;
	if (platform() === "win32") {
		try {
			const output = execFileSync(
				"reg",
				["query", "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion", "/v", "CurrentBuildNumber"],
				{ encoding: "utf8", timeout: 1_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
			);
			const build = /CurrentBuildNumber\s+REG_SZ\s+(\d+)/i.exec(output)?.[1];
			cachedOsVersion = build !== undefined ? `10.0.${build}` : "10.0.22631";
		} catch {
			cachedOsVersion = "10.0.22631";
		}
	} else {
		cachedOsVersion = "10.0.22631";
	}
	return cachedOsVersion;
}

export interface ChatHeadersInput {
	apiKey: string;
	/** Caller headers. Official identity and prohibited relay headers are filtered. */
	headers?: Record<string, string | null>;
	env?: Record<string, string>;
}

/**
 * Assemble the official 1.3.2 chat header set, in wire order: content
 * negotiation, authorization, desktop identity, optional org code.
 */
export function chatHeaders(input: ChatHeadersInput): Record<string, string> {
	const token = input.apiKey.trim().replace(/^Bearer\s+/i, "");
	const extras = lowerMap(Object.entries(input.headers ?? {}));
	const org = orgCode(input.env, extras);
	const osVersion = clientOsVersion(input.env);

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json",
		"User-Agent": USER_AGENT,
		Authorization: `Bearer ${token}`,
		"x-client-name": CLIENT_NAME,
		"x-client-platform": CLIENT_PLATFORM,
		"x-client-version": CLIENT_VERSION,
		"x-client-os-version": osVersion,
		"x-client-channel": CLIENT_CHANNEL,
	};
	if (org !== undefined) headers["X-Org-Code"] = org;

	// Custom caller headers stay available, but never under an official or
	// prohibited name: a half-overridden fingerprint is the failure mode.
	for (const [key, value] of Object.entries(input.headers ?? {})) {
		const safe = safeHeaderValue(value);
		if (safe === undefined) continue;
		const lower = key.toLowerCase();
		if (OFFICIAL_CHAT_HEADERS.has(lower) || PROHIBITED_CHAT_HEADERS.has(lower)) continue;
		headers[key] = safe;
	}
	return headers;
}
