# AGENTS.md

This package is a Pi provider that registers `grok-build`, lists models with `Cursor.models.list`, and streams a local `Agent.send` for the session.

## Layout

- `src/index.ts` — provider registration, Pi wiring, tool schema translation
- `src/provider.ts` — the provider surface Pi calls
- `src/session.ts` — the turn state machine: agent reuse, transcript building, tool parking and delivery, steer, deadlines
- `src/models.ts` — model table, catalog parameters, saved-list fallback
- `src/model-cache.ts` — the saved model list per API key
- `src/prompt.ts` — the transcript sent to a fresh agent
- `src/isolate/` — the child isolate protocol, host, and supervisor
- `src/side-stream.ts` — one-off streams outside the session
- `src/usage.ts` — usage arithmetic and cost reconciliation
- `src/output.ts`, `src/turn-trace.ts`, `src/tool-args-debug.ts`, `src/temp-paths.ts` — output muting and secret scrubbing, debug logs, temp path ownership
- `src/api-key.ts` — API key resolution

## Checks

Tests live in `test/*.test.ts`. `npm test`, `npm run typecheck`, `npm run check:biome`, `npm run build`, `npm run check:contract`. Biome formats at 100 columns and lints; `npm run format` fixes formatting.
