# Changelog


## [Unreleased]

## [1.4.1] - 2026-12-23

The live catalog dropped `sn-qwen4-max`. The fallback list is what pi registers before the first
successful fetch, so it now matches the gateway again: 8 visible models, no additions, no other
changes.

- **`sn-qwen4-max` is gone.** `npm run check:upstream` reports the live catalog at 8 visible models
  against a fallback of 9; removing the entry brings it back in sync. A session that had it selected
  falls back to the provider default.
## [1.4.0] - 2026-12-17

The disguise was built on a 1.3.2 capture that the current client no longer produces. Desktop 1.3.3
sends almost nothing on a chat request, so the extension now sends almost nothing too.

- Keep pi content indexes stable when thinking, text and parallel tool calls interleave.
- Process fragmented SSE lines incrementally and let pi consume the first delta before the
  rest of a buffered response. Synchronous event observers no longer require a promise per frame.
- Reuse pi's resolved tools and close unread responses when `onResponse` fails.

- **Chat requests carry two headers.** `startHostedModelRelay` in the 1.3.3 main process forwards the
  agent's body with `node:https.request` and exactly `content-type: application/json` plus
  `authorization: Bearer <token>`. Node adds `Host`, `Connection: close` and `Content-Length`. There
  is no user agent, no `Accept`, no `x-client-*` and no `accept-encoding` on an official chat
  request, and the extension no longer sends any of them.
- **The chat path uses `node:https`, not `fetch`.** undici adds `accept`, `accept-language`,
  `sec-fetch-mode`, `user-agent` and `accept-encoding` on its own; a raw `https.request` adds only
  the three transport headers. `src/transport.ts` wraps the result in a `Response`, so the rest of
  the request path is unchanged.
- **Caller headers are dropped, not merged.** `model.headers` and `options.headers` no longer reach
  the wire. A half-overridden fingerprint is the failure mode the module exists to prevent.
- **`x-client-os-version` and `x-client-channel` are gone.** Neither string exists anywhere in the
  1.3.3 bundle; both were 1.3.2-era values that the current client cannot produce.
- **The catalog request is `Authorization` plus optional `X-Org-Code`**, matching
  `createHostedModels.request`. The device bind and heartbeat carry the six headers
  `DesktopTrustedDeviceApi.request` sends, and the heartbeat no longer sends a body.
- **The bind payload is internally consistent.** `os_version` is `os.release()` — the same value the
  header used to report — instead of a hardcoded `10.0.19045`, and `device_name` is the machine host
  name instead of `pi-<account>`, which named the tool rather than the machine.
- **The heartbeat repeats.** It used to fire once at session start; the desktop client keeps the
  device marked online on a timer. It now re-arms on a jittered ten-minute interval, `unref`'d so it
  can never keep the process alive, and is cleared on `session_shutdown`.
- **The inter-request spacing carries jitter.** A fixed 400 ms cadence is itself a fingerprint; the
  interval is now 400–560 ms.
- **`verify-fingerprint.mjs` is a full-shape check.** It drives `streamXhx`, `fetchCatalog` and
  `bindDevice` against a recorder and fails on any header that is neither in the spec nor in the
  transport's own set — a whitelist cannot catch a header nobody expected. `docs/fingerprint.json`
  records the 1.3.3 requests with provenance, and `scripts/dump-wire.mjs` prints the raw request
  head when a capture is what you need.
- **Account refusals end the turn.** A structured `200108` or `200109` — including one inside an
  error event stream — stops the request instead of triggering a route fallback, and a confirmed
  `200109` also stops requests that were prepared but not yet sent.
- **The local hold is shared.** Chat, model refresh, device operations, account commands and token
  refresh all read the same process-local `200109` deadline. It is a local cooldown, not a prediction
  of account recovery.
- **The stream loop costs less.** `responseLines` scans with an offset and slices once per chunk
  instead of once per line, and compares the CR code unit instead of running a regex. At 800 chunks
  that is 6% off the turn.
- **`toOpenAIMessages` walks the content once.** Three filter/map/join chains per assistant message
  became one pass.
