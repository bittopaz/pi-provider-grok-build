# Feature map: /tree through the grok-build provider

Each file is one provable behavior of the provider under pi's tree navigation,
with the driver scenario that proves it. A proof that drives one entry point is
incomplete when this map lists others: run the whole file
(`npx vitest run test/tree-navigation-e2e.test.ts`) when the reuse logic in
`src/session.ts` changes at all.

| Feature | Scenario (vitest `-t` fragment) | Proves |
| --- | --- | --- |
| [Agent reuse](agent-reuse.md) | `continues an unbranched session` | one agent, only new user text sent |
| [Branch fork with summary](branch-fork-with-summary.md) | `replays only the new path on a fresh agent` | fresh agent, replay = new path + summary |
| [Fork at the last user message](fork-at-last-user-message.md) | `drops the abandoned turn and answer` | abandoned exchange reaches only the summarizer |
| [Rewind and retype](rewind-and-retype.md) | `replays the new path on a fresh agent after a rewind` / `reports no new user text` | fresh agent after rewind; verbatim resend errors, then the next turn continues the stale agent (proven corruption) |
| [Branch over a parked tool](branch-over-parked-tool.md) | `abandons a parked tool call` | parked call rejected, old agent disposed, fresh replay |
| [Context edit of the agent's answer](context-edit-of-agent-answer.md) | `stale answer` | a rewrite beyond `seen` leaves the live agent stale (proven divergence) |
