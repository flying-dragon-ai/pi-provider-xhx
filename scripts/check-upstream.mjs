#!/usr/bin/env node
/**
 * Diff the live model catalog against the offline fallback in `src/models.ts`.
 *
 * The fallback is what pi registers before the first successful fetch, so it
 * goes stale silently every time the gateway adds, drops, or re-limits a model.
 * This script is the check that turns that into a visible diff:
 *
 *   node scripts/check-upstream.mjs          # human-readable report
 *   node scripts/check-upstream.mjs --json   # machine-readable
 *
 * Exit code 0 = in sync, 1 = drift, 2 = could not fetch.
 *
 * Token: `XHX_ACCESS_TOKEN`, else the `xhx` entry in `~/.pi/agent/auth.json`.
 * Proxy: set `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1` (Node's fetch ignores the
 * former on its own).
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const ORIGIN = (process.env.XHX_ORIGIN ?? "https://xiaohuanxiong.com").replace(/\/+$/, "");
const CATALOG_URL = `${ORIGIN}/api/web/llm/v2/model_catalog`;
const JSON_OUT = process.argv.includes("--json");

function accessToken() {
	const explicit = process.env.XHX_ACCESS_TOKEN?.trim();
	if (explicit) return explicit;
	try {
		const store = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8"));
		const token = store?.xhx?.access;
		if (typeof token === "string" && token.trim() !== "") return token.trim();
	} catch {
		// fall through to the error below
	}
	return "";
}

/** Bundle the two source modules so the script reads the real code, not a copy. */
async function loadSources() {
	const dir = mkdtempSync(join(tmpdir(), "xhx-upstream-"));
	await build({
		entryPoints: ["src/models.ts", "src/catalog.ts"],
		bundle: true,
		platform: "node",
		format: "esm",
		outdir: dir,
		external: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"],
		logLevel: "silent",
	});
	const models = await import(pathToFileURL(join(dir, "models.js")).href);
	const catalog = await import(pathToFileURL(join(dir, "catalog.js")).href);
	return { models, catalog, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function describe(entry) {
	const thinking = entry.thinking
		? `${entry.thinking.levels.join("/")}${entry.thinking.canDisable ? " +off" : ""}`
		: "none";
	return `ctx=${entry.contextWindow ?? "?"} max=${entry.maxTokens ?? "?"} thinking=${thinking}`;
}

async function main() {
	const token = accessToken();
	if (token === "") {
		console.error("no token: set XHX_ACCESS_TOKEN or sign in with `pi` first");
		process.exit(2);
	}

	let response;
	try {
		response = await fetch(CATALOG_URL, {
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				"User-Agent":
					"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
				"x-client-name": "@raccoon/office-desktop",
				"x-client-platform": "desktop-windows-x64",
				"x-client-version": "v1.3.2",
				"x-client-channel": "official",
			},
		});
	} catch (error) {
		console.error(`catalog fetch failed: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(2);
	}
	if (!response.ok) {
		console.error(`catalog fetch failed: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
		process.exit(2);
	}

	const { models, catalog, cleanup } = await loadSources();
	try {
		const live = catalog.parseCatalog(await response.json()).filter((entry) => entry.visible);
		const fallback = models.FALLBACK_CATALOG;

		const liveById = new Map(live.map((entry) => [entry.id, entry]));
		const fallbackById = new Map(fallback.map((entry) => [entry.id, entry]));
		const added = live.filter((entry) => !fallbackById.has(entry.id));
		const removed = fallback.filter((entry) => !liveById.has(entry.id));
		const changed = [];
		for (const entry of live) {
			const known = fallbackById.get(entry.id);
			if (!known) continue;
			const before = describe(known);
			const after = describe(entry);
			if (before !== after) changed.push({ id: entry.id, before, after });
		}

		const drift = added.length + removed.length + changed.length;
		if (JSON_OUT) {
			console.log(JSON.stringify({ origin: ORIGIN, drift, added, removed, changed }, null, 2));
		} else {
			console.log(`${ORIGIN} — ${live.length} visible models, fallback has ${fallback.length}`);
			for (const entry of added) console.log(`  + ${entry.id.padEnd(30)} ${describe(entry)}`);
			for (const entry of removed) console.log(`  - ${entry.id.padEnd(30)} ${describe(entry)}`);
			for (const entry of changed) console.log(`  ~ ${entry.id.padEnd(30)} ${entry.before}  ->  ${entry.after}`);
			console.log(drift === 0 ? "in sync" : `${drift} difference(s): update src/models.ts`);
		}
		process.exit(drift === 0 ? 0 : 1);
	} finally {
		cleanup();
	}
}

await main();
