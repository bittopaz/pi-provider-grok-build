# AGENTS.md

This file is the contract for changes to this package. The package registers the `grok-build` provider, lists models with `Cursor.models.list`, and streams a local `Agent.send` for the Pi session.

## SDK and isolation

`@cursor/sdk` is 1.6.0. Read the installed types before changing `Agent.create`, `agent.send`, `tools`, or `Cursor.models.list`.

Use local agents only. `local.fs` is `emptyFs()`, so the host workspace stays unattached. `local.settingSources` is `[]`, so Grok Build's rules, plugins, and MCP config stay unloaded.

Keep the session `JsonlLocalAgentStore` in a temporary directory. Delete that directory when the agent is disposed. Delete it when `Agent.create` fails too.

A child delta frame carries the id of the send whose run produced it, and the host routes it to that send's callback only. A frame whose send is unknown is dropped. Never route a frame to the newest send's callback: a cancelled run's generation keeps streaming after its cancel, and its frames landing in the follow-up turn's sink garble the message and cut it as a rewrite. A send's handler lives as long as the isolate, because the run a steer queues streams through the send that steered.

The host sets `CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON` from the saved model list for the API key before spawning the child, so `Agent.create` validates the model offline instead of fetching the model catalog and waiting out the SDK's ten-second ceiling. When no list is saved for the key the child fetches (`AiService/AvailableModels` on SDK 1.6.0), and the boot budget clears that ten-second ceiling with room to spawn. A catalog fetch that fails no longer fails `Agent.create` on 1.6.0: the agent boots, and the first send's model check fails instead, so a boot failure never means the catalog was unreachable.

The SDK reports an MCP tool result's image data as protobuf bytes while its update schema requires a base64 string, including when that result is nested under a task update. The SDK's local agent store JSON round-trips a Buffer, so the echoed frame can carry those bytes as a `{ type: "Buffer", data: [...] }` object. `parseUpdate` repairs every byte shape — a Uint8Array, a plain byte array, a digit-key object, the Buffer JSON form — before the schema check, so a tool result that carries an image does not read as a protocol break. A value that is not bytes stays unrecognized. The frames outside the update are this package's own structured-clone values, asserted by the TypeScript protocol types, so the check keeps only debris out: a frame whose kind is unknown or whose id is missing, or an update that fails the schema check, kills the isolate, and the host first writes the raw unrecognized frame to a `pi-grok-build-protocol-frame/<uuid>.json` file under the temp directory, with the API key and Bearer tokens scrubbed, and names that file in the death detail. A shape drift inside a trusted frame degrades downstream: a missing usage cost falls back to catalog pricing, and a bad run status fails the turn.

## Models

Publish the windows in `CONTEXT_WINDOWS` in `src/models.ts`. An id missing from that table is 128000 tokens. Output is 16384 tokens. Every model accepts images.

When Pi refreshes models without a network, publish the last successful `Cursor.models.list` for that API key. If the list call fails, do the same when a saved list exists. A list call that does not answer within ten seconds counts as a failure, and the refresh honors the abort signal Pi passes. An empty list, a missing API key, or no saved list publishes only `grok-4.6`.

A catalog parameter named `reasoning`, `reasoning_effort`, `effort`, or `thinking` publishes `reasoning: true`. Use the first of those ids that lists values. Map a Pi thinking level onto the same catalog value when that value exists. Map `off` to `off`, then `none`, then `false`. Send the selected level as that parameter on `Agent.create` and `agent.send`. Omit the parameter when the selected level has no catalog value. A model with none of those parameters stays `reasoning: false`.

When the catalog lists `fast` as `false`, every request sends that value, at every thinking level.

When the catalog lists a `context` value equal to the published window, send that value on `Agent.create` and `agent.send`.

## Session

Keep one agent only while all of these stay true:

- The new transcript extends the previous one.
- The system prompt is unchanged.
- The model selection, tool presence, and API key are unchanged.

Otherwise dispose that agent and send the transcript again.

The first send is the transcript from `buildGrokBuildPrompt`. When that transcript is longer than the context window minus the output reserve, drop the oldest turns until it fits, and keep the latest user text. Later sends are the new user text only.

Leave thinking text out of a transcript sent again. Write each past tool call as `The <name> tool already ran with <json>.` Use the tool name and `JSON.stringify` of its arguments. Do not write `[tool name]` lines. Prefix an error tool result with `Error: `.

Image parts go on the SDK message and stay out of the transcript text. On a later turn, attach images from the new user messages only.

Dispose the agent on shutdown, abort, or a failed run.

