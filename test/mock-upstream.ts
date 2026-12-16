/**
 * A stand-in for the 小浣熊 gateway.
 *
 * It implements the endpoints the extension touches, with the response
 * shapes the Go proxy documents: the `{code,message,data}` envelope, the
 * `categories[].models[]` catalog, and non-streaming OpenAI completions with reasoning, tool calls, and usage.
 *
 * Every request is recorded so tests can assert on the exact wire payload.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
	method: string;
	path: string;
	receivedAt: number;
	headers: Record<string, string | string[] | undefined>;
	body: string;
}

export interface MockOptions {
	/** Rotate the refresh token on `/refresh`. */
	rotateRefreshToken?: boolean;
	/** Catalog payload override. */
	catalog?: unknown;
	/** Access token lifetime in seconds. */
	tokenTtlSeconds?: number;
	/** Shape of the chat stream: normal, empty, malformed, unicode, or truncate. */
	/** Shape of the chat answer: normal, empty, malformed, noisy, unicode, truncate, blocked, or restricted. */
	chatMode?: "normal" | "empty" | "malformed" | "noisy" | "unicode" | "truncate" | "blocked" | "restricted";
	/** Enforce the official 1.3.2 desktop Python-agent chat fingerprint. */
	enforceOfficialChatIdentity?: boolean;
	/** Answer a streaming request with the upstream's broken-stream JSON error. */
	streamBroken?: boolean;
	/** Return this body instead of the normal successful completion. */
	/** Return this body instead of the normal successful completion (an array is consumed one per request). */
	chatResponse?: unknown;
	/** Delay a successful or overridden completion response. */
	chatDelayMs?: number;
	/** Ledger rows returned by the bills endpoint. */
	bills?: unknown[];
	/** Answer the device-bind endpoint with the already-bound code. */
	bindAlreadyBound?: boolean;
	/** Reject max_tokens outside this range with the platform's 400 body. */
	maxTokensRange?: { lo: number; hi: number };
	/** Answer the chat endpoints with an nginx gateway page at this status. */
	gatewayStatus?: number;
	/** Which chat route the gateway failure covers; `v2` leaves the v1 fallback working. */
	gatewayScope?: "v2" | "all";
	/** Delay between SSE frames, in ms. */
	frameDelayMs?: number;
	/** Fixed port for manual end-to-end runs; 0 picks a free one. */
	port?: number;
}

export interface MockUpstream {
	origin: string;
	requests: RecordedRequest[];
	close(): Promise<void>;
	/** Access token the mock currently considers valid. */
	validAccessToken(): string;
}

function base64url(value: string): string {
	return Buffer.from(value, "utf8").toString("base64url");
}

export function makeJwt(payload: Record<string, unknown>): string {
	const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
	const body = base64url(JSON.stringify(payload));
	return `${header}.${body}.signature`;
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
	res.end(body);
}

const DEFAULT_CATALOG = {
	code: 0,
	data: {
		categories: [
			{
				type: "chat",
				models: [
					{
						name: "sn-glm-5-3-flash",
						description: "GLM-5.3-Flash",
						display_description: "GLM-5.3 Flash",
						tags: ["fast"],
						context_window: 131072,
						max_tokens: 8192,
						params: {
							raccoon_thinking: {
								managed: true,
								supported: true,
								can_disable: false,
								default_level: "level_1",
								display_levels: [
									{ value: "level_1", label: "Minimal" },
									{ value: "level_3", label: "Medium" },
									{ value: "level_5", label: "Max" },
								],
							},
						},
					},
					{
						name: "sn-kimi-k3",
						description: "Kimi-K3",
						display_description: "Kimi K3",
						params: { context_window: 262144, max_tokens: 16384 },
					},
					{ name: "sn-glm-5-3-flash", description: "Duplicate", display_description: "Duplicate" },
					{ name: "", description: "Nameless" },
					{ name: "raccoon-internal", description: "Internal", visible: false },
				],
			},
		],
	},
};


