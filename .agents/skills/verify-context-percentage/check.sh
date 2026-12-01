#!/bin/sh
set -eu
cd "$(CDPATH= cd -- "$(dirname "$0")/../../.." && pwd)"
exec node ./node_modules/vitest/vitest.mjs run --config .agents/skills/verify-context-percentage/vitest.config.ts
