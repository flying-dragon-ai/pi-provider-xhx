import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claimDailyGrant, fetchBalance, fetchDailyGrantState, fetchEntitlement } from "../src/api.ts";
import { bindDevice, heartbeatDevice } from "../src/device.ts";
import xhxExtension from "../src/index.ts";
import { FALLBACK_MODELS } from "../src/models.ts";
import { startMockUpstream, type MockUpstream } from "./mock-upstream.ts";

let mock: MockUpstream;

beforeEach(async () => {
	mock = await startMockUpstream();
	process.env.XHX_ORIGIN = mock.origin;
});

afterEach(async () => {
	vi.restoreAllMocks();
	delete process.env.XHX_ORIGIN;
	await mock.close();
});

describe("account endpoints", () => {
	it("parses the balance envelope, including numeric strings", async () => {
		const balance = await fetchBalance(mock.validAccessToken());
		expect(balance).toEqual({ available: 1234, daily: 300, monthly: 9000, reward: 0 });
	});

	it("triggers the daily grant with the desktop client headers", async () => {
		const grant = await claimDailyGrant(mock.validAccessToken());
		expect(grant.popups).toHaveLength(1);
		const request = mock.requests.find((r) => r.path.endsWith("/setting_info"));
		expect(request?.headers["x-client-platform"]).toBe("desktop-windows");
	});

	it("rejects an unauthorized balance request", async () => {
		await expect(fetchBalance("stale")).rejects.toThrow(/HTTP 401/);
	});

	it("returns the raw entitlement node", async () => {
		await expect(fetchEntitlement(mock.validAccessToken())).resolves.toEqual({ plan: "free", seats: 1 });
	});
	it("rejects malformed JSON in a successful account response", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not json", { status: 200 }));
		await expect(fetchBalance("token")).rejects.toThrow(/JSON/);
	});

	it("does not coerce blank balance fields to zero", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(
			JSON.stringify({ code: 0, data: { available_points: "", daily_points: "   " } }),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		));
		await expect(fetchBalance("token")).resolves.toEqual({});
	});
describe("device binding", () => {
	it("binds a trusted device and reuses one client_device_id", async () => {
		const first = await bindDevice(mock.validAccessToken(), "7591340");
		expect(first.alreadyBound).toBe(false);
		expect(first.deviceId).toMatch(/^dev-/);

		const request = mock.requests.find((r) => r.path.endsWith("/devices_current_bind"));
		expect(request?.headers["x-client-device-id"]).toBeTruthy();
		expect(request?.headers["x-client-platform"]).toBe("desktop-windows");
		// `DesktopTrustedDeviceApi.request` sends no user agent and no `Accept`.
		expect(request?.headers["user-agent"]).not.toMatch(/Mozilla/);
		// undici's own default, which is what the official client's `fetch` sends too.
		expect(request?.headers["accept"]).toBe("*/*");
		expect(request?.headers["x-client-name"]).toBeUndefined();
		expect(request?.headers["x-client-version"]).toBe("1.3.3");
		expect(request?.headers["x-request-id"]).toBeTruthy();
		const body = JSON.parse(request?.body ?? "{}") as Record<string, string>;
		expect(body.client_platform).toBe("desktop-windows");
		expect(body.application).toBe("desktop");
		expect(body.os).toBe("windows");

		const second = await bindDevice(mock.validAccessToken(), "7591340");
		const calls = mock.requests.filter((r) => r.path.endsWith("/devices_current_bind"));
		expect(calls).toHaveLength(2);
		const firstId = JSON.parse(calls[0]?.body ?? "{}").client_device_id;
		const secondId = JSON.parse(calls[1]?.body ?? "{}").client_device_id;
		expect(secondId).toBe(firstId);
		expect(second.deviceId).toBe(first.deviceId);
	});

	it("treats the already-bound code as success", async () => {
		await mock.close();
		mock = await startMockUpstream({ bindAlreadyBound: true });
		process.env.XHX_ORIGIN = mock.origin;
		const result = await bindDevice(mock.validAccessToken(), "7591340");
		expect(result.alreadyBound).toBe(true);
	});
});
	it("heartbeats the bound device with its client device id", async () => {
		await bindDevice(mock.validAccessToken(), "7591340");
		const ok = await heartbeatDevice(mock.validAccessToken(), "7591340");
		expect(ok).toBe(true);
		const request = mock.requests.find((r) => r.path.endsWith("/devices_current_heartbeat"));
		expect(request?.headers["x-client-device-id"]).toBeTruthy();
		expect(request?.headers["x-client-platform"]).toBe("desktop-windows");
		expect(request?.headers["user-agent"]).not.toMatch(/Mozilla/);
		expect(request?.headers["accept"]).toBe("*/*");
		expect(request?.headers["x-client-version"]).toBe("1.3.3");
		// The official heartbeat carries no body at all.
		expect(request?.body).toBe("");
	});

	it("skips the heartbeat when the account was never bound", async () => {
		expect(await heartbeatDevice(mock.validAccessToken(), "never-bound-user")).toBe(false);
	});
