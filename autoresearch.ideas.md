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