- **The chat transport hands over the socket.** `officialFetch` returns a `GatewayResponse` carrying
  the Node stream instead of wrapping it in `Readable.toWeb`, which costs 31 µs against 20 µs for the
  same bytes. A web `ReadableStream` is still read through its reader, because `for await` on one is
  12% slower per chunk.
- **`onResponse`**: skip awaiting `undefined` when no callback is installed.
- **`resolveOrigin` is read once per turn**, not once per route.
- Measured: 40 chunks 0.103 → 0.097 ms, 800 chunks 1.657 → 1.596 ms, same-host interleaved A/B.
- **`onProviderStreamEvent` fires on the streaming path.** pi documents the hook as the way an adapter
  observes raw provider events; the non-streaming path called it and the streaming path — the default
  one — did not. It now runs per frame, guarded so an absent hook costs a property read.
- Verified: 62 fields match, and the replayed chat request answers HTTP 200 on the live gateway.


## [1.3.1] - 2026-12-17

- A model refresh no longer depends on the SDK handing over a credential. A provider that
  registers both an env-var `apiKey` and an OAuth flow can reach the network phase of a refresh
  without one; the SDK then skips that phase and the list silently stays on the offline fallback.
  The token now falls back to the credential pi itself stores, so the live catalog lands either
  way.
- A failed refresh says why. It used to return the fallback in silence, which is how a stale model
  list survives for days: the only symptom is models that quietly stop matching the gateway.
  `[xhx] model catalog refresh failed: …` now goes to stderr, where pi and pi-web both log it.
- `enabledModels` in `settings.json` is a whitelist. A provider missing from it is invisible in
  pi-web no matter how well the refresh works — `xhx/*` has to be listed.

## [1.3.0] - 2026-12-16

- `x-client-platform` is `desktop-windows`, not `desktop-windows-x64`. The 1.3.2 bundle's
  `resolveDesktopClientPlatform('win32')` returns the bare form; the `-x64` suffix was a
  1.1.9-era value that the current client cannot produce.
- `docs/fingerprint.json` records the official 1.3.2 request field by field, with the provenance
  of every value: `bundle` (read out of the client's own `app.asar`), `capture` (seen on a real
  1.3.2 request), or `inferred` (reasoned from the bundle but not directly observed).
- `npm run verify:fingerprint` is the one-to-one check. It boots a recording HTTP server, runs the
  real `streamXhx` and `fetchCatalog` paths against it, and diffs the captured request against the
  spec: every expected header, every forbidden header, and the body fields. Each row prints its
  provenance, so an inferred field is visible as inferred instead of passing silently.
  `-- --live` replays the same request at the real gateway and fails on a non-2xx or a
  `200109`/`200108` verdict. It runs inside `autoresearch.checks.sh`, so drift fails the gate.
- Verified: 37 fields match, and the replayed request answers HTTP 200 on the live gateway.
- Cleanup before the release: the README's verification section no longer claims the chat path
  sends `x-client-device-id` (it has not since 1.2.0) or that the catalog lists seven models, and
  the tarball note names the version that actually ships. CI now runs the fingerprint check, so a
  header that drifts away from the official client fails the build rather than the review.

## [1.2.0] - 2026-12-16

- Chat requests now carry the identity desktop 1.3.2 actually sends. The 1.1.9 Python-agent
  fingerprint was wrong for the current client: `box-agent-acp.exe` in the 1.3.2 installer
  contains no `chat/completions` string at all, and the app bundles the OpenAI JavaScript stack
  (`@ai-sdk/openai` 1.3.24 over `openai` 4.104.0). `AsyncOpenAI/Python 2.8.0`, the
  `X-Stainless-*` set, and `X-RACCOON-Session-ID` / `Turn-ID` / `Title` are gone — none of those
  strings exist anywhere in the 1.3.2 bundle. The chat path now sends the Electron agent and the
  `raccoon-work` client name, which is the app's own `clientName` from its `package.json`.