Every message keeps at most one thinking block and one text block, each growing at its own content index. Grok Build interleaves thinking and text token runs, and a block per run rendered a reply as a collapsed thinking marker between every fragment of the answer, so both blocks stay open for the message's life and a delta on either block appends to it. A `thinking-completed` update ends nothing; the next `thinking-delta` continues the same block. A fragment still held when the message ends without a same-run continuation — a stop, an abort, an error, or a regenerated-answer cut — returns to that message as a closing thinking block and never opens a later turn. A tool-call close keeps its own hold: the fragment rides to the next provider call.

A `thinking-delta` that starts after this stream already streamed text is Grok Build regenerating the same answer, when either Grok Build ended the turn after that text and then continued the run on its own, or the rewrite arrives inside the same model step as the answer. Close the message with the streamed answer as `stop` and cancel the run, because one provider call is one Pi message and two drafts on it read as a duplicated reply. The cut does not fire while a tool set is announced or a call is parked, and not on the thinking of a later step while the turn never ended: a step that streamed a preamble and then tools is a continuation. Text the sink flushed from held at open never answers the cut; only text this sink streamed live does. Deltas after the cut are dropped, not held. The regenerating call never completes, so its usage stays off the message and the message keeps the catalog cost of the calls that completed.

A run the session cancels on purpose — the follow-up steer cancels the active run and keeps the agent — is marked before the cancel, and its late deltas are dropped, not held, whatever agent carried them. One late text delta on the next turn's open sink reads as a streamed answer, and the next run's first thinking then cuts the fresh message as a rewrite before it says anything.

A `turn-ended` that arrives while the message is closed and a delivered tool is still running is the same rewrite arriving between messages: Grok Build ended the turn and continued the run on its own, and the restart streams a second generation beside the resumed call, with no update naming its generation. The next provider call does not resume that run. It rejects the parked calls, disposes the agent, and sends the transcript again on a fresh run, so the two generations cannot merge into one message.

Every provider turn arms `TURN_DEADLINE_MS` (thirty minutes) at its start, and the first close of its sink disarms it. The deadline does not restart, and a clock that fires before the turn's sink opens re-arms instead of leaving the turn unbounded. The text a turn sends or steers into its run extends it once by the prefill allowance that text earns — its character count over `REPLAY_CHARS_PER_TOKEN`, capped at the context window, times `PREFILL_MS_PER_TOKEN` — because a first send near the window spends its whole prefill silent while the run is alive. A turn whose run never completes fails with a retryable error and the agent is disposed, so the session retries on a fresh agent. No clock fails a turn on update silence alone: a live run can spend minutes before its next update, and a dead child is the isolate supervisor's, which fails the turn in seconds. `PI_GROK_BUILD_TURN_DEADLINE_SECONDS` overrides the base bound for the process when it holds a positive number of seconds that rounds to at least a millisecond; any other value keeps `TURN_DEADLINE_MS`.

## One-off streams

The extension learns its session id at `session_start`. Pi's agent loop names the session on every session turn. A stream that names a different session, or none at all once the id is known, runs outside the session.

A one-off stream runs on its own throwaway SDK agent with `tools: []`, `emptyFs()`, and `settingSources: []`, and stores in a temporary directory deleted when the call settles. It sends no tools, so a one-off caller can never park a tool call. It never resolves or rejects the session's parked calls and never touches the session's agent, model-call accumulation, or the footer's cost state. Its usage is catalog-priced onto its own result message.

An aborted signal settles a one-off stream with `stopReason: "aborted"` and the aborted message. A failure settles with `stopReason: "error"` and the scrubbed error.

## Tools

When Pi has any active tool, `tools` is `["mcp"]` and that send passes every active Pi tool as `local.customTools`. Extension tools such as `agent` are included. When Pi has no active tool, `tools` is `[]`.

A custom tool call returns to Pi as `toolUse`. Pi runs the tool. The next provider call resolves the parked call with the result. Abort rejects the parked call and cancels the run.

