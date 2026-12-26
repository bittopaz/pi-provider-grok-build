# Context edit of the agent's own answer

## Sub-features

- An extension rewrites the agent's last answer through a `turn_end`
  `context_edit` boundary draft (pi's mechanism for branch-local context
  rewrites; automatic recovery omissions use the same entry type).
- The edit changes only pi's model context; the raw session entry keeps the
  original.

## How to get to it (user POV)

An extension (or pi's own recovery flow) hides or replaces what the model
previously said. There is no built-in TUI command for this yet; the boundary
draft API is the user-reachable path.

## Driving it with the e2e driver

`npx vitest run test/tree-navigation-e2e.test.ts -t "stale answer"`

The driver's inline extension rewrites the second answer ("tree-ans-2" →
"EDITED-ANSWER") at `turn_end`. The scenario PASSES while proving a
divergence, which is the point: pi's delivered context still extends the
agent's `seen` prefix (the edit sits beyond it), so the provider continues
the same agent (one spawn) and sends only the new user text. The rewrite
never reaches the agent: pi's active path shows "EDITED-ANSWER" while the
agent holds its original answer. Read the three legs from the evidence:
one pid in `spawns.log`, the third send is exactly the new prompt, and the
session's projected messages differ from the raw entries.

## Gotchas

- This is a proven limitation of the mark-prefix reuse check (`continues` in
  `src/session.ts`): edits to entries beyond `seen` are invisible to it. Any
  context edit of the live agent's own output leaves the agent stale. If a
  fix lands (for example, invalidating continuation when the delivered
  messages beyond `seen` contain projected content that differs from what
  the agent produced), this test must flip to expecting a fresh agent and a
  replay that contains "EDITED-ANSWER".
- Recovery omissions of failed attempts do NOT hit this: a failed stream
  call disposes the live agent, so the retry replays the projected context on
  a fresh agent. Only edits that leave the live agent in place diverge.