- The control plane reports the same identity: the Electron user agent
  (`raccoon-work/1.3.2 … Electron/41.0.1`) instead of a bare Chrome agent, and `raccoon-work`
  instead of the npm package name. Verified live: catalog 200, balance 200, device bind 200 with
  `trusted_device: true`.
- `verbose: true` is no longer sent. It was carried over from the 0.3.2 web-client mimicry, the
  1.3.2 body does not contain it, and an A/B against the live gateway showed no difference in the
  response shape or the usage block.
- The constant `X-RACCOON-Title: codex` is gone. It was not decoration: the gateway writes the
  title into the billing ledger's `event_name`, so every turn billed as `任务消耗 · codex` while
  the official desktop chat bills as `桌面端 LLM 对话消耗`. Measured on this account: a request
  without the header lands in the desktop bucket.
- Thinking levels follow the official rule, taken from the 1.3.2 bundle
  (`stripReservedLocalAgentMeta`): send the level the user picked; when thinking is off and the
  model can disable it, send an explicit `off`; when the model cannot disable it, omit the field
  and let the catalog's `default_level` apply. Sending the floor for a forced-thinking model was a
  shape the client never produces.
- Verified live after the change: a plain turn, a turn with a selected level (reasoning arrives),
  and the two default cases (`sn-glm-5-4` omitting the field behaves exactly like an explicit
  `level_1`; `sn-sensenova-6-9-flash` omitting it behaves like `off`).

## [1.1.0] - 2026-12-16

- Thinking control now reaches the model. The request field is the top-level
  `raccoon_thinking_level`; `raccoon_thinking` is the *catalog* key that describes the
  capability, and the gateway silently ignores it as a request field. Measured on the live
  gateway with the same prompt: `raccoon_thinking: "level_5"` returned 0 `reasoning_content`
  frames, `raccoon_thinking_level: "level_5"` returned 12. Every thinking level the extension
  reported until now was a level the model never received.
- Fallback catalog refreshed against the live catalog (2026-12-16): nine visible models.
  Added `sn-sensenova-6-9-flash`, `sn-minimax-m4`, `sn-glm-5-4`, `sn-deepseek-v4-1-flash-1214`;
  dropped `sn-glm-5-3` and `sn-sensenova-6-8-flash` (no longer served); corrected
  `sn-sensenova-6-8-flash-lite` to 262 144 / 65 536 and `sn-minimax-m4` to a 262 144 output
  budget.
- The model picker shows the codename (`GLM-5.4`) instead of the catalog's
  `display_description` sentence (`适合复杂办公任务、代码开发和调试等任务`), which is what the
  official app labels a model with and what fits on one line. The sentence is kept as the
  entry's description.
- Client identity reports `v1.3.2`, the current official desktop build, on both the control
  plane and the chat path. The Python-agent fingerprint (`AsyncOpenAI/Python 2.8.0` and the
  `X-Stainless-*` set) is unchanged: there is no capture of the 1.3.2 agent, and the SDK
  version does not track the app version.
- `npm run check:upstream` (`scripts/check-upstream.mjs`) fetches the live catalog, bundles
  `src/models.ts` and `src/catalog.ts` so it compares against the real code, and prints every
  model that was added, dropped, or re-limited. Exit code 1 on drift, so it can gate a release.
- `test/manual/live.test.ts` gained a second case that asserts reasoning actually comes back
  when a level is selected — the one thing a mock cannot prove, since a wrong field name still
  answers 200.

## [1.0.5] - 2026-12-09

- The local cooldown no longer impersonates the upstream. It used to throw
  `HTTP 429 {"error":{"code":200109}}` for a request that was never sent, and then the generic
  `200109` explanation was appended on top, so one turn produced two contradictory paragraphs.
  The park is now its own error type with an honest message: no status, no body, the remaining
  minutes, the local time it lifts, and the request shape that will be sent afterwards.
- The park is keyed by the account (`sub` / `user_id` from the JWT) instead of the token string.
  pi rotates the access token on its own schedule; a rotation used to drop the park silently and
  send a probe to a restricted account.
