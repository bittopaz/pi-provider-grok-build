#!/bin/sh
# Runs every contract check this repo owns outside the main Vitest suite:
# footer-cost, verify-context-percentage, verify-turn-cost (Vitest bounds), and
# whole-message, same-step-tools, verify-turn-progress (TLA+ models, need Java 11+).
set -eu
cd "$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"

for skill in footer-cost verify-context-percentage verify-turn-cost whole-message same-step-tools verify-turn-progress; do
	echo "== $skill"
	.agents/skills/$skill/check.sh
done

echo "== temp-prefix-ownership"
violations=$(grep -rln -- "pi-grok-build-" src/ | grep -v "^src/temp-paths.ts$" || true)
if [ -n "$violations" ]; then
	echo "the pi-grok-build- prefix belongs to src/temp-paths.ts; import GROK_BUILD_TEMP_PREFIX instead:" >&2
	echo "$violations" >&2
	exit 1
fi
