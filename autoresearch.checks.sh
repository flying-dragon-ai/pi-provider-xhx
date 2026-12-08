#!/bin/bash
# Correctness gate: types and the full mock-gateway suite. Output is trimmed to
# the tail so a failure is readable and a pass is quiet.
set -euo pipefail
cd "$(dirname "$0")"

npx tsc --noEmit 2>&1 | tail -20
npx vitest run --reporter=dot 2>&1 | tail -25
