<div align="center">

# pi-provider-xhx

**小浣熊 (SenseTime Raccoon) as a first-class [pi](https://pi.dev) provider**

OAuth login · live model catalog · token-by-token streaming

[![npm](https://img.shields.io/npm/v/pi-provider-xhx?color=cb3837&label=npm)](https://www.npmjs.com/package/pi-provider-xhx)
[![pi](https://img.shields.io/badge/pi-extension-blueviolet)](https://pi.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Tests](https://img.shields.io/badge/tests-114%20passing-brightgreen)](#verification)

</div>

---

A pi extension that connects pi to **小浣熊** — the `xiaohuanxiong.com` web/desktop gateway — as a first-class provider.

**No local proxy process.** The extension speaks the gateway's OpenAI-compatible Chat Completions surface directly, holds the OAuth credentials, refreshes them through pi's auth layer, and converts each non-streaming response into pi's assistant event stream.

## Highlights

| | |
| --- | --- |
| 🔐 **One-shot OAuth** | Browser loopback login — sign in once, nothing to copy |
| 📡 **Live catalog** | Models fetched from the gateway on every session start, with a built-in fallback list |
| 🧠 **Thinking levels** | pi's thinking levels mapped onto the gateway's `raccoon_thinking_level` values |
| 🖼️ **Multimodal** | Text + image input via OpenAI `content` arrays |
| 💰 **Zero USD cost** | The gateway bills in points, not per-token USD |
| 🛡️ **Validated responses** | Business errors, malformed payloads, and filtered responses become explicit errors |

## Quick start

```bash
pi install npm:pi-provider-xhx
```

```bash
pi --provider xhx --model sn-glm-5-3-flash
```

Inside pi:

```text
/login xhx
/model sn-glm-5-3-flash
```

## Contents

- [Login](#login)
  - [Token lifetime](#token-lifetime)
- [Models](#models)
  - [Thinking levels](#thinking-levels)
- [Commands](#commands)
- [Environment](#environment)
- [Endpoints](#endpoints)
- [Wire compatibility](#wire-compatibility)
- [Development](#development)
- [Verification](#verification)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Credits](#credits)

---

## Login

`/login xhx` runs a browser OAuth loopback flow. The extension binds a throwaway HTTP server on `127.0.0.1`, opens the official authorize page, and the page redirects the browser straight back to that local server once you sign in:

```text
https://xiaohuanxiong.com/code/authorize
  ?login_source=desktop
  &desktop_callback=loopback
  &appname=办公小浣熊客户端
  &state=<64 hex>
  &redirect=http://127.0.0.1:<port>/auth/callback
```

Sign in with WeChat, SMS, or password. The browser lands on a 「登录成功」 page, the extension verifies `state`, exchanges the one-time code at `auth/v1/login_with_authorization_code`, and stores the credentials in `~/.pi/agent/auth.json`. Nothing to copy.

The authorize page validates the loopback pair strictly — the redirect must be `http://127.0.0.1:<port>/auth/callback` with a port in 1024..65535, and `state` must be exactly 64 lowercase hex characters. Anything else falls back to the `office-raccoon://auth/callback` scheme, which a browser cannot open.

> 💡 If the browser cannot reach the loopback (remote shell, firewall), the login waits `XHX_LOGIN_TIMEOUT_MS` (default 5 minutes) and then asks for the callback URL instead. Pasting only the `code` also works; the `state` check is skipped in that case.

### Token lifetime

The access token is a JWT. The extension reads `exp`, schedules an early refresh, and never extends a short-lived credential beyond its actual JWT expiry. The refresh token is rotated when the upstream rotates it and kept when it does not.

> ⚠️ Do not run a second client (the Go proxy, the desktop app) against the same account: two processes refreshing one refresh token invalidate each other.

---

## Models

The catalog is live: `GET llm/v2/model_catalog` on every session start, filtered to `visible` entries. Model ids are the upstream ids — the gateway does no aliasing.

A nine-model fallback list (the current live catalog) is registered at load time and restored whenever a catalog fetch fails, so the model list never goes empty mid-session. In the repository, `npm run check:upstream` diffs it against the live catalog and names every model that was added, dropped, or re-limited.

| | |
| --- | --- |
| Context window | `context_window` from the catalog, else 128K |
| Max output | `max_tokens` from the catalog (100K for most models), never a global cap |

### Output budget

The budget is the catalog's `max_tokens` (100K for most models). `XHX_MAX_TOKENS` overrides it in
every mode, and when the platform rejects a value it names the accepted range in the 400 body
(`Range of max_tokens should be [1, N]` / `max_tokens参数非法：限制数值范围[1,N]`); that range is
parsed and the request is retried once inside it, so the real ceiling is discovered instead of
guessed.

Thinking tokens are billed against `max_tokens`, so a budget that is too small comes back as
`finish_reason=length` with an empty body, and a global ceiling silently truncates long answers.
The budget therefore comes from the catalog (`max_tokens`, 100K for most models), with a 2048
floor for explicitly small requests. If a response still ends with `length` and an empty body
while thinking is non-empty, the non-streaming path retries once at 8192 and then reports an
actionable error instead of an empty message.

Measured on the live gateway over a fixed five-prompt set (short, long, reasoning, tool call,
and a deliberately tiny 256-token budget): the old global 16384 cap answered 4/5, the catalog
budget with the floor answered 5/5, and output tokens stayed within noise (2.5K-3.7K across
repeats). Twelve requests at a 100K budget produced no risk-control block, so the old cap was
not buying anything.
| Input | text and images (OpenAI multimodal `content` arrays) |
| Cost | zero — the gateway bills in points, not USD per token |
| Thinking | `raccoon_thinking_level`, mapped from pi's thinking level (see below) |

### Thinking levels

The catalog describes each model's thinking control under `params.raccoon_thinking`: the levels it accepts (`level_1` … `level_5`, sometimes a subset) and whether `off` is allowed. That key only *describes* the capability — the request field is the top-level `raccoon_thinking_level`, and sending `raccoon_thinking` instead is silently ignored (the gateway answers 200 with no reasoning at all). The extension maps pi's thinking levels onto those values and sends the result as `raccoon_thinking_level`:

| pi level | three-level model | five-level model |
| --- | :---: | :---: |
| off | `level_1` (or `off` when the model allows it) | `level_1` (or `off`) |
| minimal | `level_1` | `level_1` |
| low | `level_1` | `level_2` |
| medium | `level_3` | `level_3` |
| high / xhigh / max | `level_5` | `level_5` |

Pick a level with `/thinking`, `--thinking <level>`, or the model's thinking selector. The gateway always reasons for models that cannot disable it, so `off` means "the lowest level" there. Reasoning arrives as `message.reasoning_content` and is rendered as thinking blocks.

---

## Commands

| Command | What it does |
| --- | --- |
| `/xhx` | provider, origin, chat/catalog endpoints, auth source, token tail, model count, points balance |
| `/xhx-balance` | `points/v1/balance` |
| `/xhx-checkin` | triggers the daily grant, then reports the outcome from the `points/v1/bills` ledger |
| `/xhx-bind` | binds this machine as a trusted device (`auth/v1/devices_current_bind`) |
| `/xhx-models` | lists the registered models |

---

## Environment

| Variable | Meaning |
| --- | --- |
| `XHX_ACCESS_TOKEN` | use a token directly instead of `/login`; also the fallback when no credential is stored |
| `XHX_ORIGIN` | point the extension at a mirror or a local mock (default `https://xiaohuanxiong.com`) |
| `XHX_LOGIN_TIMEOUT_MS` | how long the loopback login waits for the browser before offering a paste (default 300000) |
| `XHX_MAX_TOKENS` | explicit output budget; wins over the catalog value in every mode. If the platform refuses it, the accepted range is read from the 400 body and the request is retried once inside it |
| `XHX_MIN_INTERVAL_MS` | minimum spacing between requests (default 400; `0` disables) |
| `XHX_ORG_CODE` | organization code for the chat `X-Org-Code` header; personal/empty/invalid values are omitted |
| `RACCOON_CLIENT_OS_VERSION` | Windows build reported on the chat path (default: registry build, else `10.0.22631`) |
| `XHX_RESTRICTION_COOLDOWN_MS` | duration for new local holds after `200109` (default 12600000 = 3.5h); changing it does not shorten an active hold or change the upstream restriction |
| `XHX_DEVICE_STORE` | path to the device-binding store (default `~/.pi/agent/xhx-device.json`) |
| `XHX_TIMEOUT_MS` | how long one chat request may take before it is aborted with a clear message (default 600000) |

### Official-client identity

Chat requests carry the **official desktop client 1.3.3 identity**, which is almost nothing. Desktop
1.3.3 does not send model calls from the renderer, from an SDK, or from the Python agent:
`startHostedModelRelay` in the main process forwards the agent's body to
`/api/web/llm/v2/chat/completions` with `node:https.request` and exactly two headers.

```text
content-type: application/json
authorization: Bearer <token>
```

Node adds `Host`, `Connection: close` and `Content-Length`. There is no user agent, no `Accept`, no
`x-client-*`, and no `accept-encoding` on an official chat request. The 1.1.9 Python-agent set
(`AsyncOpenAI/Python 2.8.0`, `X-Stainless-*`, `X-RACCOON-Session-ID` / `Turn-ID` / `Title`) and the
1.3.2 desktop set (`raccoon-work`, `x-client-channel: official`, `x-client-os-version`) are both
absent from the 1.3.3 bundle, so sending either is a shape the current client cannot produce.

That is why the chat path uses `node:https` rather than `fetch`: undici adds `accept`,
`accept-language`, `sec-fetch-mode`, `user-agent` and `accept-encoding` on its own, and none of them
belong on this request. Caller headers are dropped rather than merged, for the same reason.

The control plane keeps the shapes the bundle actually uses:

| Path | Transport | Headers |
| --- | --- | --- |
| `model_catalog` | `fetch` | `Authorization`, optional `X-Org-Code` |
| `devices_current_bind` / `_heartbeat` | `fetch` | `Authorization`, `Content-Type`, `X-Client-Platform`, `X-Client-Device-ID`, `X-Client-Version`, `X-Request-Id` |

The heartbeat carries no body. `device_name` is the machine host name, `os_version` is
`os.release()`, and `client_device_id_source` is `unknown` — all three read straight out of
`buildDesktopDeviceMetadata` and `DesktopTrustedDeviceApi`.

`RACCOON_CLIENT_OS_VERSION` overrides the reported build.

### Checking the disguise

`docs/fingerprint.json` is the official 1.3.3 request, field by field, with the provenance of every
value: `bundle` (read out of the client's own `app.asar`), `capture` (seen on a real request), or
`inferred` (reasoned from the bundle but not directly observed).

`npm run verify:fingerprint` boots a recording HTTP server, runs the real `streamXhx`,
`fetchCatalog` and `bindDevice` paths against it, and diffs the captured requests against that spec.
It is a full-shape comparison, not a whitelist: a header that is neither in the spec nor in the
transport's own set fails, because a header the official client cannot produce is exactly the
divergence this exists to catch.

```text
  ok   chat          content-type                 application/json                               [bundle]
  ok   chat          connection                   close                                          [bundle]
  ok   chat          user-agent                   (absent)                                       [bundle]
  ok   chat          x-client-name                (absent)                                       [bundle]
  ok   chat body     verbose                      (absent)                                       [bundle]
```

`npm run verify:fingerprint -- --live` additionally replays the captured chat request at the real
gateway and fails on a non-2xx or a `200109`/`200108` risk verdict. The check runs as part of
`autoresearch.checks.sh`, so a change that drifts the fingerprint fails the gate.


`XHX_ACCESS_TOKEN` is enough to start using the provider without the login flow:

```bash
XHX_ACCESS_TOKEN=eyJhbGci… pi --provider xhx --model sn-glm-5-3-flash
```

Grab it from the browser: log in at `xiaohuanxiong.com`, open DevTools → Network, copy the `Authorization: Bearer eyJ…` value from any request. The desktop client keeps the same pair in `~/.box-agent/config/auth.json`.

---

## Endpoints

| Purpose | Request |
| --- | --- |
| Authorize page | `GET {origin}/code/authorize?login_source=desktop&appname=…&state=…` |
| Code exchange | `POST {origin}/api/web/auth/v1/login_with_authorization_code` |
| Token refresh | `POST {origin}/api/web/auth/v1/refresh` |
| Model catalog | `GET {origin}/api/web/llm/v2/model_catalog` |
| Chat (streaming) | `POST {origin}/api/web/llm/v2/chat/completions` with `stream: true` |
| Chat (fallback) | `POST {origin}/api/web/llm/v1/chat/completions` (non-streaming) |
| Balance | `GET {origin}/api/web/points/v1/balance` |
| Entitlement | `GET {origin}/api/web/auth/v1/entitlement_info` |
| Daily grant | `GET {origin}/api/web/office/v3/setting_info` |

---

## Why v2 streaming with a v1 fallback

`/llm/v2/chat/completions` with `stream: true` answers real SSE frames, so text, thinking and
tool calls reach pi as they are generated. Measured against the live gateway with a real
account: first token at 3.5 s, full answer at 5.0 s, 22 incremental chunks.

The v1 non-streaming route is a fallback for a v2 protocol failure before content arrives. The
extension converts the complete v1 response into pi events and remembers the protocol failure
for 10 minutes. A stream that fails after content has started ends with an error rather than
restarting.

An account refusal (`200108` or `200109`) ends the turn without retrying on v1 or changing the
streaming verdict. After `200109`, the local cooldown also stops queued calls that have not yet
been sent.

Without an account refusal, a gateway `5xx` (`502`, `503`, `504`, `520`, `524`) means the route
failed. The turn falls back to v1 once without changing the streaming verdict. The next turn
still tries v2. An nginx error page is reduced to its status line (for example, `HTTP 502 Bad
Gateway`) instead of being pasted into the transcript.

## Wire compatibility

Model configs record the classic Chat Completions compatibility flags in `src/compat.ts`: no `store`, no `developer` role, no `reasoning_effort`, `max_tokens` instead of `max_completion_tokens`, and no `stream_options`. The active adapter emits that request shape directly.

The non-streaming response is validated before any content event is emitted. HTTP errors, business-error envelopes returned with HTTP 200, missing choices, malformed content/tool calls, and unknown or filtered `finish_reason` values become explicit pi error events. Tool argument errors are preserved for tool validation, and usage separates uncached input, cache reads/writes, output, and reasoning tokens.

---

## Development

```bash
npm install
npm run typecheck
npm test          # 114 tests against a mock gateway
npm run build     # esbuild -> dist/index.js
```

`test/mock-upstream.ts` implements the gateway's endpoints with the documented response shapes: the `{code,message,data}` envelope, the `categories[].models[]` catalog, SSE and non-streaming completions carrying `reasoning_content`, tool calls and usage, the device bind/heartbeat endpoints, and the platform's `max_tokens` range rejection.

`bench/budget-bench.mjs` runs a fixed five-prompt set against the live gateway and reports
answer completeness plus token cost; it is a development tool and is not part of the package.

To drive a real `pi` process against it:

```bash
node test/manual/serve-mock.ts 18080          # prints {origin, token}
XHX_ORIGIN=http://127.0.0.1:18080 XHX_ACCESS_TOKEN=<token> \
  pi -e . -p "hello" --provider xhx --model sn-glm-5-3-flash
```

---

## Verification

What the current test suite and earlier end-to-end runs cover:

- **114 tests against the mock gateway** — OAuth (loopback, foreign-state recovery, cancellation, expired codes, paste fallback, short-lived JWTs), refresh rotation/rejection, catalog parsing and limits, model mapping, SSE streaming (incremental text and thinking deltas, tool calls split across chunks, keep-alive and unparseable frames, first-token latency, mid-stream death), the v1 non-streaming fallback and its remembered verdict, response validation (malformed arguments/responses, HTTP 200 business errors, content filtering, 401, abort, timeout, empty responses), official desktop chat identity and 200109 reproduction, concurrent throttling, request options, system/tool transcript folding, image input, account endpoints, and provider registration.
- **A real `pi` process against the mock gateway** — text reply, tool-call round trip (pi executed `read` and sent the result back), thinking blocks, and the session-start catalog refresh.
- **The live gateway with a real account** — `/login xhx` completed through the loopback redirect and stored an IAM JWT; a chat answered `1+1等于2。`; a tool-call round trip read a file and returned its contents; `/xhx-models` listed the live catalog models with their upstream descriptions; `points/v1/balance` returned the account's points.
- **The live gateway, streaming, with a real account** — `llm/v2/chat/completions` with `stream: true` answered SSE; through the built extension the first token arrived at 3.5 s and the full answer at 5.0 s across 22 deltas. `llm/v1/chat/completions` with `stream: true` answers `{"status":{"code":9,"message":"invalid upstream stream response"}}`, which is why v1 is only used non-streaming.
- **The live host without credentials** — `llm/v2/model_catalog` answers 401, `/code/authorize` answers 307, `auth/v1/refresh` answers `code=100002` for a malformed token, and a chat with a bogus token surfaces `401 authorization_verify_error`.
- **The live gateway through `streamXhx`, 2026-12-16** — a plain turn and a turn with a selected thinking level both answered `200`; the second returned reasoning blocks, which is what proved `raccoon_thinking_level` reaches the model. The same day, `npm run verify:fingerprint -- --live` replayed the captured request verbatim and got `200`.
- **The published tarball** — `npm pack pi-provider-xhx@1.3.0` carries the current `dist/index.js`. `pi -e npm:pi-provider-xhx` does **not** load it: the ephemeral install directory holds only the package, so the `@earendil-works/pi-ai` peer is absent and the `utils/*` subpath imports cannot resolve. The provider still lists in that run because the repo checkout is registered separately. Install through `pi install npm:pi-provider-xhx`, which lands in `~/.pi/agent/npm/node_modules` next to the SDK.

---

## Limitations

- The gateway's "upload a file" entry point (upload to the Raccoon side, then reference it) is not implemented; images go inline as `data:` URLs.
- Image input is declared for every catalog model. Models that do not accept images answer with an upstream error rather than being hidden from the picker.
- Thinking is requested through the catalog's `raccoon_thinking_level` values; vendor-specific `reasoning_effort`, `thinking`, and `enable_thinking` fields are not sent.
- Upstream model behaviour, quotas, and risk controls can change without notice.

---

## Troubleshooting

<details>
<summary><b>401 authorization_verify_error</b></summary>

The access token is expired or was invalidated by another client refreshing the same account. Run `/login xhx` again.

</details>

<details>
<summary><b>A pasted callback URL says the state does not match</b></summary>

The callback URL came from an earlier login attempt. Start the login again and paste the URL from that attempt.

</details>

<details>
<summary><b>The model list is the nine-model fallback</b></summary>

The catalog fetch failed. `/xhx` shows the origin and auth source; a 401 there means the token is dead, a timeout means the network.

</details>

<details>
<summary><b>The gateway returns an empty response or a business error</b></summary>

Empty choices, malformed JSON, and non-zero business codes are surfaced as errors rather than a successful empty answer. The error text includes the upstream detail; `/xhx` can separately check whether the token and account endpoints still work.

</details>

<details>
<summary><b>502 Bad Gateway</b></summary>

The nginx gateway in front of the model service failed to forward the request. It is not a model,
token, or account problem: the turn already fell back from v2 to v1 and both routes answered `502`.
pi retries transient failures on its own, so a single occurrence usually clears. A run of them means
the gateway is down or overloaded — wait a few minutes.

</details>

<details>
<summary><b>fetch failed</b></summary>

The connection died before the response completed. The error text now carries the real cause after `<-` (`UND_ERR_SOCKET`, `ECONNRESET`, `ETIMEDOUT`, …).

The usual cause is a local proxy that closes idle connections: a non-streaming request sends nothing while the model thinks, so a long reasoning turn looks idle. `xaiproxy-bridge` used to cut such connections at 120 s; it now honours `PI_PROXY_IDLE_TIMEOUT` (default 600 s). Raise it, or lower the thinking level for that model.

</details>

<details>
<summary><b>429 with code 200108</b></summary>

The gateway blocked model calls for the account. To ask for a review, open the 小浣熊 app and
choose 「问题反馈」 from the avatar menu.

</details>

<details>
<summary><b>Account restriction (200109)</b></summary>

The gateway refused the request. The response does not establish the exact trigger or when the
restriction will end.

After a `200109`, the extension pauses requests for that account for 3.5 hours by default.
This covers chat, catalog refresh, device operations, account commands and token refresh. It
also stops queued requests before dispatch. Requests already sent cannot be recalled.

The hold applies within the current process. It survives token rotation when both tokens identify
the same account. Restarting the process loses the local timer, but does not change the gateway's
decision. The displayed deadline is in Beijing time. Expiry does not trigger a network probe.

Pause requests through the extension. If the restriction also appears in the official app, choose
「问题反馈」 there to contact support.
</details>

---

## Credits

The protocol — endpoints, envelope shapes, catalog parsing rules, and the OAuth callback scheme — was reverse-engineered by [haoxinyu1/xiaohuanxiong2api](https://github.com/haoxinyu1/xiaohuanxiong2api), a Go proxy for the same gateway. This extension is an independent TypeScript implementation of that surface that runs inside pi instead of in front of it.

> Not affiliated with SenseTime. Use your own account.
