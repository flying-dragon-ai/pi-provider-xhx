# Ideas backlog

Deferred, not yet tried. Prune when tried or stale.

- **`X-RACCOON-Title` is a constant (`codex`).** The official desktop app probably
  sends a conversation title instead. No capture evidence either way, and the
  Agent2API note forbids deriving it from the user message. Revisit only with a
  real capture of the 1.1.9 agent.
- **`verbose: true` in the body.** Carried over from the web-client mimicry in
  0.3.2. The Python agent may not send it. Removing it is a behaviour change with
  no evidence behind it, so it stays until a capture settles it.
- **`Accept-Encoding`.** undici sends `gzip, deflate`; httpx sends
  `gzip, deflate, br, zstd`. Weak signal, not in the documented header set.
  Only worth doing alongside a real capture.
- **Per-event `JSON.parse`** dominates long answers (0.67 µs of 1.95 µs/frame).
  A hand-rolled scanner for the three fields we read would be faster but is a
  large correctness surface for a cost that only shows at 800+ chunks.
- **`refreshModels`** (catalog fetch + parse + map) is 0.31 ms against a local
  mock — one-shot per session, not worth optimising.
- **The 1.3.2 Python-agent fingerprint.** The app version is now `v1.3.2`, but the
  agent's SDK version is still `AsyncOpenAI/Python 2.8.0` from the 1.1.9 capture.
  No capture of the 1.3.2 agent exists, and the SDK version does not track the app
  version, so guessing a new one would be inventing a fingerprint. Revisit only with
  a real capture of the 1.3.2 `box-agent-acp` process.
- **`sn-minimax-m4` tool-call id strictness.** `rsfree/xhx2api` measured six `2013`
  variants for mismatched `tool_calls[].id` / `tool_call_id`. pi emits paired ids, so
  it has not been observed here; a `2013` on a tool turn would point at the transcript
  rather than the transport. Worth a probe only if one shows up.
- **The invisible `raccoon-*` routing aliases.** The catalog carries three
  `visible: false` entries (`raccoon-090dd3`, `raccoon-19b265`, `raccoon-405a1c`) and
  `default_models.chat = raccoon-090dd3` — the app's "auto" routing. Exposing one as an
  `auto` model would match what the official client defaults to, but nothing documents
  how the router picks, and a wrong pick is invisible to the user.
- **`X-Client-Page: local-agent`.** The 1.3.2 desktop identifies its local agent as
  `raccoon-work` / `desktop-macos` on the activity endpoints. This extension never calls
  those endpoints, so the identity is unused; it matters only if the activity path is
  ever implemented.
