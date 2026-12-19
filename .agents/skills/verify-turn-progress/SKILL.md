---
name: verify-turn-progress
description: "Check that a Pi turn in src/session.ts cannot stay on Working. Use when editing the session, the tool flush, a parked tool, steer, an image follow-up, or abort."
---

# Turn progress

A Pi turn that has started does not stay on Working. It reaches a tool delivery, a reply, an error, or an abort.

The harm is the one that used to sit on screen: Pi keeps showing Working, and the turn never finishes.

The check is a TLA+ model of `src/session.ts`, run with TLC 1.7.4. The question is whether the quiet timer, the tool list, a parked call, steer, an image, and abort can line up into a hang. A test only covers the orders someone wrote. TLC covers every order inside the bounds below.

## When a change touches this

Run the check when a change edits any of these in `src/session.ts`:

- `runGrokBuildTurn`, `planSteer`, `resumeParked`
- `scheduleFlush`, `flushParks`
- `startDrive`
- the `execute` closure in `customTools`
- `watch`, `finishAborted`, `finishError`, `fail`

Leave the check alone for argument translation, the in-place rejection that answers a delivered argument set missing a required field without parking it and counts toward the step's announced tool count, usage, and thinking text. Those are outside the model. Text that arrives after the announced calls park is the whole-message check.

## Run

From the repo root, with Java 11 or later on `PATH`, or `JAVA` set to that binary, or `mise`'s Java:

```sh
.agents/skills/verify-turn-progress/check.sh
```

The command downloads TLC 1.7.4 once, checks the jar's sha256, and refuses a different jar. It then does four things:

1. `contract.mjs` reads `src/session.ts` and checks that the model still describes it.
2. `model/TurnProgress.cfg` must pass. Both flags match the current code: the quiet timer clears the announced count, and the parked tool is resolved before steer.
3. `model/TurnProgressBrokenQuiet.cfg` must fail. That is the timer calling `flushParks` while the announced count is still short.
4. `model/TurnProgressBrokenSteer.cfg` must fail. That is `await planSteer` before `resolvePark`.

A pass is all four. A pass of only the current-code config is not a pass: the broken configs are what show the check can still fail.

Read every TLC result with `/statechart`. Give it `model/TurnProgress.tla`, the config that matches the code you are checking, and `model/view.mjs`. Keep the chart it writes outside this repo.

## What a failure means

Replay the trace against `src/session.ts` before changing either the code or the model.

- The contract names `quiet` or `steer`, and the matching broken config fails. The code dropped a guard the property needs. That is a bug. Do not weaken the property or the model to hide it, and do not change product code unless the user asks.
- The contract fails on `flush`, `reply`, `error`, `abort`, or `image`. A close the model treats as one step no longer matches the file. Read the function. If the behavior is the same and only the text moved, update `contract.mjs`. If a stream can now stay open, treat it as a bug and say so.
- The current-code config fails while the contract holds. Walk the counterexample. If a step cannot happen in the code, the model is wrong. Fix the model. If every step can happen, the code breaks the property. Report that trace in the code's words.
- A broken config passes. The model can no longer see the hang it was built to see. Fix the model before trusting a pass. `TypeOK` failing is a broken model, not a product bug.

## Updating the model

Change the model from the code, not from a wish to make TLC pass. One indivisible step in the code stays one action. The action names are the ones in the module header. `model/view.mjs` treats the exhausted step as two text deltas, two list events, and one retry. If you change those bounds, update the view so the hang state stays its own label.

Move the sync commit below only after you have reread the covered functions at that commit, `check.sh` passes, and both broken configs still fail. Do not move it for a check you could not run.

## Coverage

Sync commit: `02fd86381e340c4865b037b2a292785ac5dcd9fc`

| Action | Code |
| --- | --- |
| `Execute`, `Retry` | `customTools` `execute`, then `scheduleFlush` |
| `List` | `applyUpdate` on `tool-requests-listed`, then `scheduleFlush` |
| `Text` | `applyUpdate` on `text-delta`, then `scheduleFlush` |
| `TimerFire` | the `FLUSH_QUIET_MS` callback in `scheduleFlush` |
| `WaitReply`, `RunFails` | `startDrive` after `run.wait`, or the `runGrokBuildTurn` catch |
| `PiPlain` | tool result, no new user text: `resolvePark`, then `resumeParked` |
| `PiSteer` | new user text and no image |
| `PiImage` | new user message that has an image; `planSteer` is skipped |
| `FollowReply`, `FollowFails` | the follow-up `startDrive` |
| `Abort` | `watch`, the park abort listener, or `signal.aborted` |

`QuietFlushesShort` is `expectedToolCount = undefined` before `flushParks()` in the timer callback, on the path where the announced set is still short. While a Grok Build step is open that callback returns for a short set and does not deliver. `DeliverFullWhileOpen` is that same callback delivering a full announced set while the step is still open, after the quiet gap. The SDK sends `step-completed` only after those tools finish, so a full set that waits for `step-completed` never leaves Working. `TurnProgressBrokenOpen.cfg` is that wait. The 8s stall can deliver a short set while the step is open. That timer is outside this model. The quiet-timer guard is the `same-step-tools` check. `ResolveBeforeSteer` is the `resolvePark` loop before `await planSteer`.

## Bounds and assumptions

The model is finite. These bounds are the scope, not a claim about larger steps:

- At most two tool calls park on a step. The list event happens at most twice. A text delta happens at most twice. A retry of a parked id happens at most once.
- `run.wait` does not return while a fresh parked tool promise is unsettled. The tests encode that. `startDrive` flushing because `wait` returned early is outside the model.
- One provider call is in flight. The follow-up starts after the tool step has closed the stream.
- A plain tool result opens the next sink in `resumeParked` before that function awaits, and it does not bump `driveToken`, so the drive already waiting can close the sink.
- Steer bumps `driveToken`. The next `run.wait()` returns the same terminal result. The unit tests stub `wait` that way.
- An image skips steer, `run.cancel()` settles, and the following `send` is one reply step.
- Pi returns a result for every tool call that step delivered, including every file of a split edit.
- Abort, a second tool call, the list, text, retry, a run failure, and which follow-up Pi sends are optional. They may never happen.
- The quiet timer, a reply when nothing is parked, and the follow-up reply are fair. Once one of those stays enabled, the runtime takes it.
- The ten-minute turn deadline is outside the model. It only adds another error close, so it cannot create a hang the model misses.
- A storm replay, where Grok Build ended the turn while a delivered tool still ran and continued the run, rejects the parks and replays on a fresh agent. That path is outside the model.
- The vanished-step close, where a step-completed with nothing parked fails the turn because a call the step started never reached this session's executor, is outside the model. Every call that parks in the model reaches the executor, and the close only adds another error close.

A pass covers this model under those bounds. It does not cover a follow-up that parks new tools, a split edit whose results arrive one file at a time, two provider calls overlapping `getUsage`, argument translation, usage, or thinking text. A partial split edit is the closest next target: `resolvePark` waits for every file, `resumeParked` opens the sink, and the drive already waiting is blocked on the park that is still short a file.

After a change in the covered code that this check did not rerun, use `/maintain-formal-verification-skill`.
