# Context edit of the agent's own answer

## Sub-features

- An extension rewrites the agent's last answer through a `turn_end`
  `context_edit` boundary draft (pi's mechanism for branch-local context
  rewrites; automatic recovery omissions use the same entry type).
- The edit changes only pi's model context; the raw session entry keeps the
  original.
- The provider must not continue the live agent across the edit: the edited
  answer's mark differs from the mark the agent holds, so the next prompt
  runs on a fresh agent whose replay carries the replacement.

## How to get to it (user POV)

An extension (or pi's own recovery flow) hides or replaces what the model
previously said. There is no built-in TUI command for this yet; the boundary
draft API is the user-reachable path.

## Driving it with the e2e driver

`npx vitest run test/tree-navigation-e2e.test.ts -t "context edit"`

The driver's inline extension rewrites the second answer ("tree-ans-2" →
"EDITED-ANSWER") at `turn_end`. Passes when: two agents spawn; the next
prompt's send is on a new pid and is a full replay containing
"EDITED-ANSWER" and the new prompt, not the bare user text; the projected
path carries the replacement while the raw entry keeps the original.

## Gotchas

- Before the fix, the edit was invisible to the mark-prefix reuse check and
  the live agent answered on with the original still in its context.
  `closeSink` now appends each stored message's mark to the producing
  agent's `seen`, so any rewrite of the agent's own output fails the prefix
  and forces a fresh agent.
- Thinking-only edits stay invisible: the mark covers role, text, and tool
  calls, not thinking blocks, which never reach the model anyway. This is
  the same equality `continues()` has always used.
- Recovery omissions of failed attempts never hit this path: a failed
  stream call disposes the live agent, so the retry replays the projected
  context on a fresh agent.