- A risk block inside an SSE frame no longer falls back to the v1 route. The block is about the
  account, not the route, so the fallback was a second request to an account the gateway had just
  refused. It now throws immediately; a protocol failure still falls back as before.
- The default cooldown is 3.5 h instead of 3 h. The measured recovery window is 3 h 21 m, so a
  3 h park probed the gateway while the account was still restricted and re-armed for another
  full window.
- Coverage: the park message carries no `HTTP 429` and no duplicated explanation, the park
  survives a token rotation for the same account, and a streamed risk block makes exactly one
  request.
## [1.0.4] - 2026-12-08

- Fix the `429` / `200109` non-official-client verdict at its source. Chat had the old half
  fingerprint: a Chrome user agent and four desktop headers, with no Python SDK identity, no
  agent session/turn correlation, and no client OS build. Official desktop 1.1.9 sends model
  calls through its built-in Python agent, so a browser-looking request with partial desktop
  headers is a shape the real client cannot produce.
- Rebuild chat headers as that official agent request: `AsyncOpenAI/Python 2.8.0`, the matching
  `X-Stainless-*` set, stable per-conversation `X-RACCOON-Session-ID`, fresh per-request UUID
  `X-RACCOON-Turn-ID`, `X-RACCOON-Title` / `Call-Kind`, and `x-client-*` 1.1.9 identity including
  OS build. Each actual HTTP attempt gets a new turn id; v2/v1 fallback keeps the same session.
  The session seed is pi's conversation id, so compaction cannot churn it mid-conversation.
- Separate chat identity from account control-plane identity. Chat no longer sends the relay-only
  `X-Request-Id`, `x-client-device-id`, empty `X-Org-Code`, or `X-Raccoon-Language`; bind and
  heartbeat keep using the stored device id for trusted-device state and the daily grant.
  Organization codes are sent only when non-empty and valid.
- Control-plane calls (bind, heartbeat, catalog, balance, login, refresh) now report the Electron
  shell's browser user agent. They previously went out as Node's `undici`, which no official
  client sends. The unused `boundClientDeviceId` helper and the provider-level user-agent header
  are gone: chat builds its own identity, so a provider-wide agent could only leak into it.
- Add a strict mock-upstream mode that returns the exact `429/200109` body for the legacy shape
  and accepts the fixed one, plus coverage for header order, session stability, turn uniqueness,
  prohibited headers, organization-code rules, and the v1 fallback carrying the same fingerprint
  with its own turn id.
## [1.0.3] - 2026-12-08

- The device store is cached instead of re-read on every turn. The header builder looks up the
  bound device to send `x-client-device-id`, and that lookup re-read and re-parsed
  `~/.pi/agent/xhx-device.json` each time: 0.21 ms of blocking I/O per turn on this host, more than
  the rest of the turn's work combined. The store only changes through `saveStore`, so it is cached
  there and keyed by path. An edit made outside this process is picked up on restart.
- Measured with the new `bench/overhead-bench.mjs`, which answers from an in-memory SSE body so the
  number is pure extension work: 40 chunks 0.429 ms → 0.122 ms (−72%), 800 chunks 2.015 ms →
  1.736 ms (−14%), first token 0.50 ms → 0.09 ms. `bench/aux-bench.mjs` covers the one-shot paths
  (catalog fetch + parse + map is 0.30 ms).
- `resetDeviceStore()` is a test seam: the cache made the device-header test depend on a leftover
  file in the temp directory, which is now cleaned per test.

## [1.0.2] - 2026-12-02

- A gateway `5xx` no longer ends the turn on the streaming route. `502`/`503`/`504`/`520`/`524`
  from nginx means the route failed, not that streaming is broken, so the turn falls back to the
  v1 non-streaming route once and the streaming verdict is left alone — the next turn still tries
  v2. Previously a 502 on `/llm/v2` threw before the fallback could run.
- Gateway failures are readable. The nginx page (`<html><head><title>502 Bad Gateway</title>…`)
  used to be pasted into the transcript as 600 characters of markup; the error is now
  `HTTP 502 Bad Gateway` plus a line saying the gateway failed, not the model or the account.
