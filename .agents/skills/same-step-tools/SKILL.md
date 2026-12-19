---
name: same-step-tools
description: "Prove that a custom tool call starting while a Grok Build model step is open is delivered with that step, not rejected as late. Use when editing scheduleFlush, step-started, step-completed, or the closed-sink path in customTools."
---

# Same-step tools

A custom tool call that starts while Grok Build's model step is open stays parked until `step-completed` delivers it. The check fails if the quiet timer delivers that step early and a later call is rejected.

The harm is a write that never runs. The model then reads the path, and the read returns ENOENT.

## When a change touches this

Run the check when a change edits any of these in `src/session.ts`:

- `scheduleFlush`
- the `step-started` and `step-completed` arms of `applyUpdate`
- the `execute` closure in `customTools`, where a closed sink rejects a call

Leave the check alone for argument translation, the in-place rejection that answers a delivered argument set missing a required field without parking it, usage, and thinking text. The vanished-step close, where a step-completed with nothing parked fails the turn because a call the step started never reached this session's executor, is also outside this model: every call that parks here reaches the executor. A turn that never receives step events is the turn-progress check. Text that arrives after the announced calls park is the whole-message check.

## Run

From the repo root, with Java 11 or later on `PATH`, or `JAVA` set to that binary, or `mise`'s Java:

```sh
.agents/skills/same-step-tools/check.sh
```

The command downloads TLC 1.7.4 once, checks the jar's sha256, and refuses a different jar. It then does three things:

1. `contract.mjs` reads `src/session.ts` and checks that the model still describes it.
2. `model/SameStep.cfg` must pass. `TimerWaitsForStep` is true, matching the `stepOpen` guard.
3. `model/SameStepBroken.cfg` must fail. That is the quiet timer delivering while the step is still open.

A pass is all three. A pass of only the current-code config is not a pass. The broken config is what shows the check can still fail.

Read every TLC result with `/statechart`. Give it `model/SameStep.tla`, the config that matches the code you are checking, and `model/view.mjs`. Keep the chart it writes outside this repo.

## What a failure means

Replay the trace against `src/session.ts` before changing either the code or the model.

- The contract names `hold` or `timer`, and the broken config fails. The code dropped the `stepOpen` guard. That is a bug. Do not weaken the property or the model to hide it, and do not change product code unless the user asks.
- The contract names `start` or `complete`. `applyUpdate` no longer opens the step on `step-started` or delivers on `step-completed`. Read the function. If the behavior is the same and only the text moved, update `contract.mjs`. If a call can now be rejected while the step is open, treat it as a bug and say so.
- The current-code config fails while the contract holds. Walk the counterexample. If a step cannot happen in the code, the model is wrong. Fix the model. If every step can happen, the code breaks the property. Report that trace in the code's words.
- The broken config passes. The model can no longer see the dropped call it was built to see. Fix the model before trusting a pass. `TypeOK` failing is a broken model, not a product bug.

## Updating the model

Change the model from the code, not from a wish to make TLC pass. One indivisible step in the code stays one action. The action names are the ones in the module header. `model/view.mjs` labels the open step that already delivered or rejected a call as its own state. If you change the bounds, update the view so that state stays its own label.

Move the sync commit below only after you have reread the covered functions at that commit, `check.sh` passes, and the broken config still fails. Do not move it for a check you could not run.

## Coverage

Sync commit: `02fd86381e340c4865b037b2a292785ac5dcd9fc`

| Action | Code |
| --- | --- |
| `StepStart` | `applyUpdate` on `step-started`, then `scheduleFlush`, which clears the quiet timer for a short set |
| `Execute` | `customTools` `execute`, then `scheduleFlush` |
| `TimerFire` | the `FLUSH_QUIET_MS` callback in `scheduleFlush` |
| `StallFire` | the `FLUSH_STALL_MS` callback in `armStall`, then `flushParks` for a short set |
| `StepComplete` | `applyUpdate` on `step-completed`, then `flushParks` when calls are parked |
| `LateExecute` | `execute` after `flushParks` has set `sink.closed` |

`TimerWaitsForStep` is the short-set return while `stepOpen` is true, in `scheduleFlush` and at the start of the quiet-timer callback. `step-started` calls `scheduleFlush`, which clears that timer for a short set. `QuietWaits` is that 100ms timer. The 8s stall may still deliver a short set while the step is open. A full announced set is delivered by the quiet timer while the step is open. That full-set delivery is outside this model.

## Bounds and assumptions

The model is finite. These bounds are the scope, not a claim about larger steps:

- At most two tool calls park on a step. One execute after the sink has closed.
- `step-started` happens once, and only before the sink closes. `step-completed` happens once, from the open step.
- `step-completed` is fair while the step is open. The quiet timer is fair once it is armed.
- A call that arrives after `flushParks` closed the sink is the late error. That error is in the model. The property says it does not happen while the step is open.
- The quiet timer still delivers a short set when Grok Build sends no step events. That path is `.agents/skills/verify-turn-progress/`, not this check.
- `run.wait` finishing the step, steer, abort, a split edit, and two overlapping provider calls are outside the model.

A pass covers this model under those bounds. It does not cover the whole session.

After a change in the covered code that this check did not rerun, use `/maintain-formal-verification-skill`.
