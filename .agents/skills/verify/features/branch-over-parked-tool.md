# Branch switch over a parked tool call

## Sub-features

- A turn whose Grok Build run has a parked tool call (delivered to pi, result
  not yet back) is aborted mid-tool.
- A `/tree` branch switch then replaces the whole exchange: the dangling park
  is rejected, the old agent disposed, and a fresh agent replays only the new
  path.

## How to get to it (user POV)

Start a turn that calls a tool, press Esc while the tool runs, then use
`/tree` to branch to an earlier point and continue the conversation there.

## Driving it with the e2e driver

`npx vitest run test/tree-navigation-e2e.test.ts -t "abandons a parked tool call"`

The fixture mode `tree-park` parks an `echo` call on its second send and never
settles the run; the `echo` tool registered by the driver holds pi's execution
open until the test aborts. Passes when: the isolate host answered the
child's pending tool promise as aborted at cancel time (one `tool-result`
frame with an abort error); after the branch, two agents have spawned and the
new prompt's send is on the second pid; its replay contains the kept turns and
the new prompt but not the abandoned tool turn; and the old pid logged a
`dispose` frame.

## Gotchas

- `navigateTree` throws while the session is streaming — the abort must
  complete first. The driver awaits `session.abort()` before navigating.
- The abort answers the child's tool promise at the SDK boundary, but the
  provider's park (keyed to pi's toolResult message) only resolves when a
  later turn's context carries that result. On the new branch it never does,
  which is exactly what this scenario exercises.
- Known gap, out of the seen-mark fix's scope: `resumeParked` replaces
  `seen` wholesale from the delivered transcript, so a context edit of the
  parked toolUse message during a tool round-trip remains invisible. The
  same edit outside a tool round-trip is caught by the answer marks.
