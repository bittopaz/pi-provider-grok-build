---
name: whole-message
description: "Prove that text arriving after a Grok Build tool list stays on that tool message, and is not written at the start of the next reply. Use when editing scheduleFlush, held text, or the text-delta path in src/grok-build-session.ts."
---

# Whole message

One assistant sentence stays on one message. Text that arrives after the tool calls have parked, and before the quiet gap elapses, is part of that tool message.

The harm is the one that showed up in the session. The reply ended at "until a tool turn sticks", and the next reply opened with ", then put the fix back and run the same turn again."

The check is a TLA+ model of that handoff in `src/grok-build-session.ts`, run with TLC 1.7.4. A test that sends both halves of the sentence in one synchronous callback does not reach it. The model covers the next text callback, the slot where a microtask can run before that callback, and the quiet-timer close.

## When a change touches this

Run the check when a change edits any of these in `src/grok-build-session.ts`:

- `scheduleFlush`
- the `text-delta` arm of `applyUpdate`
- `held.text` in `openSink`

Leave the check alone for argument translation, usage, and thinking text. A short set while the step is open is the same-step check. A turn that stays on Working is the turn-progress check.

## Run

From the repo root, with Java 11 or later on `PATH`, or `JAVA` set to that binary, or `mise`'s Java:

```sh
.agents/skills/whole-message/check.sh
```

The command downloads TLC 1.7.4 once, checks the jar's sha256, and refuses a different jar. It then does three things:

1. `contract.mjs` reads `src/grok-build-session.ts` and checks that the model still describes it.
2. `model/WholeMessage.cfg` must pass. `ImmediateFlush` is false, matching the quiet timer.
3. `model/WholeMessageBroken.cfg` must fail. That is `queueMicrotask` closing the message before the next text callback.

A pass is all three. A pass of only the current-code config is not a pass. The broken config is what shows the check can still fail.

Read every TLC result with `/statechart`. Give it `model/WholeMessage.tla`, the config that matches the code you are checking, and `model/view.mjs`. Keep the chart it writes outside this repo.

## What a failure means

Replay the trace against `src/grok-build-session.ts` before changing either the code or the model.

- The contract names `no-microtask` or `quiet`, and the broken config fails. `scheduleFlush` closes the message before `FLUSH_QUIET_MS`. That is a bug. Do not weaken the property or the model to hide it, and do not change product code unless the user asks.
- The contract names `rearm`. A `text-delta` no longer calls `scheduleFlush`, so a later delta does not push the quiet gap out. Read `applyUpdate`. If the sentence can now miss the tool message, treat it as a bug and say so.
- The current-code config fails while the contract holds. Walk the counterexample. If a step cannot happen in the code, the model is wrong. Fix the model. If every step can happen, the code breaks the property. Report that trace in the code's words.
- The broken config passes. The model can no longer see the split it was built to see. Fix the model before trusting a pass. `TypeOK` failing is a broken model, not a product bug.

## Updating the model

Change the model from the code, not from a wish to make TLC pass. One indivisible step in the code stays one action. The action names are the ones in the module header. `model/view.mjs` labels the held tail as its own state. If you change the phases, update the view so that state stays its own label.

Move the sync commit below only after you have reread the covered functions at that commit, `check.sh` passes, and the broken config still fails. Do not move it for a check you could not run.

## Coverage

Sync commit: `adeab3adb37d33070954a013a431457aa3acc41f`

| Action | Code |
| --- | --- |
| `SyncText` | `applyUpdate` on `text-delta` while the sink is open, in the same callback as the tool list |
| `AfterCallback` | the callback has returned. The broken flag flushes here, which was `queueMicrotask(() => flushParks())` |
| `NextText` | the next `text-delta`. An open sink appends it and `scheduleFlush` rearms the timer. A closed sink appends `held.text` |
| `QuietFlush` | the `FLUSH_QUIET_MS` callback in `scheduleFlush`, then `flushParks` |

`ImmediateFlush` is false in the current code. `scheduleFlush` reaches `setTimeout(..., FLUSH_QUIET_MS)` for an announced set, including while `stepOpen` is true. It does not call `flushParks` before that timer.

## Bounds and assumptions

The model is finite. These bounds are the scope, not a claim about a longer sentence:

- One text delta in the tool-list callback, and one text delta on the next task.
- The next task runs before `FLUSH_QUIET_MS`. A text delta that arrives after that quiet gap is outside the model. `held.text` can still prefix the next reply in that case.
- The announced set is already parked when the first text delta arrives, so the 8s stall returns without delivering this sentence. A short set, `step-completed`, steer, and abort are outside the model.
- The tool-call close holds a torn text or thinking tail for the next provider call, by design. That hold moves the tail of a block that already streamed, not a later delta, so it is outside this model.
- The next text callback may never come. That is `SkipTail`.

A pass covers this model under those bounds. It does not cover the whole session.

After a change in the covered code that this check did not rerun, use `/maintain-formal-verification-skill`.
