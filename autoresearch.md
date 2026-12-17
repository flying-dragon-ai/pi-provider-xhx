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

### Results

| Experiment | turn_ms (40 chunks) | Verdict |
| --- | --- | --- |
| baseline | 0.429 ms | — |
| cache the parsed device store | **0.122 ms** | keep (−72%) |
| memoise `storePath()` + hoist `resolveOrigin` | 0.109 ms | reverted — sub-resolution, adds state for nothing |
| SSE async generator → callback | 0.110 ms | reverted — no difference at 800 chunks |
| official 1.1.9 chat fingerprint (correctness fix) | 0.107–0.113 ms | keep — see below |

**The 0.108 ms baseline was a lucky machine state, not a faster code path.** A
same-machine A/B (stash the change, rebuild HEAD, run the same bench) measured
HEAD at 0.117 ms while the new code measured 0.111–0.115 ms. Treat any single
run within ±10% of the best as noise and A/B before calling a regression.

`chatHeaders` costs 1.97 µs/call in isolation (measured over 200k calls), i.e.
under 2% of a turn. The session digest is memoised for short seeds; a seed that
is a whole first user message is hashed directly so the cache stays bounded.

Long-answer case (800 chunks): 2.015 ms → 1.736 ms (−14%). The fixed per-turn
cost is what the cache removed; the per-event cost dominates a long answer and
is mostly `JSON.parse` (0.67 µs of the 1.95 µs per frame), which is inherent.

### Dead ends

- **`statSync` mtime guard** — same 0.21 ms syscall cost as `readFileSync` on
  this host, so it would not have helped.
- **Async generator → callback** — the micro-bench claimed 0.18 µs/frame, the
  real loop showed no difference at 800 chunks. V8 optimises the generator well;
  the micro-bench measured a simpler generator than the real one.
- **`/\r$/` regex → charCode check** — 0.023 µs/frame, below resolution.
- **`AbortSignal.timeout` accumulation** — checked with
  `process.getActiveResourcesInfo()`: 200 turns leave 0 live timers. Not a leak.

### Remaining

- Per-event cost is dominated by `JSON.parse`, which cannot be avoided.
- The 400 ms `XHX_MIN_INTERVAL_MS` throttle is deliberate risk-control spacing,
  not a performance bug; it only bites on back-to-back requests (the v1
  fallback).
- `refreshModels` (catalog fetch + parse + map) is 0.31 ms against a local mock —
  one-shot per session, not worth optimising.

### 2026-12-17: Account-refusal correctness

Structured account refusals now end the turn instead of triggering a route fallback. A
confirmed `200109` also stops requests that were prepared but not yet sent. Offline regression
tests cover HTTP/SSE refusals and the dispatch race. The benchmark and throttle were unchanged.

Same-host A/B against `56e59b5`, 1,500 measured turns per run, no socket:

| SSE chunks | Baseline `turn_ms` | Fix `turn_ms` | Failures |
| --- | ---: | ---: | ---: |
| 40 (A/B then B/A) | 0.106–0.107 ms | 0.103–0.105 ms | 0 |
| 800 (B/A) | 1.557 ms | 1.581 ms | 0 |

These differences are within the observed noise floor. This is a correctness fix, not a claimed
speedup.

### 2026-12-17: Shared account hold

After a simulated chat refusal, invoking eight background and account operations made eight
additional fetches at `dc67794` and zero at `f7c8de0`. A streamed refusal on an HTTP error
also sets the hold before reader cancellation. The hold is process-local.

The unchanged 1,500-turn in-memory benchmark measured `turn_ms` minima of 0.107 ms and
0.102 ms respectively, with zero failures in both runs. The difference is within noise.
Both builds passed the repository checks.

### 2026-12-17: Desktop 1.3.3 fingerprint

The disguise was rebuilt against the 1.3.3 installer rather than the 1.3.2 capture. The chat path now
uses `node:https` with the two headers `startHostedModelRelay` sends, the catalog and device paths
were cut back to what the bundle's own request builders send, and `verify-fingerprint.mjs` became a
full-shape check over all three requests.

This is a correctness change, not a speedup. The benchmark injects its own `fetch`, so it never
touches `officialFetch`, and `XHX_MIN_INTERVAL_MS=0` disables the jitter:

| Run | `turn_ms` | Failures |
| --- | ---: | ---: |
| before (HEAD `f0a37fc`) | 0.102–0.107 ms | 0 |
| after | 0.103 ms | 0 |

Within the noise floor. `tsc --noEmit`, the full vitest suite and the fingerprint check all pass.