Keep one model step's text and tool calls on the same message. Grok Build starts those calls before the sentence finishes. Leave the message open until the announced calls have parked and text has been quiet for 100ms (`FLUSH_QUIET_MS`), or until Grok Build sends `step-completed`. While `step-started` is open, the quiet timer does not deliver a short set. A count that is already met waits out that same quiet gap, including while the step is open, so a text callback after the tool list still joins this message. The SDK sends `step-completed` only after those tools finish. A tool-call close does not tear a sentence: each of the message's text and thinking blocks, when its tail does not end a sentence, gives that tail up at the close into the held buffers, the block keeps everything through the last sentence boundary (`tornTail`), and the close events carry the truncated block so live rendering retracts the fragment. The next provider call, which the parked call's result guarantees, opens with the fragment, so it joins the model's continuation as one sentence. A tail longer than `HOLD_TAIL_MAX_CHARS` (2000), a block with no sentence boundary, and a block ending at a paragraph break stay on the tool message. `step-completed` still delivers a short set that parked. A quiet step with no step events still delivers the calls that arrived, even when the announced count is higher, so the turn cannot stay on Working. A short set that is still short 8 seconds after the last parked call is delivered while the step is open. The missing call did not park, and step-completed does not arrive until the parked calls finish. A call that arrives after that delivery returns an error result, unless that call id is already parked or answered. A delivered argument set that misses a required field after translation is answered with its rejection error even after its step delivered. A retry of a parked call stays parked until its result arrives. A `step-completed` that arrives with the message's sink still open and nothing parked, while a call the step started never reached this session's executor — or a completed update arrived for a call whose started frame never did — fails the turn with a retryable error, whatever text streamed: the streamed text is a preamble the vanished call never fulfilled, and the rewrite that follows can concatenate a second generation onto it. The agent is disposed either way, because the run is continuing on results Pi never gave it and no delivery can close the sink, so the turn would ride to its deadline. The check waits for `step-completed` and never cuts on a completion alone, because the server can name a call complete before the executor sees it, and Grok Build sends `step-completed` only after the step's calls finish. Every delivery that reaches the executor counts as executed, including a rejection and a late call. One delivery without a call id disables the close for the life of the agent, because its started frame and its park cannot be correlated.

For `read`, `write`, `edit`, `grep`, `find`, and `ls`, deliver a string `file_path` as `path` when `path` is absent. When both are strings, Pi receives `path`.

A delivered argument set whose translated Pi records miss a required field of the tool's input schema never parks and never reaches Pi. The check runs after the provider's translation. An empty delivery keeps the error that names the required fields and says to send the parameters inside the arguments object of the tool call. A delivery that carries fields but misses required ones gets an error naming the missing fields. A schema with no required list, or every required field present after translation, parks as before. A delivery that is not an object, such as null, counts as empty. A rejected call counts toward the announced tool count of its step, so a sibling call that parked still delivers on the quiet gap rather than the stall. The credit is released when the set delivers, the step completes, or a new step opens; a repeated start inside one open step keeps the credit. A rejected call id stays answered until the agent is disposed: a repeated rejected delivery of that id returns an error result again and counts toward no set. A delivery with arguments under a rejected id parks and cancels that id's rejection credit, so a corrected retry reusing the id succeeds. A delivery with no tool call id cannot be deduped: it counts toward the set once for each delivery.

A `write` call that sends `contents` and omits `content` is delivered with that string as `content`. When both are strings, Pi receives `content`.

An `edit` whose hunks carry `path` or `file_path` is delivered as one edit per file. That path is the top-level `path`. The hunks do not keep `path` or `file_path`. A hunk that omits both uses the top-level path. Pi sees one edit per file. Grok Build still has one parked call. Join the Pi results back into that call.

The edit schema Grok Build sees includes `path` on each hunk. The description says to set that path, and that one call can change more than one file. A tool whose schema declares `path` gains this description suffix: ` Parameter names follow this schema exactly; the file location is "path".`

Shorten a tool result before its JSON encoding exceeds `GROK_BUILD_TOOL_RESULT_JSON_LIMIT_BYTES`, which is 11000. Grok Build spills a larger result onto an in-memory `/tmp/<uuid>.txt` that the host shell cannot open. Write the full text under the host temp directory `pi-grok-build-tool-output`, and name that path in the result.

A user message that arrives while a tool call is parked is steered into that run. Steer without waiting for the parked tool promise. Waiting first deadlocks. A new user message that includes images skips steer. When the run does not take the message, cancel that run. If every parked call already has a result, send only the new text on the same agent. If a parked call is still open, reject it and dispose the agent.

## Usage

Each assistant message records the model calls since the previous message. `totalTokens` is that message's latest call. `usage.cost` prices every call. On `message_end`, `input` and `cacheRead` become the latest call, because Pi treats that sum as one prompt and compacts a finished reply when it passes the window. Earlier calls are appended with `appendUsage`, which Pi does not send as context, so the footer still counts them. The assistant message keeps the price of every call. Cache tokens that do not fit inside a call's input count are priced at the cache rates on that message.

When the SDK reports a cost, set that message's provider total from the increase in raw cost cents, divided by 100, after subtracting catalog dollars already on screen for that agent. Raw cost is the plan burn the usage page reports as Included plus On-demand, so plan-included usage keeps its dollars. A cost whose raw cents are zero is a cost of zero and replaces the catalog estimate. A missing cost leaves that estimate. Raw cents only move up, so a later reading below the cents already applied, including zero, does not lower the footer. A new agent starts that mark at zero and does not subtract catalog dollars already stored on earlier messages. The replacement carries the catalog dollars it strands, so a later raw cost of zero cancels them and a positive reading does not. A session reset discards them. Still fill the input, output, and cache costs from the published rates. Do not replace a provider total with the rate total.