describe("daily grant ledger", () => {
	it("reports today's grant from the ledger", async () => {
		const state = await fetchDailyGrantState(mock.validAccessToken());
		expect(state).toEqual({ today: true, ever: true });
		const request = mock.requests.find((r) => r.path.endsWith("/bills"));
		expect(request?.path).toBe("/api/web/points/v1/bills");
	});

	it("distinguishes an account that never received a daily grant", async () => {
		await mock.close();
		mock = await startMockUpstream({
			bills: [{ biz_type: "reward_grant", grant_at: "2026-01-01T00:00:00+08:00", points: 100 }],
		});
		process.env.XHX_ORIGIN = mock.origin;
		expect(await fetchDailyGrantState(mock.validAccessToken())).toEqual({ today: false, ever: false });
	});

	it("reports a past grant as not yet granted today", async () => {
		await mock.close();
		mock = await startMockUpstream({
			bills: [{ biz_type: "daily_grant", grant_at: "2026-01-01T00:21:00+08:00", points: 300 }],
		});
		process.env.XHX_ORIGIN = mock.origin;
		expect(await fetchDailyGrantState(mock.validAccessToken())).toEqual({ today: false, ever: true });
	});
});
});

describe("extension factory", () => {
	function load() {
		const providers = new Map<string, Record<string, unknown>>();
		const commands: string[] = [];
		const events: string[] = [];
		const pi = {
			registerProvider: (name: string, config: Record<string, unknown>) => {
				providers.set(name, config);
			},
			registerCommand: (name: string) => {
				commands.push(name);
			},
			on: (event: string) => {
				events.push(event);
				return () => {};
			},
		} as unknown as ExtensionAPI;
		xhxExtension(pi);
		return { providers, commands, events };
	}

	it("registers the xhx provider with oauth, catalog refresh and streaming", () => {
		const { providers } = load();
		const config = providers.get("xhx");
		expect(config).toBeDefined();
		expect(config?.api).toBe("openai-completions");
		expect(config?.baseUrl).toBe(`${mock.origin}/api/web/llm/v2`);
		expect(config?.apiKey).toBe("$XHX_ACCESS_TOKEN");
		expect(config?.models).toEqual(FALLBACK_MODELS);
		const oauth = config?.oauth as Record<string, unknown>;
		expect(typeof oauth.login).toBe("function");
		expect(typeof oauth.refreshToken).toBe("function");
		expect(typeof oauth.getApiKey).toBe("function");
		expect(typeof config?.refreshModels).toBe("function");
		expect(typeof config?.streamSimple).toBe("function");
	});

	it("registers the account commands", () => {
		const { commands } = load();
		expect(commands).toEqual(["xhx", "xhx-balance", "xhx-checkin", "xhx-bind", "xhx-models"]);
	});

	it("asks for a network catalog refresh on session start and clears the heartbeat on shutdown", () => {
		const { events } = load();
		expect(events).toEqual(["session_start", "session_shutdown"]);
	});

	it("returns the fallback catalog when no credential is available", async () => {
		const { providers } = load();
		const refresh = providers.get("xhx")?.refreshModels as (context: unknown) => Promise<unknown>;
		const models = await refresh({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		});
		expect(models).toEqual(FALLBACK_MODELS);
	});

	it("replaces the fallback with the live catalog", async () => {
		const { providers } = load();
		const refresh = providers.get("xhx")?.refreshModels as (context: unknown) => Promise<unknown>;
		const models = (await refresh({
			credential: { type: "oauth", access: `  ${mock.validAccessToken()}  `, refresh: "rt", expires: 0 },
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		})) as { id: string }[];
		expect(models.map((model) => model.id)).toEqual(["sn-glm-5-3-flash", "sn-kimi-k3"]);
	});

	it("keeps the fallback when the catalog fetch fails", async () => {
		const { providers } = load();
		const refresh = providers.get("xhx")?.refreshModels as (context: unknown) => Promise<unknown>;
		const models = await refresh({
			credential: { type: "oauth", access: "stale-token", refresh: "rt", expires: 0 },
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		});
		expect(models).toEqual(FALLBACK_MODELS);
	});
});
