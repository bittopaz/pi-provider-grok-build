# Rewind without a summary, then retype

## Sub-features

- Rewinding to an earlier user message with summarization off: the text is
  retrieved into the editor, the branch restarts at its parent.
- Retyping a different prompt: a fresh agent replays exactly the new path.
- Retyping the identical text: the provider fails the turn with "no new user
  text" — and the turn after that silently continues the stale agent.

## How to get to it (user POV)

In `/tree`, select an earlier user message, branch without summarization, edit
the retrieved text (or not), and send.

## Driving it with the e2e driver

```sh
npx vitest run test/tree-navigation-e2e.test.ts -t "replays the new path on a fresh agent after a rewind"
npx vitest run test/tree-navigation-e2e.test.ts -t "reports no new user text"
```

The first passes when two agents spawn (no summary side agent) and the fresh
agent's replay contains the kept turns and the retyped text, but not the
abandoned turn or answer.

The second covers the verbatim resend and proves a corruption chain, not a
safe error:

1. The resent-verbatim turn ends with `stopReason: "error"` and "no new user
   text", and nothing was sent to any agent for it.
2. The failed turn does not dispose the live agent (`fail()` in
   `src/session.ts` closes the turn only), and the new branch still
   prefix-matches the agent's `seen` marks.
3. The next normal prompt therefore continues the same agent (one spawn, the
   send is only the new user text) — an agent that still holds the abandoned
   answer it produced on the old branch, while pi's active path no longer
   contains it. The abandoned answer influences every reply from then on, and
   pi's transcript shows no trace of it.

## Gotchas

- The verbatim resend is a natural user action — rewinding to re-ask the same
  question and get a fresh answer — and it is the one path where the rewind
  silently fails to take: the old answer stays in the model's context.
- Root cause shared with the context-edit finding: `continues` validates only
  pi's delivered prefix against `seen`; it never checks that the agent's own
  output beyond `seen` still belongs to pi's active path. A fix that
  invalidates continuation when the agent's held answers diverge (or that
  disposes the agent on this error) must flip step 3 of this scenario to
  expect a fresh agent whose replay contains the new path without the
  abandoned answer.