const OFFICIAL_CHAT_REQUIREMENTS: { header: string; value?: RegExp }[] = [
	{ header: "content-type", value: /^application\/json$/ },
	{ header: "accept", value: /^application\/json$/ },
	{ header: "user-agent", value: /^AsyncOpenAI\/Python 2\.8\.0$/ },
	{ header: "x-stainless-lang", value: /^python$/ },
	{ header: "x-stainless-package-version", value: /^2\.8\.0$/ },
	{ header: "x-stainless-os", value: /^Windows$/ },
	{ header: "x-stainless-arch", value: /^x64$/ },
	{ header: "x-stainless-runtime", value: /^CPython$/ },
	{ header: "x-stainless-runtime-version", value: /^3\.12\.13$/ },
	{ header: "authorization", value: /^Bearer .+/ },
	{ header: "x-stainless-async", value: /^async:asyncio$/ },
	{ header: "x-raccoon-session-id", value: /^sess-\d+-[0-9a-f]{8}$/ },
	{ header: "x-raccoon-turn-id", value: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i },
	{ header: "x-raccoon-title", value: /^codex$/ },
	{ header: "x-raccoon-call-kind", value: /^main$/ },
	{ header: "x-client-name", value: /^@raccoon\/office-desktop$/ },
	{ header: "x-client-platform", value: /^desktop-windows-x64$/ },
	{ header: "x-client-version", value: /^v1\.3\.2$/ },
	{ header: "x-client-os-version", value: /^10\.0\.\d+$/ },
	{ header: "x-client-channel", value: /^official$/ },
	{ header: "x-stainless-retry-count", value: /^0$/ },
	{ header: "x-stainless-read-timeout", value: /^1200\.0$/ },
];

const FORBIDDEN_CHAT_HEADERS = [
	"x-request-id",
	"x-client-device-id",
	"x-client-page",
	"x-stainless-raw-response",
	"x-stainless-helper-method",
];

function firstHeader(req: IncomingMessage, header: string): string | undefined {
	const value = req.headers[header];
	const actual = Array.isArray(value) ? value[0] : value;
	return actual ?? undefined;
}

/** Answer the 429/200109 risk verdict for any chat request the official agent cannot send. */
function rejectUnofficialChat(req: IncomingMessage, res: ServerResponse): boolean {
	for (const { header, value } of OFFICIAL_CHAT_REQUIREMENTS) {
		const actual = firstHeader(req, header);
		if (actual === undefined || (value !== undefined && !value.test(actual))) {
			sendJson(res, 429, {
				error: {
					code: 200109,
					message:
						"检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除，期间不支持提前恢复",
					type: "rate_limit_error",
				},
			});
			return true;
		}
	}
	for (const header of FORBIDDEN_CHAT_HEADERS) {
		if (firstHeader(req, header) !== undefined) {
			sendJson(res, 429, {
				error: {
					code: 200109,
					message:
						"检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除，期间不支持提前恢复",
					type: "rate_limit_error",
				},
			});
			return true;
		}
	}
	if (firstHeader(req, "x-org-code") === "") {
		sendJson(res, 429, {
			error: {
				code: 200109,
				message:
					"检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除，期间不支持提前恢复",
				type: "rate_limit_error",
			},
		});
		return true;
	}
	return false;
}

