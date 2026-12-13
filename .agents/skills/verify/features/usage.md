# Count every model call

Each model call is recorded on the assistant message that was open when it finished. The tool step carries the calls from before the tool. The reply after the tool result carries the later calls, and at `message_end` it keeps only its latest call: the earlier ones move to a `grok-build-calls` usage entry that the footer still counts but Pi never sends as context. `totalTokens` on a message is that message's latest call, which is the figure the context percentage uses.

## Sub-features

- `usage-on-message` puts each call on the assistant message that was open for it, including the tool step.
- `usage-once` counts those calls once when every assistant message and its `grok-build-calls` entries are added.

## How to get to it (user POV)

- Run `pi -e <repo> --model grok-build/grok-4.6 --tools read` and ask it to read a file in the current directory, then reply with the file's text.
- In an interactive session with `read` enabled, ask the same question and read the footer after the reply. The token counters include the tool step and the reply. The context percentage still follows the latest call on the latest message.

## Driving it with verify.sh

Preconditions:

- `verify.sh doctor` printed `auth api_key` and `grok-4.6`.
- The scratch directory is the process working directory. The harness writes `marker.txt` there containing `verify-marker` before the prompt.

- **Ask for the file.** Run `.agents/skills/verify/verify.sh usage`. The command exits 0.
- **See the tool finish.** `evidence/usage/events.jsonl` contains a `tool_execution_end` event with `toolName` `read` and `isError` false, and the last assistant text contains `verify-marker`.
- **See the tool step.** An assistant `message_end` has `stopReason` `toolUse`. Its `input + output + cacheRead + cacheWrite` is greater than 0, and its `totalTokens` is greater than 0.
- **See the reply.** The last assistant `message_end` has `stopReason` `stop`. Its component sum is greater than 0. Its `totalTokens` is greater than 0 and less than the component sum across every assistant message.
- **See the calls once.** The component sum across every assistant `message_end` is greater than the final message alone. The sum of `usage.cost.total` across those messages is a number no greater than 5.

## Gotchas

- A reply that never calls `read` has no tool step. This feature fails. Do not drop the tool-step check because the marker text looks right.
- `totalTokens` is the latest call on that message. Do not require the final message's component sum to exceed its `totalTokens`. One call on that message makes them equal when cache fits inside the input.
- The tool step's calls stay on the tool step. Folding them into the final reply, or leaving the tool step at zero, makes the all-message sum equal the final message, and this feature fails.
- When Grok Build returns a cost, the footer is the server's raw token cost rather than the catalog product of the tokens: the bill is the increase in `rawCostCents`, the Included plus On-demand total the usage page reports, so plan-included usage keeps its dollars. The bill applies when the reading rises above the raw cents already applied, or when it is zero and nothing has been applied on this agent; a reading that does neither, including a later zero, leaves the message on the catalog estimate. The final message's `cost.total` is the bill delta minus this agent's catalog dollars already shown on earlier messages — and, on that zero reading, minus the catalog an agent replacement stranded — so it can be negative, such as when the bill is zero. The drive fails when the summed cost across messages exceeds $5; a missing cost counts as zero. Judge the sum, not the final message alone.
- This drive bills one tool turn. Do not run it after a drive whose reported cost already exceeded $5.
