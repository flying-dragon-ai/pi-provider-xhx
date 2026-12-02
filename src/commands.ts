/**
 * Slash commands. They exist so the account state is reachable from inside pi
 * without a second terminal: `/xhx` for status, `/xhx-balance` for points,
 * `/xhx-checkin` for the daily grant, `/xhx-models` for the live catalog.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { claimDailyGrant, fetchBalance, fetchDailyGrantState } from "./api.ts";
import { bindDevice, boundDeviceId } from "./device.ts";
import { PROVIDER_ID, PROVIDER_NAME, llmBase, llmBaseV1, resolveOrigin } from "./constants.ts";
import { jwtUserId, tokenTail } from "./jwt.ts";

async function accessToken(ctx: ExtensionCommandContext): Promise<string | undefined> {
	const token = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER_ID);
	return token && token.trim() !== "" ? token.trim() : undefined;
}

function requireToken(ctx: ExtensionCommandContext, token: string | undefined): token is string {
	if (token) return true;
	ctx.ui.notify(`未登录 ${PROVIDER_NAME}：先运行 /login ${PROVIDER_ID}`, "warning");
	return false;
}

function formatBalance(balance: Awaited<ReturnType<typeof fetchBalance>>): string {
	const parts: string[] = [];
	if (balance.available !== undefined) parts.push(`可用 ${balance.available}`);
	if (balance.daily !== undefined) parts.push(`每日 ${balance.daily}`);
	if (balance.monthly !== undefined) parts.push(`每月 ${balance.monthly}`);
	if (balance.reward !== undefined) parts.push(`奖励 ${balance.reward}`);
	if (balance.topup !== undefined) parts.push(`充值 ${balance.topup}`);
	return parts.length > 0 ? parts.join(" · ") : "上游未返回积分字段";
}

export function registerCommands(pi: ExtensionAPI): void {
	pi.registerCommand("xhx", {
		description: `小浣熊账号状态（${PROVIDER_NAME}）`,
		handler: async (_args, ctx) => {
			const status = ctx.modelRegistry.getProviderAuthStatus(PROVIDER_ID);
			const token = await accessToken(ctx);
			const models = ctx.modelRegistry.getAll().filter((model) => model.provider === PROVIDER_ID);
			const lines = [
				`provider: ${PROVIDER_ID}`,
				`origin:   ${resolveOrigin()}`,
				`chat:     ${llmBaseV1()}`,
				`catalog:  ${llmBase()}`,
				`auth:     ${status.configured ? (status.source ?? "configured") : "未登录"}`,
				`token:    ${token ? `…${tokenTail(token)}` : "—"}`,
				`models:   ${models.length}`,
				`device:   ${token ? (boundDeviceId(jwtUserId(token)) ?? "未绑定（运行 /xhx-bind）") : "—"}`,
			];
			if (token) {
				try {
					lines.push(`points:   ${formatBalance(await fetchBalance(token))}`);
				} catch (error) {
					lines.push(`points:   查询失败（${error instanceof Error ? error.message : String(error)}）`);
				}
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand("xhx-balance", {
		description: "查询小浣熊积分余额",
		handler: async (_args, ctx) => {
			const token = await accessToken(ctx);
			if (!requireToken(ctx, token)) return;
			try {
				ctx.ui.notify(formatBalance(await fetchBalance(token)), "info");
			} catch (error) {
				ctx.ui.notify(`查询积分失败：${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerCommand("xhx-checkin", {
		description: "领取小浣熊每日积分",
		handler: async (_args, ctx) => {
			const token = await accessToken(ctx);
			if (!requireToken(ctx, token)) return;
			try {
				// The grant call is an idempotent no-op; the ledger decides what to report.
				await claimDailyGrant(token);
				const state = await fetchDailyGrantState(token);
				if (state.today) {
					ctx.ui.notify("今日积分已到账", "info");
				} else if (state.ever) {
					ctx.ui.notify("今日积分尚未发放（上游按天发放，时点不固定，稍后再试）", "warning");
				} else {
					ctx.ui.notify(
						"该账号没有每日积分资格：上游未开通，或可信设备未绑定（先运行 /xhx-bind）",
						"warning",
					);
				}
			} catch (error) {
				ctx.ui.notify(`签到失败：${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerCommand("xhx-bind", {
		description: "绑定可信设备（官方客户端身份，解锁每日积分资格）",
		handler: async (_args, ctx) => {
			const token = await accessToken(ctx);
			if (!requireToken(ctx, token)) return;
			const userId = jwtUserId(token) || "unknown";
			try {
				const result = await bindDevice(token, userId);
				const detail = result.deviceId !== "" ? result.deviceId : (boundDeviceId(userId) ?? "已存在");
				ctx.ui.notify(
					result.alreadyBound ? `设备此前已绑定：${detail}` : `设备绑定成功：${detail}`,
					"info",
				);
			} catch (error) {
				ctx.ui.notify(`绑定失败：${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerCommand("xhx-models", {
		description: "列出小浣熊可用模型",
		handler: async (_args, ctx) => {
			const models = ctx.modelRegistry.getAll().filter((model) => model.provider === PROVIDER_ID);
			if (models.length === 0) {
				ctx.ui.notify(`没有已注册的 ${PROVIDER_ID} 模型`, "warning");
				return;
			}
			const lines = models.map((model) => `${model.id}  —  ${model.name}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
