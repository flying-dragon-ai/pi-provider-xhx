#!/bin/bash
# Build, then measure the extension's own per-turn cost against an in-memory SSE
# body. The build is part of the measurement: the bench imports dist/index.js,
# so a stale bundle would report the previous code's numbers.
set -euo pipefail
cd "$(dirname "$0")"

npm run build >/dev/null 2>&1
node bench/overhead-bench.mjs --turns 500 --rounds 3 --warmup 100
