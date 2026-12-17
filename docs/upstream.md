# Upstream tracking

The gateway is undocumented and changes without notice. This file records where the
information comes from, what was true when it was last checked, and how to re-check it.

Two kinds of entry appear below, and they are not interchangeable:

- **measured** — verified against the live gateway from this repository. The command or
  test that produced it is named.
- **reported** — taken from an upstream project's notes. Useful, but it is someone else's
  capture of someone else's account, and it can be wrong or stale.

## Sources

| Source | What it is | Why it is watched | Last seen |
| --- | --- | --- | --- |
| `rsfree/xhx2api` | Go gateway, the most actively maintained reverse-engineering of this surface | `AGENTS.md` is a table of measured facts with dates and the code that implements each one; `internal/upstream/` is the reference for request shapes | 2026-12-16 (`87e2b02`) |
| `haoxinyu1/xiaohuanxiong2api` | The original Go proxy this extension replaced | Slow-moving baseline for endpoints and auth | 2026-10-09 (`02d2ef1`) |
| `misakano7545/xiaohuanxiong2api-panel` | Fork of the above with an admin panel | Panel-side account handling; lags the main line | 2026-11-01 (`0a13c1a`) |
| `aimod-cc/Agent2API` | Desktop app that wraps coding agents against several providers | Tracks client versions and model aliases; its `model_rules/seeds.rs` still aliases the retired `sn-deepseek-v4-1-flash` | 2026-12-16 (`f79d050`, v3.7.1 — UI only) |
| `Coding2API` | Named in the operator's list, not resolvable at `aimod-cc/Coding2API` or `Coding2API/Coding2API` | The 200109 recovery window in `src/stream.ts` cites it (2026-12-07) | — |
| The official installer | `https://sta-volc.xiaohuanxiong.com/office-agent/win/商汤小浣熊-<version>-x64.exe` (400,408,712 bytes, NSIS) | The only source that settles what the client actually sends. `7za x` the installer, then read `resources/app.asar` | 1.3.3, 2026-12-17 |

GitHub's REST API is rate-limited to 60 requests/hour unauthenticated and this host shares
an egress IP, so `api.github.com` answers 403 most of the time. `git ls-remote` and
`git clone --depth 1` are not subject to that limit and are what the checks below use.

## What to watch

1. **The model catalog.** Ids, context windows, output budgets, thinking ladders, and which
   models are visible. This is the one that goes stale silently — the extension ships a
   fallback list that is only replaced after a successful fetch.
2. **The thinking request field.** `raccoon_thinking_level` (top level). A wrong name is
   accepted with HTTP 200 and no reasoning, so nothing fails loudly.
3. **The client version.** `x-client-version` on both the control plane and the chat path.
4. **Risk-control codes.** `200109` (account lock) and `200108` (flagged account) decide
   whether a turn is retried, parked, or reported.
5. **Endpoint routing.** Streaming on `/llm/v2`, non-streaming on `/llm/v1`.

## Verified facts

### Measured here (2026-12-16)

