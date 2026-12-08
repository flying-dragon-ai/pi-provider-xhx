# Autoresearch: pi-provider-xhx extension overhead

## Objective

Reduce the per-turn cost this extension adds on top of the upstream gateway.
The gateway's own latency (network + model) dominates wall time and cannot be
optimised here; what can be optimised is everything the extension does around
it: header construction, transcript conversion, body serialisation, SSE
parsing, event emission, and any blocking I/O on the request path.

## Metrics

- **Primary**: `turn_ms` (ms, lower is better) — the **minimum** observed
  `streamSimple` call-to-`done` time over 1500 turns (500 × 3 rounds), measured
  against an in-memory SSE body with no socket. Minimum, not median: this host
  is noisy (median spread ±40% between runs, minimum spread ±4%), and the
  minimum is the closest estimate of the true cost.
- **Secondary**: `first_token_ms`, `turn_ms_median`, `turn_ms_p95`,
  `events_per_sec`, `rss_mb`, `failures`.
- **Target**: none — keep going while there is real work left.

## How to Run

`./autoresearch.sh` — builds `dist/`, then runs `bench/overhead-bench.mjs` and
prints `METRIC name=value` lines.

`./autoresearch.checks.sh` — `tsc --noEmit` plus the full vitest suite.

## What the benchmark measures

`bench/overhead-bench.mjs` injects a `fetch` that returns a pre-built SSE body
from memory, so the measured time is 100% extension work. It seeds a device
store and uses a JWT-shaped token, because the header builder reads the account
id out of the token to look up the bound device — with a plain string that path
is skipped and the bench measures a cheaper turn than production runs.

Workload: 40 SSE chunks (6.5 KB, 44 events), a 20-message transcript, one turn
per iteration.

## Files in Scope

- `src/stream.ts` — request path, SSE parsing, event emission (the hot path)
- `src/device.ts` — device store reads on the request path
- `src/catalog.ts`, `src/api.ts` — auxiliary paths (one-shot, not hot)
- `bench/overhead-bench.mjs` — the measurement itself

## Off Limits

- Wire format, header names/values, endpoint paths, auth flow, device-binding
  behaviour, SSE semantics, error classification, public API.
- `XHX_MIN_INTERVAL_MS` default (400 ms) — deliberate risk-control spacing, not
  a performance bug. The bench sets it to 0 so it does not mask other costs.
- No new dependencies.

## Constraints

- `tsc --noEmit` clean, full vitest suite green after every kept change.
- No behaviour change: same requests on the wire, same events to pi.

## What's Been Tried

- **Baseline (2026-12-08)**: `turn_ms` min 0.359 ms, median 0.485–0.701 ms,
  first token 0.10–0.68 ms depending on token shape.
- **Measured, not a bottleneck**: SSE parsing scales sub-linearly
  (40 chunks → 0.20 ms, 2000 chunks → 5.3 ms, 50× the chunks for 26× the time);
  transcript conversion is ~0.8 µs per message (400 pairs → +0.66 ms).
- **Found**: `clientHeaders` → `boundClientDeviceId` → `loadStore` does a
  synchronous `readFileSync` + `JSON.parse` of `~/.pi/agent/xhx-device.json` on
  **every turn**. Measured 0.21 ms per call in isolation; the bench shows the
  JWT+device path adding ~0.39 ms to a turn whose remaining cost is ~0.19 ms.
  `statSync` costs the same as `readFileSync` on this host (0.21 ms), so an
  mtime guard buys nothing — the fix is an in-memory cache invalidated on write.
