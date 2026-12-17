# Ideas backlog

Deferred, not yet tried. Prune when tried or stale.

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
- **The chat body is the agent's, not the app's.** `startHostedModelRelay` forwards the
  ACP runtime's body verbatim, so the official body shape is whatever `box-agent-acp`
  emits — system prompt, tool schema, sampling fields included. The extension builds its
  own body. A body-level divergence has not been observed, and capturing the agent's
  body would mean running the runtime; worth doing only if a request is ever rejected
  for a reason the headers do not explain.
- **`X-Org-Code` on the chat path.** The official chat request never carries it, so the
  extension does not either. If an office account ever needs it for billing, that is a
  deliberate divergence to weigh against the fingerprint, not a bug to fix quietly.
- **`client_device_id_source`.** The bundle sends `unknown` and so does the extension.
  Whether the gateway distinguishes `unknown` from `generated` is unmeasured; changing
  it would be a coin flip.
- **`AbortSignal.timeout` costs 1.0 us per turn.** A manual `AbortController` plus a
  `setTimeout` that is cleared when the body finishes would be cheaper and would stop
  leaving a 600 s timer behind per turn. It needs the cleanup threaded through
  `runStreaming` and `runNonStreaming`, which is more surface than the 1% is worth
  until something else touches that code.
- **`JSON.parse` is a third of the turn and cannot be beaten from JavaScript.** Measured,
  not assumed — see the dead ends in `autoresearch.md`. Only a change to the frame count
  or the frame size would move it.
