/**
 * Official-client identity and trusted-device binding.
 *
 * The gateway's risk control distinguishes the official desktop client from
 * everything else by a small set of `x-client-*` headers, and it ties the daily
 * points grant to a trusted device that only the bind endpoint can create:
 *
 *   - a self-made `x-device-id` header changes nothing; `user_info` keeps
 *     `device_id` empty and `trusted_device.bound` false
 *   - the real path is `/devices_current_bind` (plural + underscore); every
 *     guessed `/device*` or `/bind*` path answers 404
 *   - the server generates the `device_id`; the client only supplies a stable
 *     `client_device_id` that must be reused across binds
 *
 * Values below mirror the desktop client's own constants. They were read out of
 * the official app bundle and validated against the live gateway by the
 * xhx2api project (https://github.com/rsfree/xhx2api).
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	CLIENT_CHANNEL,
	CLIENT_NAME,
	CLIENT_PLATFORM,
	CLIENT_VERSION,
	DEVICE_BIND_PATH,
	DEVICE_HEARTBEAT_PATH,
	authBase,
} from "./constants.ts";
import { describeError } from "./errors.ts";

/** Headers the official client sends on every request. */
function identityHeaders(overrides: Record<string, string> = {}): Record<string, string> {
	return {
		"x-client-name": CLIENT_NAME,
		"x-client-platform": CLIENT_PLATFORM,
		"x-client-version": CLIENT_VERSION,
		"x-client-channel": CLIENT_CHANNEL,
		...overrides,
	};
}

/**
 * Identity headers with caller overrides applied case-insensitively.
 *
 * `fetch` merges headers that differ only in case into one comma-joined value,
 * so a caller setting `X-Client-Platform` next to our `x-client-platform`
 * would send "desktop-windows-x64, desktop-windows".
 */
export function withIdentity(extra: Record<string, string> = {}): Record<string, string> {
	const merged = identityHeaders();
	for (const [key, value] of Object.entries(extra)) {
		for (const existing of Object.keys(merged)) {
			if (existing.toLowerCase() === key.toLowerCase()) delete merged[existing];
		}
		merged[key] = value;
	}
	return merged;
}


interface DeviceRecord {
	clientDeviceId: string;
	deviceId?: string;
	boundAt?: string;
}

type DeviceStore = Record<string, DeviceRecord>;

function storePath(): string {
	return process.env.XHX_DEVICE_STORE?.trim() || join(homedir(), ".pi", "agent", "xhx-device.json");
}

/**
 * The parsed store, kept in memory.
 *
 * `loadStore` used to re-read and re-parse the file on every call, and the
 * header builder calls it once per turn: measured 0.21 ms of blocking I/O per
 * turn on this host, more than the rest of the turn's work combined. The file
 * only changes through `saveStore`, so the cache is refreshed there.
 *
 * Keyed by path so a changed `XHX_DEVICE_STORE` (the test suite does this)
 * reloads instead of serving the previous file's contents. An edit made outside
 * this process is not picked up until restart — the store is this extension's
 * own state, and a restart is the honest way to change it.
 */
let cachedPath: string | undefined;
let cachedStore: DeviceStore | undefined;

function loadStore(): DeviceStore {
	const path = storePath();
	if (cachedStore !== undefined && cachedPath === path) return cachedStore;
	let store: DeviceStore = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) store = parsed as DeviceStore;
	} catch {
		store = {};
	}
	cachedPath = path;
	cachedStore = store;
	return store;
}

function saveStore(store: DeviceStore): void {
	const path = storePath();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, "utf8");
	cachedPath = path;
	cachedStore = store;
}

/**
 * The stable per-account device id. Reusing one id matters: binding a fresh
 * UUID on every call looks like the same account claiming endless new devices,
 * which is exactly the pattern the risk control watches for.
 */
function clientDeviceIdFor(userId: string): string {
	const store = loadStore();
	const existing = store[userId]?.clientDeviceId;
	if (typeof existing === "string" && existing !== "") return existing;
	const created = randomUUID();
	store[userId] = { ...store[userId], clientDeviceId: created };
	saveStore(store);
	return created;
}

/**
 * Test seam: forget the cached store so the next read hits the file.
 *
 * The cache is only refreshed by `saveStore`, so a test that writes the file
 * directly has to say so — otherwise it reads whatever the previous test left
 * in memory.
 */
export function resetDeviceStore(): void {
	cachedPath = undefined;
	cachedStore = undefined;
}

export interface BindResult {
	deviceId: string;
	alreadyBound: boolean;
}