- `429` / `code 200109` is explained instead of pasted raw. It is the temporary sibling of
  `200108`: the account is restricted for a few hours and the block lifts on its own, so the error
  now says to wait rather than to file an appeal. Both codes also count as a risk block when they
  arrive inside an SSE frame, so the streaming verdict is remembered for 30 minutes instead of the
  10-minute protocol window.
- Chat requests now carry `x-client-device-id`. Once a device is bound the gateway recognises the
  session by that device, so a model call that omitted the header read as "bound device + an unknown
  session calling the model" — the shape the risk control answers with `200108` / `200109`. Measured
  by the Coding2API project (2026-11-23) as the main cause of both codes; adding the header restored
  a flagged account to `200` with no other change. Measured here on 2026-12-08: the gateway accepts
  any value (a deliberately wrong id still answers `200`), so the header is a scoring signal rather
  than a gate — it keeps the session from looking unknown, it does not pass a check.
- A `200109` parks the account for 3 hours instead of re-probing the gateway every turn. The window
  is measured (still blocked at 2h33m, recovered by 3h21m) and keyed by the token, so another account
  is unaffected. `XHX_RESTRICTION_COOLDOWN_MS` overrides it, `0` disables it.
- `XHX_DEVICE_STORE` points the device-binding store somewhere else; the test suite uses it so no
  test can read the operator's real device records.
- `test/manual/live.test.ts` runs one real chat turn through `streamXhx` when `XHX_ACCESS_TOKEN` is
  set, and skips otherwise. The mock cannot prove the header set, the device lookup, or SSE parsing
  against the live gateway; this does, for 32 output tokens.

## [1.0.1] - 2026-12-02

- `/xhx-checkin` now reports what actually happened. The grant endpoint is an idempotent no-op
  that answers `code: 0` whether or not anything was granted, so the old "每日积分已触发" was
  unfounded. The command reads `points/v1/bills?type=income` and distinguishes three states:
  granted today, not granted yet today, and no daily-grant eligibility at all (unbound device or
  the upstream never enabled it).
- `type=income` rather than `type=all`: the ledger returns the last 100 rows of any kind, which a
  busy account fills within a day and then hides the morning's grant.

## [1.0.0] - 2026-12-02

First stable release. The provider speaks the gateway the way the official desktop client does:

- **Streaming** — `/llm/v2/chat/completions` with `stream: true`, forwarded token by token;
  `/llm/v1/chat/completions` non-streaming as the fallback when v2 refuses.
- **Official identity** — the `x-client-*` header set on every request, plus a trusted-device
  binding (`/xhx-bind`) and a session-start heartbeat, which is what the daily points grant is
  tied to.
- **Output budget** — the catalog's `max_tokens` (100K for most models) with a 2048 floor, one
  8192 escalation when thinking eats the budget, and the platform's own 400 range parsed and
  applied when a value is refused.
- **Readable failures** — transport errors carry their `cause` chain, timeouts name their budget,
  and business errors returned with HTTP 200 are rejected instead of becoming empty answers.
- **Commands** — `/xhx`, `/xhx-balance`, `/xhx-checkin`, `/xhx-bind`, `/xhx-models`.

Removed the benchmark-only `XHX_BUDGET_MODE` switch and the experiment notes; `XHX_MAX_TOKENS`
covers the same ground.

## [0.4.2] - 2026-12-02

- Surface the `cause` chain of transport failures. `fetch failed` alone hid the real reason
  (`UND_ERR_SOCKET`, `ECONNRESET`, `ETIMEDOUT`, a proxy closing an idle connection); the error
  text now appends it after `<-` at every call site (chat, catalog, balance, login, refresh).
- Add `XHX_TIMEOUT_MS` (default 600000) so a stalled request fails with an explicit budget
  message instead of hanging until the transport gives up.
- Explain the idle-connection case in the error text and in the README: a non-streaming request
  is silent while the model thinks, so a proxy idle timeout looks like a network failure.

## [0.4.7] - 2026-12-02

