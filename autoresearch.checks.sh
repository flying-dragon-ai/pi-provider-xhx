#!/bin/bash
# Correctness gate: types, the full mock-gateway suite, and the one-to-one
# fingerprint check against the official client. Output is trimmed to the tail
# so a failure is readable and a pass is quiet.
set -euo pipefail
cd "$(dirname "$0")"

npx tsc --noEmit 2>&1 | tail -20
npx vitest run --reporter=dot 2>&1 | tail -25
node scripts/verify-fingerprint.mjs 2>&1 | tail -6