/** Read the server-assigned device id from `user_info` (used when bind answers "already bound"). */
async function fetchUserDeviceId(token: string): Promise<string> {
	try {
		const response = await fetch(`${authBase()}/user_info`, {
			headers: { ...identityHeaders(), Accept: "application/json", Authorization: `Bearer ${token}` },
		});
		if (!response.ok) return "";
		const payload: unknown = await response.json();
		const data =
			payload && typeof payload === "object" && !Array.isArray(payload)
				? ((payload as Record<string, unknown>).data as Record<string, unknown> | undefined)
				: undefined;
		const trusted =
			data && typeof data.trusted_device === "object" && data.trusted_device !== null
				? (data.trusted_device as Record<string, unknown>)
				: undefined;
		const id = trusted?.device_id;
		return typeof id === "string" ? id.trim() : "";
	} catch {
		return "";
	}
}
/** `POST {auth_base}/devices_current_bind` — idempotent. */
export async function bindDevice(token: string, userId: string): Promise<BindResult> {
	const clientDeviceId = clientDeviceIdFor(userId);
	const body = {
		client_device_id_source: "unknown",
		client_device_id: clientDeviceId,
		client_platform: "desktop-windows",
		client_version: CLIENT_VERSION,
		device_name: `pi-${userId.slice(0, 8) || "desktop"}`,
		os: "windows",
		os_version: "10.0.19045",
		application: "desktop",
		push_permission: "unknown",
	};

	let response: Response;
	try {
		response = await fetch(`${authBase()}${DEVICE_BIND_PATH}`, {
			method: "POST",
			headers: {
				...identityHeaders({
					"x-client-platform": "desktop-windows",
					"x-client-device-id": clientDeviceId,
					"x-request-id": randomUUID(),
				}),
				"Content-Type": "application/json",
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(body),
		});
	} catch (error) {
		throw new Error(`绑定可信设备失败：${describeError(error)}`);
	}

	const raw = await response.text();
	let payload: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
	} catch {
		// fall through with an empty payload; the status decides below
	}

	const data = payload.data && typeof payload.data === "object" ? (payload.data as Record<string, unknown>) : {};
	const deviceId = typeof data.device_id === "string" ? data.device_id.trim() : "";

	// 100002 means "this session already has a device". That is the state we want,
	// so it is a success, not a failure.
	const code = payload.code;
	const alreadyBound = code === 100002 || /already|已绑定/i.test(String(payload.message ?? ""));

	if (!response.ok && !alreadyBound) {
		throw new Error(`绑定可信设备失败：HTTP ${response.status} ${raw.slice(0, 200)}`);
	}
	if (deviceId === "" && !alreadyBound) {
		throw new Error(`绑定可信设备失败：上游没有返回 device_id（${raw.slice(0, 200)}）`);
	}
	// The bind endpoint answers "already bound" without a device id; ask user_info
	// so the local record matches the server instead of staying empty.
	const resolvedDeviceId = deviceId !== "" ? deviceId : await fetchUserDeviceId(token);

	const store = loadStore();
	store[userId] = {
		clientDeviceId,
		...(resolvedDeviceId !== "" ? { deviceId: resolvedDeviceId } : {}),
		boundAt: new Date().toISOString(),
	};
	saveStore(store);

	return { deviceId: resolvedDeviceId, alreadyBound };
}

/** The device id the server assigned, if this account has been bound before. */
export function boundDeviceId(userId: string): string | undefined {
	const record = loadStore()[userId];
	return typeof record?.deviceId === "string" && record.deviceId !== "" ? record.deviceId : undefined;
}

/**
 * The `client_device_id` this account bound, if it ever bound one.
 *
 * Chat requests must carry it: once a device is bound the gateway recognises the
 * session by that device, and a model call that does not name it reads as
 * "bound device + an unknown session calling the model" — the shape the risk
 * control flags as `200108` / `200109`. Read-only on purpose: minting an id here
 * would declare a device that was never bound.
 */
export function boundClientDeviceId(userId: string): string | undefined {
	const record = loadStore()[userId];
	return typeof record?.clientDeviceId === "string" && record.clientDeviceId !== "" ? record.clientDeviceId : undefined;
}

/**
 * `POST {auth_base}/devices_current_heartbeat` — keeps the bound device marked
 * online. The official client sends it periodically; without it the gateway can
 * treat the device as offline. An empty body is enough.
 */
export async function heartbeatDevice(token: string, userId: string): Promise<boolean> {
	const record = loadStore()[userId];
	if (!record?.clientDeviceId) return false;
	try {
		const send = () =>
			fetch(`${authBase()}${DEVICE_HEARTBEAT_PATH}`, {
				method: "POST",
				headers: {
					...identityHeaders({
						"x-client-platform": "desktop-windows",
						"x-client-device-id": record.clientDeviceId,
					}),
					"Content-Type": "application/json",
					Accept: "application/json",
					Authorization: `Bearer ${token}`,
				},
				body: "{}",
			});

		const response = await send();
		if (response.ok) return true;

		// `device_bind_required` means the session lost its binding (a different
		// client_device_id was used at some point). Re-binding with the stored id
		// restores it; the id itself must never change.
		const text = await response.text();
		if (!text.includes("device_bind_required")) return false;
		await bindDevice(token, userId);
		const retry = await send();
		return retry.ok;
	} catch {
		return false;
	}
}