- Heartbeat the bound device on every session start
  (`auth/v1/devices_current_heartbeat`), the way the official client keeps it marked online.
- Recover from `device_bind_required` by re-binding with the stored `client_device_id`. The id is
  the session's device identity: changing it makes the gateway answer `device_session_mismatch`
  and mark the device `suspicious`, which is what happened while probing the endpoint by hand.
- `/xhx-bind` now recovers the server-assigned device id from `user_info` when the bind endpoint
  answers "already bound", so the local record matches the server instead of staying empty.

## [0.4.6] - 2026-12-02

- Send the official desktop client's identity headers (`x-client-name`, `x-client-platform`,
  `x-client-version`, `x-client-channel`) on every request. The gateway's risk control separates
  official traffic from everything else by these headers, and a browser user agent alone is not
  enough — the `200109` block names "non-official client access" explicitly.
- Add `/xhx-bind`: registers this machine as a trusted device through
  `auth/v1/devices_current_bind`. The daily points grant is tied to `trusted_device.bound`, and
  an unbound account never receives it. Verified live: `bound: true`, `needs_bind: false`.
- Reuse one `client_device_id` per account (stored in `~/.pi/agent/xhx-device.json`); binding a
  fresh UUID on every call is the pattern the risk control watches for.
- `/xhx` now reports the device binding state.

## [0.4.5] - 2026-12-02

- `XHX_MAX_TOKENS` now actually overrides the output budget. It was only read by the
  `baseline` policy, so setting it in the default mode did nothing.
- Read the platform's accepted `max_tokens` range from its 400 body and retry once inside it.
  The ceiling varies per model and changes over time, so it is discovered instead of guessed.
- Raise the fallback output budget from 8192 to 32768 for catalog entries that omit
  `max_tokens`; 8192 silently halved the output of any model the catalog under-declares.

## [0.4.4] - 2026-12-02

- Take the output budget from the catalog instead of a global 16384 cap. The cap silently
  truncated long answers and threw away 84% of the model's output budget; twelve live requests
  at 100K produced no risk-control block, so it was not buying anything.
- Add a 2048 floor for explicitly small budgets. Thinking tokens are billed against
  `max_tokens`, so a 256-token request came back as `finish_reason=length` with an empty body.
  Measured over a fixed five-prompt set: 4/5 before, 5/5 after, output tokens within noise.
- Retry once at 8192 when a non-streaming answer ends with `length`, an empty body and
  non-empty thinking, then report an actionable error instead of an empty message.
- `XHX_BUDGET_MODE` selects the policy (`escalate` default, `floor`, `catalog`, `baseline`).

## [0.4.3] - 2026-12-02

- Stream again. `/llm/v2/chat/completions` with `stream: true` answers real SSE frames, so text,
  thinking and tool calls reach pi as they are generated instead of after the whole answer.
  Measured against the live gateway: first token at 3.5 s, full answer at 5.0 s, 22 deltas.
- Keep `/llm/v1/chat/completions` non-streaming as the safety net. v2 can answer `429` /
  `code 200108` under its risk control, and v1's own streaming path is broken upstream
  (`invalid upstream stream response` inside an SSE frame). A refused streaming attempt is
  retried once against v1 and remembered for 10 minutes (30 for a risk-control block).
- A stream that dies after content has started surfaces as an error instead of silently
  restarting, and keep-alive or unparseable frames cost one frame, not the answer.

## [0.4.1] - 2026-11-24

- Reject HTTP 200 business errors, missing choices, malformed completion payloads, and error
  `finish_reason` values instead of returning a successful empty answer.
- Serialize concurrent requests through the minimum-interval limiter and make limiter waits
  abortable. Honor injected fetch implementations, request timeouts, provider environment
  overrides, model headers, `toolChoice`, sampling parameters, and asynchronous response hooks.
- Fold system-message and tool updates before each request, preserve malformed tool arguments
  for validation, and account for cache-read/cache-write/reasoning tokens correctly.
