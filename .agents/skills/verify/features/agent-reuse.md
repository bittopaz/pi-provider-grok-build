# Agent reuse on an unbranched session

## Sub-features

- Same agent across turns when pi's context only grows (the mark-prefix
  `continues` check in `src/session.ts`).
- Only the new user text is sent on a continuation; the agent is trusted to
  hold the earlier path and its own answers.

## How to get to it (user POV)

Send two normal prompts in a row. Nothing branches; pi's context is the
previous context plus the new exchange.

## Driving it with the e2e driver

`npx vitest run test/tree-navigation-e2e.test.ts -t "continues an unbranched session"`

Passes when `spawns.log` has exactly one pid and the send log's second send is
byte-identical to the second prompt ("beta-question"), proving the provider
sent only the delta. This is the control for every other scenario: if reuse
breaks here (every turn spawns a fresh agent), the fresh-agent assertions
elsewhere pass vacuously.

## Gotchas

- A system-prompt change between turns (tool loadout, context files) changes
  the system mark and forces a fresh agent by design. The driver pins the
  loadout (`noTools: "builtin"`, no context files) so this test means what it
  says.
- If this test fails with two spawns, check that pi still passes the session's
  `sessionId` in stream options: without it every turn is classified as a
  side stream (`grokBuildStreamIsSide`) and runs on a throwaway agent.
