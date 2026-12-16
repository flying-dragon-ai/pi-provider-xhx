/**
 * Request identity for the official desktop client's chat path.
 *
 * The 200109 verdict names "non-official client access" explicitly, and the
 * request that reaches `/llm/v2/chat/completions` has to be a shape the official
 * client can actually produce. Desktop 1.3.2 does not send model calls from the
 * Electron/relay layer; its built-in Python agent (`box-agent-acp`) sends them
 * through `openai` Python SDK 2.8.0 + httpx. That request therefore carries
 * three groups at once, and any one group alone is a shape the real client
 * cannot send:
 *
 *   - the Python SDK fingerprint (`User-Agent: AsyncOpenAI/Python ...` and
 *     `X-Stainless-*`)
 *   - the agent session correlation headers (`X-RACCOON-*`)
 *   - the desktop client identity (`x-client-*`)
 *
 * The old browser user agent plus a partial `x-client-*` set is exactly such a
 * half fingerprint: it looks like third-party traffic even though the values
 * themselves are official.
 *
 * This is deliberately separate from the account/control-plane headers in
 * `device.ts`: balance, bind and heartbeat use the desktop control-plane
 * identity and are not assembled here.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { platform } from "node:os";
import { jwtUserId } from "./jwt.ts";

/** Chat path client version; the official desktop bundle is 1.3.2. */
const CHAT_CLIENT_VERSION = "v1.3.2";

/** Python SDK version bundled with the desktop client's agent. */
const SDK_VERSION = "2.8.0";

/** Agent-facing product title. A user message must never become this value. */
const AGENT_TITLE = "codex";

/** Official read timeout in seconds, formatted the way the Python client sends it. */
const SDK_READ_TIMEOUT = "1200.0";

/** Session ids look like `sess-<decimal>-<8 lowercase hex>`. */
const SESSION_PATTERN = /^sess-\d+-[0-9a-f]{8}$/;

/** Keys an upstream caller may use to express its own session affinity. */
const INCOMING_SESSION_KEYS = ["x-session-id", "x-opencode-session", "x-session-affinity"] as const;

/** Body fields, in priority order, that can seed a stable session id. */
const BODY_SESSION_KEYS = [
	"conversation_id",
	"conversationId",
	"session_id",
	"sessionId",
	"prompt_cache_key",
	"promptCacheKey",
] as const;

/**
 * Header names that never belong on the chat path. `X-Request-Id` belongs to
 * the mobile/web relay chain, `x-client-device-id` has no server-side account
 * device on this chain (official 1.3.2 sends none), and the Stainless helper
 * headers are not sent by the real client.
 */
const PROHIBITED_CHAT_HEADERS = new Set([
	"x-request-id",
	"x-client-device-id",
	"x-client-page",
	"x-stainless-raw-response",
	"x-stainless-helper-method",
	...INCOMING_SESSION_KEYS,
]);