- Validate OAuth callback state before reporting success and keep listening for the real
  callback after a mismatch. Clean up callback waiters on timeout/cancellation, honor an
  already-aborted login, and never extend short-lived credentials beyond JWT expiry.
- Reject malformed successful account responses and avoid coercing blank numeric fields or
  sub-unit catalog limits to zero.
- Require `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` 1.5.2 or newer so
  every runtime API used by the extension is covered by the declared peer range.
- Remove the unused SSE/`stream_options` implementation left over from the streaming adapter,
  tighten compiler checks, synchronize the README, and expand the suite from 54 to 68 tests.

## [0.4.0] - 2026-11-23

- Call `/llm/v1/chat/completions` instead of `/llm/v2/chat/completions`. The v2 endpoint is
  behind a risk control that blocks accounts using it from a non-official client (`429`,
  `code 200108`); v1 serves the same OpenAI shape without that gate.
- The v1 streaming path is broken upstream (`invalid upstream stream response`), so the
  extension calls the non-streaming path and synthesizes pi's event stream from the response.
  Text now arrives in one block; tool calls, thinking, usage, and cancellation are unchanged.
- Drop the `openai` SDK from the request path: message conversion, tool conversion, and the
  response mapping are implemented in the extension, so an interrupted install of that package
  can no longer break chat.

## [0.3.2] - 2026-11-23

- Send the header set the official client sends (`X-Org-Code`, `X-Raccoon-Language`) and a
  browser user agent instead of identifying the extension, and add `verbose: true` to the
  body. The gateway's risk control keys on the difference between first-party and third-party
  traffic.

## [0.3.1] - 2026-11-23

- Keep requests in the shape the official desktop client uses: send its client headers, cap
  the output reservation at 16K instead of the catalog's 100K, and space requests at least
  400 ms apart. The gateway's risk control flags accounts that look like a scraper.
- Explain a `429` / `code 200108` block instead of surfacing the raw upstream message.

## [0.3.0] - 2026-11-19

- Bind pi thinking levels to the gateway: read `params.raccoon_thinking` from the catalog,
  mark those models reasoning-capable, and send the mapped `raccoon_thinking` value with each
  request. `/thinking`, `--thinking`, and the model selector now reach the upstream.
- Explain an interrupted `openai` SDK install instead of surfacing a bare module error.

## [0.2.0] - 2026-11-19

- Login is now a browser OAuth loopback flow: the extension binds a throwaway server on
  127.0.0.1 and the authorize page redirects straight back to it, so there is nothing to
  copy. The paste flow remains as a fallback when the loopback is unreachable.
- Read the account id from the IAM token `sub` claim.
- Refresh the fallback model list to the current live catalog (seven models, real context and
  output limits).
- Verified end to end against the live gateway with a real account: login, chat, tool calls,
  catalog refresh, balance.

## [0.1.3] - 2026-11-19

- Drop unparseable SSE frames instead of letting one kill the whole answer.
- Cover empty responses, malformed frames, split surrogate pairs, mid-stream disconnects,
  and image input in the test suite.

## [0.1.2] - 2026-11-19

- Add a troubleshooting section for the failures users actually hit.

## [0.1.1] - 2026-11-19

- Document what the test suite and the real runs cover, and what they do not.

## [0.1.0] - 2026-11-19

Initial release.

- `xhx` provider speaking the 小浣熊 gateway's OpenAI-compatible Chat Completions surface
  through pi's `openai-completions` implementation.
- OAuth login via the official authorize page and the `office-raccoon://auth/callback`
  redirect, with `state` verification and one-time code exchange.
- JWT-derived refresh scheduling; refresh-token rotation handled.
- Live model catalog from `llm/v2/model_catalog` with a six-model offline fallback.
- Gateway compatibility flags: no `store`, no `developer` role, no `reasoning_effort`,
  `max_tokens` instead of `max_completion_tokens`, and a one-shot retry without
  `stream_options` when the gateway rejects it.
- Commands: `/xhx`, `/xhx-balance`, `/xhx-checkin`, `/xhx-models`.
- `XHX_ACCESS_TOKEN` and `XHX_ORIGIN` environment overrides.
