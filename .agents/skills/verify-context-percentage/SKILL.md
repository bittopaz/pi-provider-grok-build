---
name: verify-context-percentage
description: "Check that Pi's context percentage stays the latest model call divided by the published window, so a turn with several calls cannot auto-compact while that latest call is still short of the window. Use when editing applyModelCalls, totalTokens, CONTEXT_WINDOWS, or the context window a listed model publishes."
---

# Context percentage

Pi auto-compacts from the context percentage. That percentage is `totalTokens` on the assistant message divided by the window `src/grok-build-models.ts` publishes. `totalTokens` stays the latest model call's `inputTokens` plus `outputTokens`, so several calls in one turn cannot fill the window while that latest call is still short of it.

The harm is a compact that throws away the conversation while the latest call still fits.

No verifier runs on this TypeScript. The check drives the real `streamGrokBuild` path with generated calls. A hand model of `applyModelCalls` would not see a rewrite of that function.

## When a change touches this

Run the check when a change edits any of these:

- `applyModelCalls` or `splitModelCall` in `src/grok-build-session.ts`
- `CONTEXT_WINDOWS`, `FALLBACK_CONTEXT_WINDOW`, `catalogModel`, or `grokBuildModelFromListItem` in `src/grok-build-models.ts`

Leave it alone for tool delivery, steer, and cost. Those do not set the context percentage.

## Run

From the repo root:

```sh
.agents/skills/verify-context-percentage/check.sh
```

The command runs `percentage.test.ts` through this repo's Vitest. A pass means every generated turn reported the latest call, and every id in `CONTEXT_WINDOWS` is the window `grokBuildModelFromListItem` publishes. An id missing from that table publishes `FALLBACK_CONTEXT_WINDOW` (128000).

## What a failure means

The failure names the model, the published window, the latest call, and the total Pi would read. Replay that turn: each call is one `model-call-completed` update, then the run finishes.

- The message says Pi would compact while the latest call is still short of the window, and those calls can arrive. That is a bug in the percentage. Do not change the property so the sum passes, and do not change product code unless the user asks.
- The message says the percentage and the latest call are not the same figure. Read `applyModelCalls`. If it still writes the latest call's `inputTokens + outputTokens` and the test's latest figure is something else, the test is wrong. Fix the test. If the assignment changed, the code broke the property.
- A listed window disagrees with `CONTEXT_WINDOWS`. Read `catalogModel`. If the parser no longer matches the table's text, fix the parser. If the function publishes a different number, that is a bug: Pi would divide by a window the file does not publish.

## Updating the check

Keep the calls on the real `streamGrokBuild` path. Add a shape that sums past the window while the latest call stays under it whenever you change the generator. A sweep that never builds that shape cannot catch the old bug.

The generator is seeded with `20261201`. It builds the fixed shapes in `boundaries` plus 40 random turns for each published window. Random turns have 1 to 6 calls. Move the sync commit below only after `check.sh` passes on the code at that commit.

## Coverage

Sync commit: `425c21590d3a468e96e9c372dbb552faa264bc02`

| Check | Code |
| --- | --- |
| Listed window | `CONTEXT_WINDOWS`, `FALLBACK_CONTEXT_WINDOW`, `catalogModel`, `grokBuildModelFromListItem` |
| Percentage | `applyModelCalls` writing `usage.totalTokens` from the last `model-call-completed` usage |

## Bounds and assumptions

Pi computes the percentage as `totalTokens / contextWindow` on the assistant message. This package does not compact. The line in the check is that published window. Because the reported figure equals the latest call, a lower threshold Pi might use cannot be crossed while the latest call is under it either.

The latest call's tokens are its `inputTokens` plus `outputTokens`. Cache tokens stay inside `inputTokens` as the SDK reports them. `reasoningTokens` are not added again.

A pass covers the seeded turns above, not every token count. Usage that arrives only on `run.wait()`'s result is not copied into `totalTokens`. A tool step closed before the run finishes still carries the initial `totalTokens` of 0 until the finishing reply, which reports an empty window. The check does not prove that a published window matches the vendor's real limit.

After a change in the covered code that this check did not rerun, use `/maintain-formal-verification-skill`.
