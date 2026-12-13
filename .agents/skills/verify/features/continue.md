# Send a second message

Send a second message gives `grok-build/grok-4.6` two prompts in one Pi process, and the second reply uses what the first prompt said.

## Sub-features

- `continue-second-message` answers the second prompt with the code word from the first prompt.

## How to get to it (user POV)

- Start `pi -e <repo> --model grok-build/grok-4.6`, send `The code word is amber.`, then send `Reply with the code word only.`
- Run one print-mode process with both sentences as separate messages.

## Driving it with verify.sh

Preconditions:

- `verify.sh doctor` printed `auth api_key` and `grok-4.6`.
- Tools stay off and the thinking level stays constant. Both prompts go to the same `verify.sh continue` process. The model selection feeds the provider's agent-reuse key, so a mid-process thinking change disposes the agent and replays the transcript instead of continuing it. Tool presence sits on the same reuse key: turning tools on mid-process disposes the agent the same way.

- **Send both prompts.** Run `.agents/skills/verify/verify.sh continue`. The command exits 0.
- **See both user messages.** `evidence/continue/events.jsonl` records `The code word is amber.` and then `Reply with the code word only.` as user messages, in that order.
- **See the second reply.** There are at least two assistant replies. The last assistant text contains `amber` and is at most 200 characters. The last assistant `message_end` has provider `grok-build`, model `grok-4.6`, `stopReason` `stop`, and the last `agent_settled` has `aborted` false.
- **See reuse, not replay.** The drive turns on the provider's turn trace and requires exactly one `create-start` across both turns in `evidence/continue/turn-trace.jsonl`: every turn opens its trace with an `open` event, the second turn's next milestone is `send-start` on the live agent, and no second `create-start` follows. The second turn's published `input`, `cacheRead`, and hit rate in `meta.txt` are informational: Grok Build's server-side prompt cache decides them, it misses intermittently, and the provider cannot control it.

## Gotchas

- A new process has no live Grok Build agent, so it replays the transcript, trimmed to the replay budget the context window sets, with the latest user text always kept and the system prompt dropped only when that user text alone exceeds the budget. `--no-session` only keeps Pi from writing a session file. The second message has to be in the same process.
- This drive bills two completions. Do not run it after a drive whose reported cost already exceeded $5.
- The first reply does not need to contain `amber`. The second reply does.
- Rare, and outside this feature's claim: when Grok Build ends a turn with no streamed reply and starts rewriting it, the provider fails that turn with an error and disposes the agent; Pi does not call the provider again inside that turn, and the next prompt creates a fresh agent and replays. Such a rewrite failure exits this drive non-zero, and its fresh-agent replay also fails the one-`create-start` check.
- A `cacheRead` of zero on the second turn is a Grok Build-side cache miss, not a failed feature. The turn trace decides this drive, not the usage shape.
