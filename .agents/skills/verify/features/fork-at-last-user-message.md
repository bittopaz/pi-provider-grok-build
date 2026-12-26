# Fork at the last user message, with summary

## Sub-features

- Branching from the last user message (`/tree` on a user entry): its text goes
  to the editor, the branch continues from its parent, and the abandoned
  exchange (that user turn and the answer that followed) is summarized.
- The provider must NOT continue the old agent: the summary sits where the
  abandoned user turn was, so pi's delivered context diverges from what the
  live agent has seen.

## How to get to it (user POV)

In `/tree`, select the last user message and branch with summarization. Edit
the retrieved text in the editor and send it as the next prompt.

## Driving it with the e2e driver

`npx vitest run test/tree-navigation-e2e.test.ts -t "drops the abandoned turn and answer"`

Passes when: navigation returns the user text as `editorText`; three agents
spawn (the reuse would be a context corruption, so a fresh agent must appear);
the fresh agent's replay contains the kept turns, the summary marker, and the
new prompt; and neither the abandoned user text ("beta-question") nor the
abandoned answer ("tree-ans-2") appears in any live replay.

## Gotchas

- This is the scenario where a mark-prefix reuse check would silently keep the
  old agent (its `seen` prefix still matches). Pi's navigation semantics
  (user-message targets branch from the parent) is what saves it: the summary
  entry replaces the user turn's position, so the mark at that index differs.
  If pi ever changes that semantic, this test is the tripwire.
