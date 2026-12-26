# Rewind without a summary, then retype

## Sub-features

- Rewinding to an earlier user message with summarization off: the text is
  retrieved into the editor, the branch restarts at its parent.
- Retyping a different prompt: a fresh agent replays exactly the new path.
- Retyping the identical text: also a fresh agent. The provider's `seen`
  marks include the agent's own stored answers (appended when the sink
  closes), so pi's shorter context fails the prefix check and the re-asked
  question gets a fresh answer without the abandoned one.

## How to get to it (user POV)

In `/tree`, select an earlier user message, branch without summarization, edit
the retrieved text (or not), and send. Resending the same text verbatim is the
natural way to re-ask a question and get a fresh answer.

## Driving it with the e2e driver

```sh
npx vitest run test/tree-navigation-e2e.test.ts -t "replays the new path on a fresh agent after a rewind"
npx vitest run test/tree-navigation-e2e.test.ts -t "verbatim"
```

The first passes when two agents spawn (no summary side agent) and the fresh
agent's replay contains the kept turns and the retyped text, but not the
abandoned turn or answer.

The second drives the verbatim resend: the resend goes to a fresh agent as a
full replay of the new path (the kept turns plus the resent text, without the
abandoned answer), the turn succeeds with no error, and the following prompt
continues that new agent, sending only the new user text. The raw session
entries still hold the abandoned answer while the active path does not.

## Gotchas

- Before the fix, the verbatim resend failed with "Grok Build has no new user
  text", left the stale agent alive, and the next prompt continued it with the
  abandoned answer still in context. `closeSink` now appends the stored
  message's mark to the producing agent's `seen`, which closes that hole.
- An exact replay of everything the agent holds with no new user text still
  errors and keeps the agent; that shape no longer occurs on a rewind.