/** All official identity headers are rebuilt here; caller values cannot drift them. */
const OFFICIAL_CHAT_HEADERS = new Set([
	"content-type",
	"accept",
	"user-agent",
	"x-stainless-lang",
	"x-stainless-package-version",
	"x-stainless-os",
	"x-stainless-arch",
	"x-stainless-runtime",
	"x-stainless-runtime-version",
	"authorization",
	"x-stainless-async",
	"x-raccoon-session-id",
	"x-raccoon-turn-id",
	"x-raccoon-title",
	"x-raccoon-call-kind",
	"x-client-name",
	"x-client-platform",
	"x-client-version",
	"x-client-os-version",
	"x-client-channel",
	"x-org-code",
	"x-stainless-retry-count",
	"x-stainless-read-timeout",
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

/**
 * Stable per-account id for session derivation. The JWT `sub` is ideal; for a
 * token without one, a short hash keeps different accounts apart without
 * putting the token itself into a header.
 */
function accountKey(apiKey: string): string {
	const userId = jwtUserId(apiKey);
	if (userId !== "") return userId;
	return createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
}

/**
 * Derivation is a pure function of (account, seed) and the seed is stable for a
 * whole conversation, so the digest is memoised. The map is bounded: a long
 * session touches one entry per conversation, and the oldest is dropped first.
 */
const SESSION_CACHE_LIMIT = 64;
const sessionCache = new Map<string, string>();

/** `sess-0-` + first four digest bytes of the documented derivation formula. */
function deriveSessionId(account: string, seed: string): string {
	// A seed can be a whole first user message. Caching only short seeds keeps the
	// map's memory bounded; a long seed is hashed directly and costs one digest.
	const cacheable = seed.length <= 256;
	const key = cacheable ? `${account}\0${seed}` : "";
	if (cacheable) {
		const cached = sessionCache.get(key);
		if (cached !== undefined) return cached;
	}
	const digest = createHash("sha256")
		.update(`raccoon-session-v1\0${account}\0${seed}`)
		.digest("hex")
		.slice(0, 8);
	const derived = `sess-0-${digest}`;
	if (cacheable) {
		if (sessionCache.size >= SESSION_CACHE_LIMIT) {
			const oldest = sessionCache.keys().next();
			if (!oldest.done) sessionCache.delete(oldest.value);
		}
		sessionCache.set(key, derived);
	}
	return derived;
}

function seedFromBody(body: Record<string, unknown>): string {
	for (const key of BODY_SESSION_KEYS) {
		const value = body[key];
		if (typeof value === "string" && value.trim() !== "") return value.trim();
	}
	const messages = Array.isArray(body.messages) ? body.messages : [];
	for (const message of messages) {
		if (!message || typeof message !== "object") continue;
		const record = message as Record<string, unknown>;
		if (record.role !== "user") continue;
		if (typeof record.content === "string" && record.content.trim() !== "") return record.content.trim();
		if (Array.isArray(record.content)) {
			for (const part of record.content) {
				if (part && typeof part === "object" && (part as Record<string, unknown>).type === "text") {
					const text = (part as Record<string, unknown>).text;
					if (typeof text === "string" && text.trim() !== "") return text.trim();
				}
			}
		}
	}
	return "";
}

/**
 * Same conversation must keep one session id across turns; different
 * conversations must not share one. An incoming id that is already in the
 * official shape passes through unchanged.
 */
export function sessionIdFor(
	account: string,
	body: Record<string, unknown>,
	extras?: Map<string, string>,
	sessionId?: string,
): string {
	for (const key of INCOMING_SESSION_KEYS) {
		const incoming = extras?.get(key);
		if (incoming !== undefined) {
			return SESSION_PATTERN.test(incoming) ? incoming : deriveSessionId(account, incoming);
		}
	}
	// pi's own conversation id outranks the transcript: compaction rewrites the
	// first user message, and two sessions can open with the same words. Either
	// would otherwise churn the session id mid-conversation.
	const stable = sessionId?.trim();
	if (stable !== undefined && stable !== "") return deriveSessionId(account, stable);
	return deriveSessionId(account, seedFromBody(body));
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
 * The SDK fingerprint declares Windows even when this code runs elsewhere, and
 * the desktop client declares its own OS build. Environment first (tests and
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
				["query", "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion", "/v", "CurrentBuildNumber"],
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
	body: Record<string, unknown>;
	/** pi's stable conversation id; the best session seed when present. */
	sessionId?: string;
	/** Caller headers. Official identity and prohibited relay headers are filtered. */
	headers?: Record<string, string | null>;
	env?: Record<string, string>;
}

/**
 * Assemble the official 1.3.2 chat header set, in wire order:
 * content negotiation, SDK fingerprint, authorization, async flag, agent
 * correlation, desktop identity, optional org code, retry bookkeeping.
 */
export function chatHeaders(input: ChatHeadersInput): Record<string, string> {
	const token = input.apiKey.trim().replace(/^Bearer\s+/i, "");
	const extras = lowerMap(Object.entries(input.headers ?? {}));
	const account = accountKey(token);
	const session = sessionIdFor(account, input.body, extras, input.sessionId);
	const org = orgCode(input.env, extras);
	const osVersion = clientOsVersion(input.env);

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json",
		"User-Agent": `AsyncOpenAI/Python ${SDK_VERSION}`,
		"X-Stainless-Lang": "python",
		"X-Stainless-Package-Version": SDK_VERSION,
		"X-Stainless-OS": "Windows",
		"X-Stainless-Arch": "x64",
		"X-Stainless-Runtime": "CPython",
		"X-Stainless-Runtime-Version": "3.12.13",
		Authorization: `Bearer ${token}`,
		"X-Stainless-Async": "async:asyncio",
		"X-RACCOON-Session-ID": session,
		"X-RACCOON-Turn-ID": randomUUID(),
		"X-RACCOON-Title": AGENT_TITLE,
		"X-RACCOON-Call-Kind": "main",
		"x-client-name": "@raccoon/office-desktop",
		"x-client-platform": "desktop-windows-x64",
		"x-client-version": CHAT_CLIENT_VERSION,
		"x-client-os-version": osVersion,
		"x-client-channel": "official",
	};
	if (org !== undefined) headers["X-Org-Code"] = org;
	headers["X-Stainless-Retry-Count"] = "0";
	headers["X-Stainless-Read-Timeout"] = SDK_READ_TIMEOUT;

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
