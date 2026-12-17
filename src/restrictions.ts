import { createHash } from "node:crypto";
import { jwtUserId } from "./jwt.ts";

/** All authenticated requests in this process share the same local hold. */
const RESTRICTION_TTL_MS = 3.5 * 60 * 60 * 1000;
const restrictions = new Map<string, number>();

function restrictionKey(apiKey: string): string {
	const account = jwtUserId(apiKey);
	if (account !== "") return `account:${account}`;
	return `token:${createHash("sha256").update(apiKey).digest("hex").slice(0, 16)}`;
}

function armRestriction(apiKey: string, env?: Record<string, string>): void {
	const raw = (env?.XHX_RESTRICTION_COOLDOWN_MS ?? process.env.XHX_RESTRICTION_COOLDOWN_MS)?.trim();
	const parsed = raw ? Number(raw) : NaN;
	const ttl = Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : RESTRICTION_TTL_MS;
	if (ttl === 0) return;
	const key = restrictionKey(apiKey);
	// Concurrent responses may extend, but never shorten, an existing hold.
	restrictions.set(key, Math.max(restrictions.get(key) ?? 0, Date.now() + ttl));
}

/** Test seam: forget every remembered account restriction. */
export function resetRestrictions(): void {
	restrictions.clear();
}

export class AccountParkedError extends Error {
	constructor(until: number, remainingMs: number) {
		const deadline = new Date(until).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
		super(
			`账号处于本地冷却，本次请求没有发往网关。剩余 ${Math.ceil(remainingMs / 60_000)} 分钟` +
				`（约北京时间 ${deadline} 本地冷却结束）。\n\n` +
				"上一次请求被网关以 200109 拒绝。以上时间仅为本地冷却截止时间，不代表上游已解除限制。" +
				"请暂停通过本插件发起请求。如官方客户端也受限，请通过「问题反馈」联系支持。",
		);
		this.name = "AccountParkedError";
	}
}

export function assertAccountNotParked(apiKey: string): void {
	if (restrictions.size === 0) return;
	const key = restrictionKey(apiKey);
	const until = restrictions.get(key);
	if (until === undefined) return;
	const remainingMs = until - Date.now();
	if (remainingMs > 0) throw new AccountParkedError(until, remainingMs);
	restrictions.delete(key);
}

export class RiskBlockError extends Error {
	constructor(readonly code: 200108 | 200109, message: string) {
		super(message);
		this.name = "RiskBlockError";
	}
}

function riskBlockCode(code: unknown): RiskBlockError["code"] | undefined {
	if (code === 200108 || code === "200108") return 200108;
	if (code === 200109 || code === "200109") return 200109;
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Record the refusal before any cleanup, cancellation, fallback or retry can run. */
export function throwIfRiskBlock(
	apiKey: string,
	value: unknown,
	httpStatus?: number,
	env?: Record<string, string>,
): void {
	if (!isRecord(value)) return;
	const error = isRecord(value.error) ? value.error : undefined;
	const status = isRecord(value.status) ? value.status : undefined;
	const code = riskBlockCode(value.code) ?? riskBlockCode(error?.code) ?? riskBlockCode(status?.code);
	if (code === undefined) return;
	if (code === 200109) armRestriction(apiKey, env);
	const detail = value.message ?? value.msg ?? error?.message ?? status?.message ?? "";
	const prefix = httpStatus === undefined ? "上游错误" : `HTTP ${httpStatus}`;
	throw new RiskBlockError(code, `${prefix}：code=${code} ${typeof detail === "string" ? detail : ""}`.trim());
}

export function parseErrorEnvelope(raw: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(raw);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}
