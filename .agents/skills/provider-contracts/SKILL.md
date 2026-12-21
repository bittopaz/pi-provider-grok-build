---
name: provider-contracts
description: Model-check the Grok Build provider's contracts with tla-ts - usage token splits and catalog cost, model selection parameters, the replay budget, tool result clipping, tool flush delivery, the cost footer bill, and one text and thinking block per message. Use when editing src/usage.ts, src/models.ts, src/prompt.ts, src/tool-result.ts, or the tool flush, cost, or OpenBlocks logic in src/session.ts.
---

# Provider contracts

From the repo root:

```sh
.agents/skills/provider-contracts/check.sh          # every model, about 10-15 minutes
.agents/skills/provider-contracts/check.sh flush    # one model only
```

`check.sh` regenerates the dependency copies from `src`, model-checks each
contract with tla-ts (a devDependency, pinned in package.json), and exits nonzero when any model
fails. A failing model's first error line prints here; the full logs land in
the temp dir named in the output. Run `npm install` first; tla-ts is a devDependency.

## The contracts

Each row is a promise the provider makes to Pi. A break means wrong dollars
in the footer, a compacted context, a duplicated or lost reply, or a turn
stuck on Working.

| Model | The property | Covered code | Relation to the code |
| --- | --- | --- | --- |
| `usage` | A message's token fields show its latest call while its cost prices every call; cache that fits the input is subtracted and priced once, and earlier calls move off without a negative field | `src/usage.ts` | imports the file directly |
| `selection` | A reasoning parameter publishes reasoning, `off` maps to off then none then false, a level with no catalog value omits the parameter, fast and context are sent as the catalog lists, and an unknown id falls back to the 128k window and 16384 output | pure functions in `src/models.ts` | byte-identical copy, regenerated |
| `replay` | A replay longer than the budget drops the oldest blocks until it fits and always keeps the latest user text | `src/prompt.ts` | byte-identical copy, regenerated |
| `blocks` | A message keeps at most one text and one thinking block, both growing in place across interleaved deltas | `OpenBlocks` in `src/session.ts` | byte-identical copy, regenerated |
| `toolresult` | A tool result never exceeds the 11000-byte JSON limit; a small one passes through unchanged and a large one is clipped with one host copy | `src/tool-result.ts` | hand transcription (Buffer becomes TextEncoder) |
| `costfooter` | The footer equals the billed cents plus every catalog cent not yet replaced; raw cents never fall within an agent's life; a zero bill cancels stranded catalog, a positive one does not | cost arithmetic in `src/session.ts` (`settleCalls`, the billing block in `startDrive`, `dispose`) | hand re-model |
| `flush` | Fresh tool calls always have a pending timer, step-completed and a finished run deliver what parked, only executed calls reach Pi, the quiet gap never delivers a short open set, and every opened turn closes | tool flush machinery in `src/session.ts` (`customTools`, `scheduleFlush`, `flushParks`, the update handlers, the turn deadline) | hand re-model |

## Reading a failure

The first error line names the invariant; the trace under it lists the calls
that reached the bad state. Map each call back to the code, then check the
contract in AGENTS.md before changing anything. Read every result with the
pstack `/statechart` skill: it shows each violation as its shortest path in
plain words.

A failure is a modeling error, not a bug, when the model's expectation
contradicts the documented contract. Four were hit while building these
models:

- tla-ts silently skips a function whose parameter is a union of string and
  number, and the model then passes vacuously. Read the `tla-ts calls no` and
  `checks N of M` lines on every run; every model must check all of its
  exports. The first `costfooter` never called `finishRun` and its pass
  proved nothing.
- An invariant must hold in the initial state too. Guard it on "a delivery
  happened" instead of comparing zeros. (`toolresult`)
- Compare integer cents, not float dollars: two paths to the same value can
  differ in the last bit, and `1 + (0.01 - 1) !== 0.01`. (`costfooter`)
- Identify a parameter by its id, not its value: the thinking level `off`
  maps to the catalog value `"false"`, which is also the fast parameter's
  value. (`selection`)

## When the covered code changes

`check.sh` regenerates `models/dep/models-copy.ts`, `prompt-copy.ts`, and
`openblocks-copy.ts` from `src` on every run, so changes to that code flow
into the check by themselves. Do not edit those files; a failed sentinel or
transform message means the extraction ranges in `check.sh` need updating
for a rename or a moved boundary.

The other four models do not track `src` automatically: `usage` imports it
directly, and `toolresult`, `flush`, and `costfooter` are hand transcriptions.
When their covered code changes, update the transcription by hand, rerun, and
move the sync commit below forward only after the check passes at the new
commit. After merges or refactors that touched covered code without
rechecking it, run `/maintain-formal-verification-skill`.

## Proven able to fail

Each property was shown failing on a scratch break, then restored:

- `usage`: dropping the cache subtraction in `splitModelCall` fails `fieldsMatchSplit`
- `selection`: dropping the `off` preference in `thinkingLevelMap` fails `offMappingContract`
- `replay`: making `lastUserBlock` ignore user blocks fails `keepsLatestUserText`
- `blocks`: opening a new text block per delta fails `oneBlockEach`
- `toolresult`: returning oversized text unclipped fails `resultAlwaysFits`
- `flush`: not arming the stall timer fails `freshParksHaveAPendingTimer`
- `costfooter`: billing without subtracting the catalog already on screen fails `footerMatchesBurn`

## Bounds and what a pass does not cover

Numbers are -3..3 or the listed literals; two tool call ids; announced counts
1-3; up to four replay blocks; up to three cost messages; tool-result texts
at the 11000-byte JSON boundary; block deltas up to six characters. A pass
covers these bounds only.

Not model-checked: the steer, storm, and rewrite-cut paths of
`runGrokBuildTurn`, split edits, `src/isolate/*`, `side-stream.ts`,
`output.ts`, `model-cache.ts`, and the `index.ts`/`provider.ts` wiring.

Sync commit: a5b18866ab0f0adb2287aab5780950cd0e155427