export async function startMockUpstream(options: MockOptions = {}): Promise<MockUpstream> {
	const requests: RecordedRequest[] = [];
	const ttl = options.tokenTtlSeconds ?? 3600;
	let accessToken = makeJwt({ exp: Math.floor(Date.now() / 1000) + ttl, user_id: "7591340" });
	let refreshToken = "rt-initial";
	let refreshCount = 0;

	const server: Server = createServer((req, res) => {
		void (async () => {
			const body = await readBody(req);
			const path = (req.url ?? "/").split("?")[0] ?? "/";
			requests.push({ method: req.method ?? "GET", path, receivedAt: Date.now(), headers: req.headers, body });

			const authorized = (req.headers.authorization ?? "") === `Bearer ${accessToken}`;

			if (path === "/api/web/auth/v1/login_with_authorization_code") {
				const parsed = JSON.parse(body || "{}") as { authorization_code?: string };
				const code = parsed.authorization_code ?? "";
				if (code === "expired-code") {
					sendJson(res, 200, { code: 200035, message: "授权码已失效" });
					return;
				}
				if (code === "bad-code") {
					sendJson(res, 400, { code: 100002, message: "params_invalid_error" });
					return;
				}
				accessToken = makeJwt({ exp: Math.floor(Date.now() / 1000) + ttl, user_id: "7591340" });
				sendJson(res, 200, {
					code: 0,
					message: "ok",
					data: {
						access_token: accessToken,
						refresh_token: refreshToken,
						office_identity: "employee",
						office_org_name: "Acme",
						office_org_role: "member",
					},
				});
				return;
			}

			if (path === "/api/web/auth/v1/refresh") {
				const parsed = JSON.parse(body || "{}") as { refresh_token?: string };
				if (parsed.refresh_token !== refreshToken) {
					sendJson(res, 401, { code: 100002, message: "refresh token invalid" });
					return;
				}
				refreshCount += 1;
				accessToken = makeJwt({ exp: Math.floor(Date.now() / 1000) + ttl, user_id: "7591340" });
				if (options.rotateRefreshToken) refreshToken = `rt-rotated-${refreshCount}`;
				sendJson(res, 200, {
					code: 0,
					data: { access_token: accessToken, refresh_token: options.rotateRefreshToken ? refreshToken : "" },
				});
				return;
			}

			if (path === "/api/web/llm/v2/model_catalog") {
				if (!authorized) {
					sendJson(res, 401, { code: 401, message: "unauthorized" });
					return;
				}
				sendJson(res, 200, options.catalog ?? DEFAULT_CATALOG);
				return;
			}

			if (path === "/api/web/points/v1/balance") {
				if (!authorized) {
					sendJson(res, 401, { code: 401, message: "unauthorized" });
					return;
				}
				sendJson(res, 200, {
					code: 0,
					data: { available_points: 1234, daily_points: 300, monthly_points: "9000", reward_points: 0 },
				});
				return;
			}

			if (path === "/api/web/auth/v1/entitlement_info") {
				if (!authorized) {
					sendJson(res, 401, { code: 401, message: "unauthorized" });
					return;
				}
				sendJson(res, 200, { code: 0, data: { plan: "free", seats: 1 } });
				return;
			}

			if (path === "/api/web/auth/v1/devices_current_bind") {
				if (!authorized) {
					sendJson(res, 401, { code: 200001, message: "authorization_empty_error" });
					return;
				}
				const parsed = JSON.parse(body || "{}") as { client_device_id?: string };
				if (options.bindAlreadyBound) {
					sendJson(res, 200, { code: 100002, message: "already bound" });
					return;
				}
				sendJson(res, 200, {
					code: 0,
					data: { device_id: `dev-${parsed.client_device_id ?? "x"}`, trusted_device: true },
				});
				return;
			}

			if (path === "/api/web/auth/v1/devices_current_heartbeat") {
				if (!authorized) {
					sendJson(res, 401, { code: 200001, message: "authorization_empty_error" });
					return;
				}
				sendJson(res, 200, {
					code: 0,
					data: { device_id: "dev-heartbeat", trusted_device: true, last_seen_at: new Date().toISOString() },
				});
				return;
			}

			if (path === "/api/web/points/v1/bills") {
				if (!authorized) {
					sendJson(res, 401, { code: 401, message: "unauthorized" });
					return;
				}
				const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
				sendJson(res, 200, {
					code: 0,
					data: {
						items: options.bills ?? [
							{ biz_type: "daily_grant", grant_at: `${today}T00:21:00+08:00`, points: 300 },
							{ biz_type: "reward_grant", grant_at: "2026-01-01T00:00:00+08:00", points: 100 },
						],
					},
				});
				return;
			}

			if (path === "/api/web/office/v3/setting_info") {
				if (!authorized) {
					sendJson(res, 401, { code: 401, message: "unauthorized" });
					return;
				}
				sendJson(res, 200, {
					code: 0,
					data: { point_grant_popups: [{ points: 300 }], point_grant_toast: { text: "+300" } },
				});
				return;
			}

			if (path === "/api/web/llm/v1/chat/completions" || path === "/api/web/llm/v2/chat/completions") {
				if (!authorized) {
					sendJson(res, 401, { code: 401, message: "unauthorized" });
					return;
				}
				if (options.enforceOfficialChatIdentity && rejectUnofficialChat(req, res)) return;
				const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
				const isV2Route = path === "/api/web/llm/v2/chat/completions";
				if (options.gatewayStatus !== undefined && (options.gatewayScope !== "v2" || isV2Route)) {
					const page = `<!DOCTYPE html>\n<html>\n<head><title>${options.gatewayStatus} Bad Gateway</title></head>\n<body>\n<center><h1>${options.gatewayStatus} Bad Gateway</h1></center>\n<hr><center>nginx</center>\n</body>\n</html>\n`;
					res.writeHead(options.gatewayStatus, {
						"Content-Type": "text/html",
						"Content-Length": Buffer.byteLength(page),
					});
					res.end(page);
					return;
				}
				if (options.chatMode === "blocked") {
					sendJson(res, 429, {
						error: {
							code: 200108,
							message: "系统检测到当前账号存在异常调用，模型调用功能已暂时受限。",
							type: "rate_limit_error",
						},
					});
					return;
				}
				if (options.chatMode === "restricted") {
					sendJson(res, 429, {
						error: {
							code: 200109,
							message: "检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除，期间不支持提前恢复",
							type: "rate_limit_error",
						},
					});
					return;
				}
				if (options.chatMode === "truncate") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.write('{"id":"chatcmpl-mock","choices":');
					res.destroy();
					return;
				}
				if (options.chatMode === "malformed") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end("{not json at all");
					return;
				}
				if (options.chatDelayMs !== undefined) {
					await new Promise((resolve) => setTimeout(resolve, options.chatDelayMs));
				}

				const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
				const hasToolResult = messages.some((message) => (message as { role?: string }).role === "tool");
				const wantsTool =
					!hasToolResult && JSON.stringify(messages).includes("TOOLCALL") && Array.isArray(parsed.tools);
				const toolList = (parsed.tools ?? []) as { function?: { name?: string } }[];
				const toolName = wantsTool
					? (toolList.find((tool) => tool.function?.name === "read_file")?.function?.name ??
						toolList[0]?.function?.name ??
						"read_file")
					: "";

				if (options.maxTokensRange) {
					const requested = Number(parsed.max_tokens);
					const { lo, hi } = options.maxTokensRange;
					if (Number.isFinite(requested) && (requested < lo || requested > hi)) {
						sendJson(res, 400, {
							code: 400,
							message: `max_tokens参数非法：限制数值范围[${lo},${hi}]`,
						});
						return;
					}
				}
				const streamMode: string | undefined = options.chatMode;
				if (parsed.stream === true) {
					if (options.streamBroken) {
						sendJson(res, 200, { code: 500, message: "invalid upstream stream response" });
						return;
					}
					res.writeHead(200, {
						"Content-Type": "text/event-stream; charset=utf-8",
						"Cache-Control": "no-cache",
						Connection: "keep-alive",
					});
					const base = { id: "chatcmpl-mock", object: "chat.completion.chunk", model: "sn-glm-5-3-flash" };
					const frameDelay = options.frameDelayMs ?? 0;
					const frame = async (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
						if (frameDelay > 0) await new Promise((resolve) => setTimeout(resolve, frameDelay));
						res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, ...extra }] })}\n\n`);
					};
					if (streamMode === "truncate") {
						await frame({ content: "半" });
						res.destroy();
						return;
					}
					if (streamMode === "malformed") {
						res.write("data: {not json at all\n\n");
						res.write("data: [DONE]\n\n");
						res.end();
						return;
					}
					if (streamMode === "noisy") {
						res.write(": keep-alive\n\n");
						res.write("data: {not json at all\n\n");
					}
					if (wantsTool) {
						await frame({ tool_calls: [{ index: 0, id: "call_1", function: { name: toolName, arguments: '{"path":' } }] });
						await frame({ tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] });
						await frame({}, { finish_reason: "tool_calls" });
					} else if (streamMode === "empty") {
						await frame({}, { finish_reason: "stop" });
					} else if (streamMode === "unicode") {
						await frame({ content: "🙂" });
						await frame({ content: " done" });
						await frame({}, { finish_reason: "stop" });
					} else {
						await frame({ reasoning_content: "先想" });
						await frame({ reasoning_content: "一想" });
						await frame({ content: "你好" });
						await frame({ content: "，世界" });
						await frame({}, { finish_reason: "stop" });
					}
					res.write(
						`data: ${JSON.stringify({
							...base,
							choices: [],
							usage: {
								prompt_tokens: 10,
								completion_tokens: 5,
								total_tokens: 15,
								completion_tokens_details: { reasoning_tokens: 2 },
							},
						})}\n\n`,
					);
					res.write("data: [DONE]\n\n");
					res.end();
					return;
				}

				const plainMode: string | undefined = options.chatMode;
				if (plainMode === "truncate") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.write('{"id":"chatcmpl-mock","choices":');
					res.destroy();
					return;
				}
				if (plainMode === "malformed") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end("{not json at all");
					return;
				}
				if (options.chatResponse !== undefined) {
				if (options.chatResponse !== undefined) {
					const queued = Array.isArray(options.chatResponse) ? options.chatResponse.shift() : options.chatResponse;
					sendJson(res, 200, queued);
					return;
				}
					return;
				}

				const message: Record<string, unknown> = { role: "assistant", content: "" };
				let finish = "stop";
				if (wantsTool) {
					message.tool_calls = [
						{ id: "call_1", type: "function", function: { name: toolName, arguments: '{"path":"a.txt"}' } },
					];
					finish = "tool_calls";
				} else if (options.chatMode === "empty") {
					message.content = "";
				} else if (options.chatMode === "unicode") {
					message.content = "🙂 done";
				} else {
					message.reasoning_content = "先想一想";
					message.content = "你好，世界";
				}

				sendJson(res, 200, {
					id: "chatcmpl-mock",
					object: "chat.completion",
					model: "sn-glm-5-3-flash",
					choices: [{ index: 0, finish_reason: finish, message }],
					usage: {
						prompt_tokens: 10,
						completion_tokens: 5,
						total_tokens: 15,
						completion_tokens_details: { reasoning_tokens: 2 },
					},
				});
				return;
			}

			sendJson(res, 404, { code: 404, message: `no route ${path}` });
		})().catch((error: unknown) => {
			if (!res.headersSent) sendJson(res, 500, { code: 500, message: String(error) });
			else res.end();
		});
	});

	await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;

	return {
		origin: `http://127.0.0.1:${address.port}`,
		requests,
		validAccessToken: () => accessToken,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.closeAllConnections?.();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}
