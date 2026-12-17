# Ideas backlog

Deferred, not yet tried. Prune when tried or stale.

- **`Accept-Encoding`.** undici sends `gzip, deflate`. The 1.3.2 client's own
  transport is the AI SDK over `fetch`, so it inherits the same default; nothing
  to change unless a capture shows otherwise.
- **Expired holds.** In a long-running process, measure whether entries for accounts that
  never return keep other accounts off the empty-map fast path. If material, prune expired
  entries on the next refusal rather than scanning the map on every healthy turn.
- **Per-event `JSON.parse`** dominates long answers (0.67 µs of 1.95 µs/frame).
  A hand-rolled scanner for the three fields we read would be faster but is a
  large correctness surface for a cost that only shows at 800+ chunks.
- **`refreshModels`** (catalog fetch + parse + map) is 0.31 ms against a local
  mock — one-shot per session, not worth optimising.
- **`sn-minimax-m4` tool-call id strictness.** `rsfree/xhx2api` measured six `2013`
  variants for mismatched `tool_calls[].id` / `tool_call_id`. pi emits paired ids, so
  it has not been observed here; a `2013` on a tool turn would point at the transcript
  rather than the transport. Worth a probe only if one shows up.
- **The invisible `raccoon-*` routing aliases.** The catalog carries three
  `visible: false` entries (`raccoon-090dd3`, `raccoon-19b265`, `raccoon-405a1c`) and
  `default_models.chat = raccoon-090dd3` — the app's "auto" routing. Exposing one as an
  `auto` model would match what the official client defaults to, but nothing documents
  how the router picks, and a wrong pick is invisible to the user.
- **`X-Client-Page` on the chat path.** The main-process builder
  (`build/electron/main/api/requestHeaders.js`) defaults it to `background`, but its only
  caller is `safetyReview.js`; whether the chat call attaches it at all is still unproven.
  `docs/fingerprint.json` marks it `inferred` and the verifier asserts it is absent.
