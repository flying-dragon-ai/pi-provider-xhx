/**
 * pi-provider-xhx — 小浣熊 (SenseTime Raccoon) provider for pi.
 *
 * Chat Completions surface directly. No local proxy process is involved: the
 * extension holds the OAuth credentials, refreshes them through pi's auth
 * layer, and converts each non-streaming gateway response into pi's event stream.
 */

import type { ExtensionAPI, ExtensionContext, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { getApiKey, loginXhx, refreshXhx } from "./auth.ts";
import { heartbeatDevice } from "./device.ts";
import { fetchCatalog, toModelConfigs } from "./catalog.ts";
import { registerCommands } from "./commands.ts";
import { PROVIDER_ID, PROVIDER_NAME, llmBase } from "./constants.ts";
import { jwtUserId } from "./jwt.ts";
import { FALLBACK_MODELS } from "./models.ts";
import { streamXhx } from "./stream.ts";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describeError } from "./errors.ts";

/**
 * The access token pi itself stores for this provider.
 *
 * A refresh is supposed to arrive with a credential attached, but a provider
 * that registers both an env-var `apiKey` and an OAuth flow can reach the
 * network phase without one — the SDK then skips the network phase entirely and
 * the model list silently stays on the offline fallback. Reading the same store
 * pi writes keeps the refresh working either way.
 */
function storedAccessToken(): string | undefined {
	try {
		const store = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8")) as Record<
			string,
			{ access?: unknown } | undefined
		>;
		const access = store[PROVIDER_ID]?.access;
		return typeof access === "string" && access.trim() !== "" ? access.trim() : undefined;
	} catch {
		return undefined;
	}
}

function tokenFromCredential(context: RefreshModelsContext): string | undefined {
	const credential = context.credential;
	if (credential?.type === "oauth" && typeof credential.access === "string") {
		const token = credential.access.trim();
		if (token !== "") return token;
	}
	if (credential?.type === "api_key" && typeof credential.key === "string") {
		const token = credential.key.trim();
		if (token !== "") return token;
	}
	const env = process.env.XHX_ACCESS_TOKEN?.trim();
	if (env && env !== "") return env;
	return storedAccessToken();
}

/**
 * Replace the model list with the live catalog.
 *
 * Returning the fallback instead of throwing keeps the model list usable when
 * the gateway is unreachable or the token has lapsed: pi keeps whatever this
 * returns, so an empty array would silently remove every model.
 */
async function refreshModels(context: RefreshModelsContext): Promise<ProviderModelConfig[]> {
	// The offline phase of a refresh passes allowNetwork: false on purpose.
	if (!context.allowNetwork) return FALLBACK_MODELS;
	const token = tokenFromCredential(context);
	if (!token) {
		console.error("[xhx] model catalog refresh skipped: no access token");
		return FALLBACK_MODELS;
	}
	try {
		const entries = await fetchCatalog(token, context.signal);
		if (entries.length === 0) {
			console.error("[xhx] model catalog refresh returned no visible models");
			return FALLBACK_MODELS;
		}
		return toModelConfigs(entries, context.baseUrl ?? llmBase());
	} catch (error) {
		// The fallback keeps the list usable, but a silent one hides the reason a
		// refresh never lands — which is exactly how a stale list survives for days.
		console.error(`[xhx] model catalog refresh failed: ${describeError(error)}`);
		return FALLBACK_MODELS;
	}
}

/**
 * How often the bound device reports in. The desktop client heartbeats on a
 * timer; a device that binds once and then goes silent is a shape the gateway
 * can read as offline, and the trusted-device flag is what the daily grant
 * hangs on.
 */
const HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;
const HEARTBEAT_JITTER_MS = 90 * 1000;

let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;

async function heartbeat(ctx: ExtensionContext): Promise<void> {
	const token = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER_ID);
	const userId = token ? jwtUserId(token) : "";
	if (token && userId) await heartbeatDevice(token, userId);
}

/**
 * Re-arm after each beat rather than using `setInterval`, so the period carries
 * fresh jitter instead of settling into a machine-perfect cadence. The timer is
 * unref'd: a heartbeat must never be the reason the process stays alive.
 */
function scheduleHeartbeat(ctx: ExtensionContext): void {
	if (heartbeatTimer !== undefined) return;
	heartbeatTimer = setTimeout(() => {
		heartbeatTimer = undefined;
		void heartbeat(ctx).catch(() => {});
		scheduleHeartbeat(ctx);
	}, HEARTBEAT_INTERVAL_MS + Math.floor(Math.random() * HEARTBEAT_JITTER_MS));
	heartbeatTimer.unref();
}

export default function xhxExtension(pi: ExtensionAPI): void {
	pi.registerProvider(PROVIDER_ID, {
		name: PROVIDER_NAME,
		baseUrl: llmBase(),
		api: "openai-completions",
		apiKey: "$XHX_ACCESS_TOKEN",
		models: FALLBACK_MODELS,
		oauth: {
			name: PROVIDER_NAME,
			login: loginXhx,
			refreshToken: refreshXhx,
			getApiKey,
		},
		refreshModels,
		streamSimple: streamXhx,
	});

	// pi only refreshes provider catalogs over the network after a login or an
	// explicit `pi update --models`, so a fresh session would otherwise keep the
	// fallback list. Ask for one network refresh per session; a failure leaves
	// the fallback in place.
	pi.on("session_start", (_event, ctx) => {
		void ctx.modelRegistry
			.refresh({ allowNetwork: true, providers: [PROVIDER_ID], signal: AbortSignal.timeout(8_000) })
			.catch(() => {});

		// Keep the bound device marked online, the way the official client does:
		// once at session start, then on a jittered interval. A device that binds
		// once and never reports again is a shape the desktop client cannot
		// produce, and the gateway can read it as offline.
		void heartbeat(ctx);
		scheduleHeartbeat(ctx);
	});

	pi.on("session_shutdown", () => {
		if (heartbeatTimer !== undefined) {
			clearTimeout(heartbeatTimer);
			heartbeatTimer = undefined;
		}
	});

	registerCommands(pi);
}
