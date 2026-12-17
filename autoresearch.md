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

`./autoresearch.checks.sh` — `tsc --noEmit`, Vitest and the desktop 1.3.3 request-shape check.

## What the benchmark measures

`bench/overhead-bench.mjs` injects a `fetch` with in-memory SSE frames. The timer includes
encoding those frames and creating the web stream, alongside extension and pi work. The fixture
still seeds a device store and a JWT-shaped token for comparability; the 1.3.3 chat header
builder no longer consults the device store.

The default workload uses 40 content deltas (6.5 KB, 44 pi events) and 20 user/assistant pairs
plus a final question. `--mode socket` uses a local HTTP server and the Node transport.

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

### 2026-12-17: Request-path and stream-loop cost

Profiled the turn with `--cpu-prof` and priced each piece with `bench/micro.mjs`. A turn was ~100 us;
the breakdown is `JSON.parse` 32 us, transport reads 28 us (stub) / 20 us (socket), event pushes
7.7 us, `TextDecoder` 6.3 us, `JSON.stringify` 4.2 us.

| Change | Effect |
| --- | --- |
| `responseLines`: offset scan, one slice per chunk, no regex | −6% at 800 chunks |
| `toOpenAIMessages`: one pass instead of three filter/map/join chains | −1.7% |
| `resolveOrigin` once per turn instead of twice | −0.3% |
| `line.slice(5).trim()` → code-unit check | −0.1% |
| Explicit `onResponse` guard | Avoids awaiting `undefined`; the previous optional call already skipped header conversion. |
| `GatewayResponse` + Node stream instead of `Readable.toWeb` | −8 us in production |

Same-host interleaved A/B, 800 turns per run:

| SSE chunks | HEAD `2a4a97f` | after |
| --- | ---: | ---: |
| 40 | 0.103–0.110 ms | 0.097–0.101 ms |
| 800 | 1.657–1.746 ms | 1.596–1.648 ms |

The stub benchmark injects a web `Response`, so it measures the web-stream read path; production
uses `officialFetch`, which hands over the socket. `--mode socket` and `bench/micro.mjs` cover that
side, and the stub number is the conservative one.

### Dead ends

- **A hand-written JSON frame reader.** `JSON.parse` is 32 us of the turn — a third of it — so a
  reader that materializes only `id`, `model`, `usage` and `choices[0]` looked like the big win. It
  is not: measured at 40.6 us against `JSON.parse`'s 34.1 us on the same 42 frames. V8's parser is
  native and the object graph is not what costs. The prototype is gone; this is the measurement.
- **`Buffer.toString` instead of `TextDecoder`.** 3.8 us against 6.3 us, but it corrupts a UTF-8
  sequence split across chunks, and the tail handling costs more than the 2.5 us it saves.
- **`for await` over a web `ReadableStream`.** 12% slower per chunk than `getReader().read()` at 800
  chunks. The loop branches: reader for web, `for await` for Node.
- **`Readable.toWeb` on the socket.** 31.2 us against 19.8 us for the Node stream directly. That is
  why `officialFetch` returns a `GatewayResponse` carrying the socket.

### 2026-12-17: pi 1.5.2 stream delivery and desktop 1.3.3 compatibility

Ten runs in this pass (harness #3–12): a new baseline at `7bf9637`, six retained changes
through `ed53d41`, three discarded candidates. Each ran the unchanged 1,500-turn benchmark
and passed the repository checks. The official reference is `docs/fingerprint.json`, derived
from desktop 1.3.3. No remote gateway was used in this pass.

Final interleaved A/B/B/A on Node 24.21.0. Each cell gives both runs in chronological order,
in milliseconds. No failed turns. The stub used 500 × 3 turns for 40 chunks and 260 × 2 for
800 chunks, after 100 warmups; loopback used 110 × 2 after 30 warmups.

| Workload | A min | B min | A median | B median |
| --- | ---: | ---: | ---: | ---: |
| Stub, 40 | 0.098 / 0.099 | 0.094 / 0.097 | 0.148 / 0.131 | 0.146 / 0.148 |
| Stub, 800 | 1.710 / 1.667 | 1.481 / 1.611 | 2.428 / 2.394 | 2.295 / 2.320 |
| Loopback, 40 | 2.907 / 2.520 | 2.777 / 1.934 | 4.100 / 3.763 | 3.813 / 2.918 |

The default minimum is within noise. Its p95 was 0.251 / 0.266 ms on A and 0.301 / 0.264
on B. Long streams showed lower minima and medians; loopback varied too much for an estimate.

The scanner visits complete lines without an async generator and scans only new input for a
split line. One yield after the first usable delta prevents a large packet starving pi. An
independent in-memory comparison used pre-encoded Chinese text, CRLF, and assertions on final
text, hook invocations and event counts. These are medians in microseconds, not `turn_ms`:

| Input | A total → B total | A first delta → B first delta |
| --- | ---: | ---: |
| 400 deltas, one read | 785 → 642 | 76 → 69 |
| 400 deltas, six reads | 779 → 635 | 55 → 53 |
| 180 deltas, Node stream | 446 → 351 | 63 → 51 |
| 46 KB including one long line, 205 reads | 757 → 280 | 66 → 42 |
| 127 deltas, synchronous observer | 349 → 316 | 46 → 43 |
| 127 deltas, asynchronous observer | 374 → 332 | 50 → 45 |

Pi integration: stable block indexes across interleaved deltas, reuse of the folded tool set,
ordered async observers, and cancellation of unread bodies if a response observer fails. The
interleaving regression previously routed the first tool's arguments into the second tool.

Discarded: switching decoder modes at LF boundaries, replacing the initial yield with
`process.nextTick`, and skipping runs of LF separators. None won consistently across packet
layouts. The fastest individual discarded run (0.087 ms) was not used as the final result.
