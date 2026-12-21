# AGENTS.md

This file is the contract for changes to this package: a Pi provider that registers `grok-build`, lists models with `Cursor.models.list`, and streams a local `Agent.send` for the session.

## Where the behavior lives

The test suite is the behavioral contract. Test names in `test/*.test.ts` state the invariants; run `npm test`, `npm run typecheck`, and `npm run build` before handing off. `npm run check:contract` runs the deeper contract checks under `.agents/skills/*/` (Vitest bounds and TLA+ models). CI runs all of these on every push.

`@cursor/sdk` is 1.6.0. Read the installed types in `node_modules/@cursor/sdk` before changing `Agent.create`, `agent.send`, `tools`, or `Cursor.models.list`.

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
- `src/tool-result.ts`, `src/output.ts`, `src/turn-trace.ts`, `src/tool-args-debug.ts`, `src/temp-paths.ts` — tool-result shortening, output muting and secret scrubbing, debug logs, temp path ownership
- `src/api-key.ts` — API key resolution

## Live proof

When the user reports abnormal behavior and asks why or asks for a fix, follow `.agents/skills/reproduce-and-fix/SKILL.md`: answer the cause first, show the bug live before any edit, fix in a worktree, then verify with the same prompts.

User-facing provider behavior is verified by the drive skill in `.agents/skills/verify/`: run `verify.sh prepare` and `verify.sh doctor`, then drive the feature file for the behavior you changed.

A behavior change the types and tests do not settle needs one real Grok Build call. Keep that call under $5, use a short prompt, read `usage.cost.total`, and do not send a second prompt if the first already reached the cap.

## Changelog

Record a change in `CHANGELOG.md` only when a person using the provider can observe it. The heading and section format is enforced by `test/changelog.test.ts`.
