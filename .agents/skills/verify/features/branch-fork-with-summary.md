# Branch fork at an earlier assistant, with summary

## Sub-features

- Forking at an earlier assistant answer (`/tree`, summarize on).
- The branch summary is generated through the provider's side stream on its
  own throwaway agent.
- The next prompt runs on a fresh agent whose replay is exactly the new path.

## How to get to it (user POV)

In `/tree`, select an assistant answer from an earlier turn and branch from it
with summarization. The abandoned exchange (later user turn and answer) is
replaced by a summary; the conversation continues from the fork point.

## Driving it with the e2e driver

`npx vitest run test/tree-navigation-e2e.test.ts -t "replays only the new path on a fresh agent"`

Passes when: three agents spawn (live, summary side, fresh live); the fresh
agent's first send contains the kept turns, pi's branch-summary marker, and
the new prompt; and the abandoned turn's text ("beta-question",
"tree-ans-2") appears only in the summary side agent's input, never in a
live replay. The session's `branch_summary` entry must contain the side
agent's canned answer, proving the summary was produced through this
provider.

## Gotchas

- The summary text is the fixture's canned reply wrapped in pi's header; assert
  with `toContain`, not equality.
- If the spawn count is 4 instead of 3, the summary did not run as a side
  stream — `grokBuildSessionId` was unset (session_start never fired) and the
  summarizer disposed the live agent. That is a real regression, not a flaky
count.
