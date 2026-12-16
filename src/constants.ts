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
 * Client identity the official desktop app reports on every request.
 *
 * `resolveDesktopClientPlatform('win32')` in the 1.3.2 bundle returns
 * `desktop-windows` — the `-x64` suffix was a 1.1.9-era value.
 */
export const CLIENT_NAME = "raccoon-work";
export const CLIENT_PLATFORM = "desktop-windows";
export const CLIENT_VERSION = "1.3.2";
export const CLIENT_CHANNEL = "official";

/** Trusted-device endpoints (auth domain). The server assigns the device id. */
export const DEVICE_BIND_PATH = "/devices_current_bind";
export const DEVICE_HEARTBEAT_PATH = "/devices_current_heartbeat";

/** Refresh this long before the JWT `exp` so a request never races expiry. */
export const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/**
 * The control plane is the Electron shell, and an Electron shell reports itself:
 * `<platform> AppleWebKit/537.36 (KHTML, like Gecko) <app>/<version> Chrome/<chrome>
 * Electron/<electron> Safari/537.36`. A bare Chrome agent is a shape the official
 * client cannot produce — no Electron app omits its own name and runtime.
 *
 * The macOS capture of desktop 1.3.2 is `Mozilla/5.0 (Macintosh; Intel Mac OS X
 * 10_15_7) … raccoon-work/1.3.2 Chrome/146.7680.72 Electron/41.0.1 Safari/537.36`;
 * only the platform token is swapped here, because this extension reports
 * `desktop-windows`.
 */
export const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) raccoon-work/1.3.2 Chrome/146.7680.72 Electron/41.0.1 Safari/537.36";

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