| Fact | Evidence |
| --- | --- |
| The catalog serves 12 entries, 9 of them `visible`; the three `raccoon-*` entries are the app's internal routing aliases and stay hidden | `catalog-live.json`, `npm run check:upstream` |
| `raccoon_thinking_level` is the request field; `raccoon_thinking` is ignored | same prompt, `sn-sensenova-6-9-flash`: `raccoon_thinking: "level_5"` → 0 `reasoning_content` frames, `raccoon_thinking_level: "level_5"` → 12 |
| Omitting the field leaves the model at its catalog `default_level` (this model: `off`, no reasoning) | same probe with no field → 0 reasoning frames |
| `v1.3.2` is accepted on the catalog, on `/llm/v2` streaming, and on `/llm/v1` non-streaming | probe with the full chat fingerprint at both versions, all HTTP 200 |
| The extension's real stream path returns reasoning once a level is selected | `XHX_ACCESS_TOKEN=… npx vitest run test/manual/live.test.ts` |
| Desktop 1.3.2 has no Python chat client | `box-agent-acp.exe` in the installer contains no `chat/completions` string; the app bundles `@ai-sdk/openai` 1.3.24 over `openai` 4.104.0 and points `remoteBaseUrl` at `${gateway()}/api/web/llm/v2` |
| The 1.3.2 client sends no `X-RACCOON-*` headers | `x-raccoon-session-id`, `x-raccoon-turn-id`, `x-raccoon-title` do not appear anywhere in `app.asar` |
| The client name is `raccoon-work` | `package.json` inside `app.asar`: `"name": "@raccoon/office-desktop"`, `"clientName": "raccoon-work"`, `"version": "1.3.2"` |
| The thinking rule | `stripReservedLocalAgentMeta` in the bundle: send the picked level; when thinking is off and `can_disable`, send `'off'`; otherwise omit the field |
| The billing bucket follows the title header | this account's ledger: `任务消耗 · codex` with the header, `桌面端 LLM 对话消耗` without it |
| `verbose` does nothing | A/B on the live gateway: identical response keys and usage block with and without it |
| The new identity works end to end | live test 2/2; catalog 200, balance 200, `devices_current_bind` 200 with `trusted_device: true` |
| `x-client-platform` is `desktop-windows` | `resolveDesktopClientPlatform('win32')` in `build/electron/main/remote/connectors/mobile/device/desktopDeviceIdentity.js` returns the bare form |
| The header builder | `build/shared/client/requestHeaders.js` + `build/electron/main/api/requestHeaders.js`: `X-Client-Name` from `package.json.clientName`, `X-Client-Version` from `app.getVersion()`, `X-Client-Page` defaulting to `background` |
| The chat path does not use that builder | `clientRequestHeaders()` is called only from `security/safetyReview.js`; `getClientRequestInfo()` only from `client/bootstrap/registerClientInfo.js` |
| The Python runtime cannot make the call | `box-agent-runtime/bin/_internal` ships no `openai`, `httpx`, `requests`, or `aiohttp` — only `mcp`, `jupyter_client`, `tiktoken`, `websockets` |

### Measured here (2026-12-17, desktop 1.3.3)

The 1.3.3 installer is 400,408,712 bytes (last-modified 2026-12-15). `7za x` it, then read
`resources/app.asar` — 26,366 files, 354 MB.

| Fact | Evidence |
| --- | --- |
| The chat request is built by `startHostedModelRelay`, not by an SDK | `dist/electron/main.cjs` (`src/main/preview/hostedModelRelay.ts`): `https.request(UPSTREAM, { method: "POST", agent: new https.Agent({ keepAlive: false }), headers: { "content-type": "application/json", authorization: \`Bearer ${token}\` } })` |
| An official chat request carries two headers | same call; Node adds `Host`, `Connection: close`, `Content-Length`. Replayed against a local recorder, the head is exactly those five lines |
| `x-client-os-version` does not exist in 1.3.3 | `rg -a -F "x-client-os-version" app.asar` → 0 hits |
| `x-client-channel` does not exist in 1.3.3 | `rg -a -F "x-client-channel" app.asar` → 0 hits |
| `raccoon-work` is still the `clientName` | `package.json` in `app.asar`: `"name": "@raccoon/office-desktop"`, `"clientName": "raccoon-work"`, `"version": "1.3.3"` |
| The catalog request carries `Authorization` and optional `X-Org-Code` | `build/electron/main/client/models/hostedModels.js` — `createHostedModels.request` |
| The device request carries six headers | `build/electron/main/remote/connectors/mobile/device/desktopTrustedDeviceApi.js` — `DesktopTrustedDeviceApi.request` |
| The heartbeat has no body | same file: `this.request('/devices_current_heartbeat', request)` with `init = {}` |
| `device_name` is the sanitized host name | `buildDesktopDeviceMetadata` → `sanitizeDeviceName(hostname)`: control characters to space, whitespace collapsed, trimmed, 120 characters, fallback `Desktop` |
| `os_version` is `os.release()` | same function: `osVersion: input.osRelease` |
| The two-header chat shape is accepted | live replay, 2026-12-17: HTTP 200 with a real SSE stream on `sn-glm-5-4` |

