/**
 * Protocol constants for the 小浣熊 (SenseTime Raccoon) web gateway.
 *
 * The values mirror the reverse-engineered surface documented by
 * https://github.com/haoxinyu1/xiaohuanxiong2api — the Go proxy that this
 * extension replaces. Every path below is verified against the live host:
 * `model_catalog` answers 401 without a bearer token, `/code/authorize`
 * answers 307, and `auth/v1/refresh` answers `code=100002` for a malformed
 * token.
 */
import { platform, release } from "node:os";

export const PROVIDER_ID = "xhx";
export const PROVIDER_NAME = "小浣熊 (Raccoon)";

export const DEFAULT_ORIGIN = "https://xiaohuanxiong.com";

/** Client identity the official desktop app reports on the authorize page. */
export const LOGIN_SOURCE = "desktop";
export const LOGIN_APP_NAME = "办公小浣熊客户端";

/** Custom scheme the authorize page redirects to. Browsers cannot open it. */
export const CALLBACK_SCHEME = "office-raccoon";
export const CALLBACK_HOST = "auth";
export const CALLBACK_PATH = "/callback";

/** Upstream business code for "authorization code already used or expired". */
export const CODE_EXPIRED = 200035;
/**
 * Client identity the official desktop app reports.
 *
 * `resolveDesktopClientPlatform('win32')` in the 1.3.3 bundle returns
 * `desktop-windows` — the `-x64` suffix was a 1.1.9-era value. The version is
 * `app.getVersion()`, read from the app's own `package.json`.
 *
 * There is no client name and no channel. 1.3.3 contains neither `raccoon-work`
 * nor `official` as a header value; both were 1.3.2-era strings that the current
 * client cannot produce.
 */
export const CLIENT_PLATFORM = "desktop-windows";
export const CLIENT_VERSION = "1.3.3";

/** Trusted-device endpoints (auth domain). The server assigns the device id. */
export const DEVICE_BIND_PATH = "/devices_current_bind";
export const DEVICE_HEARTBEAT_PATH = "/devices_current_heartbeat";

/** Refresh this long before the JWT `exp` so a request never races expiry. */
export const EXPIRY_MARGIN_MS = 5 * 60 * 1000;


let cachedOsVersion: string | undefined;

/**
 * The OS build the desktop client declares.
 *
 * The `os_version` field of the device-bind body. `buildDesktopDeviceMetadata`
 * in the 1.3.3 bundle passes `os.release()` straight through, so this returns
 * the same string the official client would report for this machine.
 *
 * Environment first (tests and mirrors), then the Windows build number, then
 * the documented baseline.
 */
export function clientOsVersion(env?: Record<string, string>): string {
	for (const key of ["RACCOON_CLIENT_OS_VERSION", "XHX_CLIENT_OS_VERSION"] as const) {
		const raw = (env?.[key] ?? process.env[key])?.trim();
		if (raw !== undefined && raw !== "" && raw.length <= 256 && /^[\x20-\x7e]+$/.test(raw)) return raw;
	}
	if (cachedOsVersion !== undefined) return cachedOsVersion;
	cachedOsVersion = platform() === "win32" ? release() : "10.0.22631";
	return cachedOsVersion;
}

/**
 * `X-Org-Code` on the catalog request.
 *
 * `hostedModels.request` attaches the office identity when the account belongs
 * to one and omits the header entirely for a personal account. An empty or
 * `personal` value must not be sent: the header's presence is what the gateway
 * reads, not its content.
 */
export function orgCode(env?: Record<string, string>): string | undefined {
	const raw = (env?.XHX_ORG_CODE ?? process.env.XHX_ORG_CODE)?.trim();
	if (raw === undefined || raw === "" || raw.length > 256 || !/^[\x20-\x7e]+$/.test(raw)) return undefined;
	if (/^personal$/i.test(raw)) return undefined;
	return raw;
}

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 32_768;

/** `XHX_ORIGIN` points the extension at a mirror or a local mock. */
export function resolveOrigin(env?: Record<string, string>): string {
	const raw = (env?.XHX_ORIGIN ?? process.env.XHX_ORIGIN)?.trim();
	if (!raw) return DEFAULT_ORIGIN;
	return raw.replace(/\/+$/, "");
}

export function llmBase(origin = resolveOrigin()): string {
	return `${origin}/api/web/llm/v2`;
}

/**
 * The v1 LLM gateway. The v2 endpoint is behind a risk control that blocks
 * non-official clients; v1 answers the same OpenAI shape without it.
 */
export function llmBaseV1(origin = resolveOrigin()): string {
	return `${origin}/api/web/llm/v1`;
}

export function authBase(origin = resolveOrigin()): string {
	return `${origin}/api/web/auth/v1`;
}

export function pointsBase(origin = resolveOrigin()): string {
	return `${origin}/api/web/points/v1`;
}

/**
 * Build the authorize URL for the loopback flow.
 *
 * The page validates the pair strictly (`E()` in the authorize chunk):
 * `redirect` must match `^http://127\.0\.0\.1:<port>/auth/callback$` with a
 * port in 1024..65535, `state` must be exactly 64 lowercase hex characters,
 * `login_source` must be `desktop`, and `desktop_callback` must be `loopback`.
 * When all of that holds the page redirects to the loopback URL with
 * `?code=…&state=…` instead of the `office-raccoon://` scheme.
 */
export function authorizeUrl(origin: string, state: string, redirect?: string): string {
	const url = new URL("/code/authorize", origin);
	url.searchParams.set("login_source", LOGIN_SOURCE);
	url.searchParams.set("appname", LOGIN_APP_NAME);
	url.searchParams.set("state", state);
	if (redirect) {
		url.searchParams.set("desktop_callback", "loopback");
		url.searchParams.set("redirect", redirect);
	}
	return url.toString();
}

/** Path the authorize page redirects to on the loopback server. */
export const LOOPBACK_PATH = "/auth/callback";

/** How long to wait for the browser to come back before offering a paste. */
export function loginTimeoutMs(): number {
	const raw = process.env.XHX_LOGIN_TIMEOUT_MS?.trim();
	const parsed = raw ? Number(raw) : Number.NaN;
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 5 * 60 * 1000;
}
