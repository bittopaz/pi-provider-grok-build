---
name: verify
description: Drive a real pi AgentSession through the grok-build provider with the fixture isolate host and prove /tree branch switching keeps the Grok Build agent's context exactly on pi's active path. Use when editing the agent-reuse logic in src/session.ts (continues, seen, parks), the replay in src/prompt.ts, or after any change that could alter what the provider sends to Grok Build.
---

# Verify: /tree branch switching through the grok-build provider

One fact: after any `/tree` branch switch or rewind, what the Grok Build agent
holds is exactly pi's new root-to-leaf path, never the abandoned branch.

The driver is `test/tree-navigation-e2e.test.ts`. It builds a real
`AgentSession` (the provider extension from `src/index.ts`, in-memory session
and settings, `noTools: "builtin"`) and swaps the Grok Build isolate for the
fixture child at `test/isolate-fixtures/child.mjs` (modes `tree` and
`tree-park`). The fixture logs every frame it receives, so the send log is
exactly what the live agent was given, and the spawn log says when a fresh
agent was created. Assertions read those logs, not provider internals.

## Launch

No server to keep alive. One-time setup: `npm install`. Each test starts and
disposes its own session; nothing stays running between runs.

## Doctor

```sh
npm run typecheck
npx vitest run test/tree-navigation-e2e.test.ts -t "continues an unbranched session"
```

The control test proves the harness itself: one agent, two sends, and the
second send is only the new user text. If it fails, every other result from
this skill is meaningless. Fix the harness first — most often a renamed
fixture mode or a change in pi's SDK session wiring (system prompt marks,
sessionId passing, side-stream detection).

## Drive

```sh
npx vitest run test/tree-navigation-e2e.test.ts              # all scenarios
npx vitest run test/tree-navigation-e2e.test.ts -t "<name>"  # one scenario
PI_GROK_BUILD_TREE_EVIDENCE_DIR=/tmp/tree-evidence npx vitest run \
  test/tree-navigation-e2e.test.ts                          # keep logs
```

The scenarios and the fact each proves are in `features/` (index below). Run
the control test first, then the scenario that matches the code you touched.

## Evidence

With `PI_GROK_BUILD_TREE_EVIDENCE_DIR` set, the driver writes a subdirectory
per scenario (named after the test) and never deletes it. Each contains:

- `spawns.log` — one pid per line, one line per Grok Build agent process
  (live agents and branch-summary side agents alike).
- `sends.jsonl` — one JSON object per fixture frame: `{pid, frame, ...}`.
  `frame: "send"` carries `send` (per-process index) and `text` (the exact
  prompt the agent received); `frame: "dispose"` marks an agent replaced;
  `frame: "tool-result"` and `frame: "cancel"` record the parked-call flow.

Read a proof from these directly: group sends by pid, diff a fresh agent's
first send against pi's current path (the session entries), and confirm the
abandoned branch's text appears only in a summary side agent's input. The
vitest output is the pass/fail; these logs are the artifact a human can audit.

A scenario that proves a failure also drives the next normal operation
afterward. The state a failure leaves behind (a live agent, a dangling
park) is part of the behavior, and a claim made from the failing turn
alone has been wrong here: the verbatim-rewind error looked harmless
until the next prompt continued the stale agent.

## Cleanup

The tests remove their own temp dirs in `afterEach`; evidence dirs are never
removed. A crashed run can strand fixture children — check
`pgrep -f isolate-fixtures/child.mjs` and kill only pids your run spawned
(the isolate supervisor normally reaps them).

## Helpers

- Frames the fixture writes after the session reports idle (a tool-result
  answered at cancel time, a dispose) land asynchronously. A scenario reads
  them through the driver's bounded `waitForLogLine` helper, never an
  instant file read, and a new scenario that asserts on them gets a 10
  repeat stress run before it is trusted. The instant-read version flaked
  about once per 15 runs.
- Fixture modes live in `test/isolate-fixtures/child.mjs`. `tree` logs each
  send and answers `tree-ans-<n>`. `tree-park` does the same but parks an
  `echo` tool call on its second send (`PI_GROK_BUILD_TREE_PARK_SEND` overrides
  the index) and never settles the run, so a test can abort mid-tool.
- Env vars the driver sets per test: `GROK_BUILD_API_KEY=test-key`,
  `PI_GROK_BUILD_ISOLATE_FIXTURE`, `PI_GROK_BUILD_ISOLATE_SPAWN_LOG`,
  `PI_GROK_BUILD_TREE_SEND_LOG`.
- The branch summary marker asserted in replays is pi's
  `BRANCH_SUMMARY_PREFIX` ("The following is a summary of a branch");
  pi-coding-agent does not re-export the constant, so it is a literal in the
  test.

## Feature map

- [features/agent-reuse.md](features/agent-reuse.md) — unbranched turns reuse
  one agent and send only new user text
- [features/branch-fork-with-summary.md](features/branch-fork-with-summary.md)
  — fork at an earlier assistant: fresh agent, replay is the new path plus the
  summary
- [features/fork-at-last-user-message.md](features/fork-at-last-user-message.md)
  — fork at the last user message: the abandoned turn and answer reach only
  the summarizer
- [features/rewind-and-retype.md](features/rewind-and-retype.md) — rewind
  without a summary, then retype (verbatim included: the re-ask gets a fresh
  agent)
- [features/branch-over-parked-tool.md](features/branch-over-parked-tool.md) —
  a branch switch that replaces a run with a parked tool call
- [features/context-edit-of-agent-answer.md](features/context-edit-of-agent-answer.md)
  — a context edit of the agent's own answer forces a fresh agent whose
  replay carries the edit

After changing the covered code, also run
[provider-contracts](../provider-contracts/SKILL.md) when the change touches
its models. Keep this map honest with new feature files as scenarios are
added.