### Reported by `rsfree/xhx2api` (not re-verified here)

| Fact | Consequence for this extension |
| --- | --- |
| `200109` is an account-level risk lock (~7 h), not rate limiting; retrying does not help and adds flagged traffic | already handled: the account is parked locally (`src/stream.ts`) |
| `429` is a per-account instantaneous gate that clears in ~2 s | the 400 ms `XHX_MIN_INTERVAL_MS` spacing and the in-place retry cover this |
| Non-streaming requests belong on `/llm/v1`; `/llm/v2` streaming is the only working stream | already the routing in `src/stream.ts` |
| Since 2026-12-16 the gateway no longer injects a thinking level of its own; the official client sends none and lets `default_level` decide | the extension always sends an explicit level, which is forwarded verbatim |
| `max_tokens` accepted range varies per model and the 400 body names it | already handled: the range is parsed and the request retried inside it |
| `sn-kimi-k3-1-pro` only accepts `top_p=0.95` and `presence_penalty`/`frequency_penalty` of 0 | the extension sends none of the three, so it is unaffected |
| `sn-minimax-m4` requires thinking: `reasoning_effort=none` / `thinking.type=disabled` are rejected with `2013` | the extension sends neither field; for a model that cannot disable thinking the map floors `off` at `level_1` |
| `sn-minimax-m4` validates tool-call history strictly (six `2013` variants for mismatched ids) | pi emits paired ids, so this has not been observed here; a `2013` on a tool turn points at the transcript, not the transport |
| The official desktop build is 1.3.2; its local-agent page identifies as `raccoon-work` / `desktop-macos` | confirmed from the bundle: `raccoon-work` is the client name on every path, and the chat path now sends it too |
| The daily 300-point grant became a manual claim with an Aliyun captcha in v1.3.0 | the extension never claimed to grant points: `/xhx-checkin` reads the ledger and reports what actually landed |

## Re-checking

```bash
# 1. Model list drift against the live catalog (exit 1 = update src/models.ts)
npm run check:upstream

# 2. Upstream repositories, newest first
git ls-remote --heads --tags https://github.com/rsfree/xhx2api.git | tail -5
git ls-remote --heads https://github.com/haoxinyu1/xiaohuanxiong2api.git

# 3. The facts that only a real request can settle
XHX_ACCESS_TOKEN=… npx vitest run test/manual/live.test.ts
```

`HTTPS_PROXY=http://127.0.0.1:10809` plus `NODE_USE_ENV_PROXY=1` is required on this host:
Node's `fetch` does not read `HTTPS_PROXY` on its own.

## Change log of this file

- **2026-12-17** — pulled the 1.3.3 installer and read `app.asar`. The chat path is
  `startHostedModelRelay`, which sends `content-type` and `authorization` and nothing else; the
  1.3.2 desktop identity (`raccoon-work`, `x-client-channel`, `x-client-os-version`) is not in the
  1.3.3 bundle at all. The extension's chat path moved to `node:https` with those two headers, the
  catalog and device paths were cut back to what `hostedModels.request` and
  `DesktopTrustedDeviceApi.request` actually send, and `verify-fingerprint.mjs` became a full-shape
  check over all three requests. Live replay: HTTP 200.
- **2026-12-16 (later)** — pulled the 1.3.2 installer and read `app.asar`; added `docs/fingerprint.json` and `scripts/verify-fingerprint.mjs` as the one-to-one check. Chat identity switched from the 1.1.9 Python agent to the desktop identity, `verbose` dropped, the constant title dropped, thinking rule aligned with the bundle.
- **2026-12-16** — first version. Catalog refreshed (4 added, 2 dropped, 2 re-limited),
  thinking field corrected to `raccoon_thinking_level`, client version bumped to `v1.3.2`,
  `scripts/check-upstream.mjs` added.