## Logs

Every temp artifact this package writes lives under the `pi-grok-build-` prefix owned by `src/temp-paths.ts`, except the tool-args debug log, whose default `/tmp/grok-build-tool-args-debug.jsonl` predates the prefix and keeps its name. A store directory dies with its isolate. The debug dumps and the trace file live until the system clears the temp directory, and nothing rotates them.

A log stays off unless its env var is set. A trimmed lower-case value of empty, `0`, `false`, `no`, or `off` leaves it off. A failed write is swallowed.

`GROK_BUILD_API_KEY` is the API key.

`PI_GROK_BUILD_TOOL_ARGS_DEBUG` appends one JSON line per custom tool call to `PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE`. The default path is `/tmp/grok-build-tool-args-debug.jsonl`. On Windows the file is that name under the temp directory. The line holds the arguments Grok Build delivered and the arguments Pi receives. A line for a call rejected for empty arguments carries `rejected: true`.

`PI_GROK_BUILD_TURN_TRACE` appends JSON lines to `PI_GROK_BUILD_TURN_TRACE_FILE`. The default path is `/tmp/pi-grok-build-turn-trace.jsonl`. On Windows the file is that name under the temp directory. Each line has `elapsedMs` from the stream open and `sinceMs` from the previous line. Text and thinking deltas collapse while the same delta type continues inside 1000ms. The delta text stays out of the log. An end line carries the count and the span once the burst lasts. A `tool-call-started` or `tool-call-completed` update line carries the call id and the tool's type, and a completed line also carries whether its tool call carried a result. A flush that moves a torn tail logs a `tail-held` line with its kind, its length, and that it moved at a close. A fragment returned to a closing message logs a `tail-returned` line. A tool call the SDK finished without this session's executor logs a `vanished-step` line with its call id, the tool's type, whether the completed update carried the tool's result, and the path of a dump file. That dump is a `pi-grok-build-vanished-call/<uuid>.json` file under the temp directory holding the call's started and completed tool call payloads, with the API key and Bearer tokens scrubbed, because occurrences are days apart and the payloads are the only record of what Grok Build ran server-side. The dump is written only while the trace is on, because the vanished-step line that names it is. A thinking fragment reopened by a later delta logs a `tail-rejoined` line, and one returned to a closing message logs a `tail-returned` line. Appends to that file run one at a time.

## Errors and output

Scrub the API key and a `Bearer` token out of errors. Replace the key with `[redacted]`. Replace a Bearer token with `Bearer [redacted]`.

An error that promises a retry carries a wording pi's retryable provider-error pattern matches (`server error`, `timed out`), because pi decides whether to auto-retry a failed turn by matching the error text against that pattern, and a wording that matches nothing leaves the turn failed with no retry.

Mute stderr, console, and plain stdout while an SDK call runs. Stdout that contains an escape character passes through. Terminal redraws use that character.

## Changelog

Record a feature, a behavior change, or a fix in `CHANGELOG.md` only when a person using the provider can observe it. Leave out work that only a maintainer sees. A README edit, a verification skill, and a change to this file are examples.

Under each version heading, include only the sections that have entries, in this order: `New Features`, `Breaking Changes`, `Added`, `Changed`, `Fixed`, `Removed`. A New Features bullet starts with a bold title, states the user-visible outcome, and links to the doc when one exists. Every other bullet is one change. State the behavior first and the reason second. A Fixed bullet starts with `Fixed`.

## Live proof

When the user reports abnormal behavior and asks why, whether it is a bug, or to fix it, follow `.agents/skills/reproduce-and-fix/SKILL.md`. That skill answers first, shows the bug in a normal Pi session in a new Rex tab before any edit, fixes it in a worktree, and verifies with the same prompts in the right pane. `.agents/skills/rex-live/SKILL.md` is how those panes run. Outside Rex, the skill uses `pi -p` for the repro and the same prompts again for the verify.

## Checks

Run `npm test`, `npm run typecheck`, and `npm run build`. The GitHub workflows run those commands.

The verify skill in `.agents/skills/verify/` drives this contract against real Grok Build calls. It covers tool forwarding, the model table, thinking, fast, agent reuse, the in-place rejection of a call whose delivered arguments miss required fields, multi-call usage totals. Run `verify.sh prepare` and `verify.sh doctor`, then the drive for the behavior you changed.

A behavior change that the types do not settle needs one real Grok Build call. Keep that call under $5. Use a short prompt. Read `usage.cost.total` when the SDK reports it. Do not send a second prompt if the first call already reached the cap.
