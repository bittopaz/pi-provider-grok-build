# Changelog

## [Unreleased]

### Added

- Added the raw frame to a protocol death. The isolate host writes an unrecognized child frame to a `pi-grok-build-protocol-frame/<uuid>.json` file under the temp directory, with the API key and Bearer tokens scrubbed, and names that file in the error, so a protocol break leaves evidence of its cause.

### Changed

- Changed the session footer to reconcile each turn against the server's raw token cost, the Included plus On-demand spend the usage page reports, instead of the amount charged beyond the plan. Plan-included usage keeps its dollars on the footer now, so the footer tracks the usage page's spend instead of collapsing to $0 while the plan covers the calls.

### Fixed

- Fixed a turn riding its ten-minute deadline, or ending as if it were done, when Grok Build finished a tool call without ever running it through the session. The SDK can start and complete a call without invoking the custom tool, so Pi never saw the call, no delivery could close the message, and the model kept going on results Pi never gave it. The close kept the streamed text as a normal stop — silently dropping the announced work, with the model's rewrite concatenated onto the preamble — or failed the turn with an error whose wording pi's retry classifier did not match, so the promised retry never happened and the turn stayed failed until the user continued it. A step whose started calls never reach the executor now fails the turn with a server-error wording pi classifies as retryable and disposes the agent, so the session replays the turn on a fresh run. The close waits for the step to complete and never cuts on a completion alone, because the server can name a call complete long before the executor sees it.
- Fixed a reply that a follow-up steer left truncated to its first words. The steer cancels the active run and keeps the agent, but Grok Build's generation keeps streaming after the cancel, and the isolate host delivered every child delta frame to the newest send's callback instead of the send whose run produced it, so the cancelled run's thinking streamed into the follow-up answer and the next leaked thinking segment read as a rewrite, closing the live reply as `stop` mid-sentence with no usage. Delta frames now route to the send whose id they carry, so a cancelled run's late deltas reach the cancelled-run guard and are dropped, and the follow-up answer completes whole.
- Fixed a reply shattering into fragments when Grok Build interleaved thinking with text. Each token run opened its own content block, so pi rendered a collapsed thinking marker between every few words of the answer; a message now keeps one thinking block and one text block, and the reply reads whole.
- Fixed a reply arriving truncated, or its turn ending early, when a mid-generation interleave followed a parked tool call. The follow-up steer cancels the active run and keeps the agent, and that cancelled run's late deltas still passed the agent identity check, so one late text delta read as the reply and the next run's first thinking cut the fresh message as a rewrite before it said anything. A run the session cancels on purpose is now marked before the cancel, and its late deltas are dropped, so the turn that follows completes on the new run's answer.
- Fixed a provider turn waiting forever when its run neither completed nor died, which kept pi on Working through an 82-minute service stall. The silence clock restarts on every update, so a run that only trickles, or a turn wedged before its sink opens, never trips it. Every provider turn now arms a ten-minute deadline that the first close of its sink disarms, and a turn that never completes fails with a retryable error and disposes the agent, so the session retries on a fresh one.
- Fixed a thinking sentence staying torn when the model interrupted it with a visible reply. Grok Build sometimes stops its thinking mid-sentence, streams a status line, and resumes the same sentence; the interrupted fragment is now held off the message and reopened when the thinking continues, so the sentence reads whole in one block. A fragment the thinking never resumes stays on the message it belongs to.
- Fixed a turn failing with `Grok Build agent isolate was not ready` when the network to Grok Build was slow. `Agent.create` fetches the model catalog and waits out its own ten-second ceiling before creating the agent unchecked, so the isolate's five-second boot budget killed healthy boots while that fetch stalled. The child now receives the saved model catalog for the API key and needs no network to boot, and the boot budget clears the ten-second ceiling for a first run with nothing saved.
- Fixed a turn hanging before its first token when the model list request wedged. A refresh stopped waiting for `Cursor.models.list` forever; it now falls back to the saved catalog after ten seconds and honors Pi's abort signal.
- Fixed the session footer keeping catalog dollars a later raw cost of zero should have cancelled. An agent replacement discarded the catalog already streamed to closed messages, so a session whose calls cost nothing at raw cost still showed a small cost. A replacement now carries those dollars and a later raw cost of zero cancels them.
- Fixed a thinking or text sentence that was torn by a tool call staying torn when it ended on a quote character. A trailing quote, apostrophe, or backtick reads as mid-word — as when the model streams `it` and continues `s a closure` after the tool result — so that fragment is held off the tool message now and the continuation reads as one sentence.
- Fixed a wedged Grok Build agent staying alive on Windows. The kill used a POSIX process group, which Windows does not have, so it reported the process gone and left it running. The child is now killed directly on Windows, so a wedged turn clears and the session can retry.
- Fixed a turn failing with `Grok Build agent isolate sent an unrecognized frame` when a tool result carried an image. The SDK reports that image as protobuf bytes, including inside a nested task update, and its local agent store JSON round-trips those bytes into a `{ type: "Buffer", data: [...] }` object, while its schema requires a base64 string, so the isolate host read the frame as a protocol break and killed the agent. Every byte shape is repaired at the frame boundary, and a value that is not bytes stays unrecognized, so the turn continues on the model's answer.

## [0.1.1] - 2026-12-13

### Fixed

- Fixed a source install failing on a machine whose npm uses a registry mirror. The package's own `.npmrc` pinned `registry.npmjs.org`, which outranked the machine's configured registry, so Pi's install could not fetch the dependencies through the mirror. The pin is gone and installs use the machine's own registry.
- Fixed the extension failing to load from a fresh source install with `Cannot find module 'zod'`. The SDK needs `zod` at runtime, Pi installs without peer auto-install, and the build's dependency prune dropped it. `zod` is a direct dependency again.


## [0.1.0] - 2026-12-13

### Breaking Changes

- Model ids are `grok-build/<model>` (for example `grok-build/grok-4.7`, formerly `cursor/grok-4.7`). Pi config and model lists that named `cursor` have to use `grok-build`, because the provider id changed from `cursor` to `grok-build`.
- The package is [pi-provider-grok-build](https://github.com/bittopaz/pi-provider-grok-build). It was renamed from [pi-provider-cursor](https://github.com/bittopaz/pi-provider-cursor).
- The API key variable is `GROK_BUILD_API_KEY`. A key set as `CURSOR_API_KEY` no longer authenticates.
- The debug variables are `PI_GROK_BUILD_TOOL_ARGS_DEBUG`, `PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE`, `PI_GROK_BUILD_TURN_TRACE`, and `PI_GROK_BUILD_TURN_TRACE_FILE`. The pre-rename `PI_CURSOR_*` names no longer enable the logs.
- The model-list cache file is `grok-build-model-list.json`. A catalog saved as `cursor-sdk-model-list.json` is ignored.

### Changed

- The tool-output spill directory is `pi-grok-build-tool-output`, because the directory follows the renamed package.

### Fixed

- Fixed a Grok Build agent that stops answering freezing the whole session. The agent runs in its own process. If that process stops responding, it is killed and the turn fails so the session can retry on a fresh agent. A reply that stays open with no update for two minutes is killed the same way.

- Fixed an assistant sentence torn across a tool call. Grok Build starts tool calls mid-sentence and the continuation streams only after the result, so the message closed on a fragment and the rest landed on the next reply. A text or thinking tail that does not end a sentence now moves to the next message, which opens with the fragment, so the continuation reads as one sentence and the tool call sits after finished prose.

- Fixed an agent reply appearing twice when Grok Build regenerates its answer. A rewrite can arrive inside the same model call or in a turn Grok Build continues on its own, and both drafts landed on one Pi message. The reply now keeps the streamed answer, the rewrite is cancelled, and a tool step that is still announced is not mistaken for a rewrite.
- Fixed a resumed turn never finishing when Grok Build ends its turn without a reply and starts rewriting on its own. `turn-ended` was recorded only after text streamed, so a thinking-only regeneration storm never armed the cut and the run waited forever. `turn-ended` now records the turn whenever no parked call owns the step and clears an announced set that can no longer park; the cut keeps the streamed answer when one exists, and a storm with no reply closes the message as an error and cancels the run so the session retries instead of hanging.
- Fixed thinking blocks reading as two answers woven together when Grok Build ends its turn while a tool call is in flight and continues the run on its own. The restart streams a second generation beside the resumed call, and no update names its generation, so both merged into one message. A turn that ends with a delivered tool still running now marks the run rewritten: the next call rejects the parked calls, cancels the run, and replays the transcript on a fresh run instead of resuming it.

## [0.0.9] - 2026-12-07

### Changed

- Changed the Pi floor to 1.8.0: the peer dependencies now require `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` 1.8.0 or newer, because the package is developed and tested against that release.

### Fixed

- Fixed auto-compact on a finished reply whose latest call still fits the window. Pi reads input plus cache read as that reply's prompt, and a tool loop was reporting the sum of every call there. The reply keeps the latest prompt. Earlier calls are session usage, so the footer still counts them and the dollar total still prices them.
- Fixed a one-off completion (`ctx.modelRegistry.streamSimple` or `complete` on the registered provider) taking over the session's Cursor agent: it disposed the warm agent so the next turn replayed and re-billed the whole transcript, advertised the session's tools to a caller that cannot run them, and a user turn arriving during the call left it stranded forever. A one-off call now runs on its own throwaway agent with no tools and cannot touch session state.

### Removed

- Removed the unused `zod` direct dependency. The SDK brings its own copy, so installs are one package smaller.
- Removed the `./side-request` export and `completeCursorSideRequest`. An extension that needs a one-off Cursor completion calls `ctx.modelRegistry.complete()` on the registered `cursor` provider instead, which resolves the API key and returns the usage on the final message.

## [0.0.8] - 2026-12-05

### Fixed

- Fixed a tool call whose delivered arguments miss a required field by answering it directly with an error naming the fields, so no failed tool call lands in the transcript and the model corrects the call in the same run.
- Fixed an empty tool call landing in the transcript when the model nests a tool's parameters outside the arguments object and Cursor delivers no arguments. The call is answered directly with an error naming the required fields, so the model can correct the call in the same run, and a rejected call counts toward the step's announced count, so a sibling call that parked still delivers on the quiet gap rather than the 8-second stall. A rejected call id stays answered for the life of the agent and a delivery with arguments under a rejected id parks and cancels its credit, so a redelivery after its step ended cannot cut a later step's set and a corrected retry reusing the id succeeds. A delivery with no tool call id counts once per delivery, and a delivery that is not an object, such as null, counts as empty. An empty call is answered with its rejection error even after its step delivered. A repeated start inside one open step keeps a rejected call's credit, so a parked sibling still delivers on the quiet gap rather than the 8-second stall.
- Fixed a new question being ignored when a fresh agent replays a transcript longer than the context window. The replay drops the oldest turns until the latest user text fits, because a head cut was leaving the model on an older task.

## [0.0.7] - 2026-12-03

### Fixed

- Fixed a turn staying on Working when Cursor lists a tool call that never starts beside one that does. The calls that parked are delivered after 8 seconds, which is longer than the gap a later call in that step has taken to start. `step-completed` does not arrive until those calls finish.
- Fixed the footer dollar total when Cursor reports a bill. The bill replaces catalog prices already on screen, and a charge of zero does too. A missing cost leaves the catalog estimate. Charged cents only move up. A new agent starts from zero. An aborted step that was already shown stays counted, so the next bill replaces it.
- Fixed a tool step that recorded its tokens and showed $0, and a turn that kept every call on the final message. Each assistant message records the calls since the previous one and is priced after the agent is created. Its context total stays that message's latest call.
- Fixed cache tokens that do not fit in the input count being dropped. Those tokens stay on the message and are priced at the cache rates.

## [0.0.6] - 2026-12-02

### Fixed

- Fixed an assistant sentence that split onto the next reply. The announced tool calls closed the message on the next microtask, before the rest of the sentence arrived.
- Fixed a turn staying on Working after every announced tool call had parked. The SDK completes the model step only after those tools finish, so waiting for `step-completed` never delivered them. The announced set is delivered while the step is open. A short set still waits.

## [0.0.5] - 2026-12-02

### Fixed

- Fixed a tool call that starts before the model step completes being dropped. The 100ms quiet gap was closing the step while Cursor still had it open, so the call returned "arrived after its step was delivered" and a later read saw a file the write never created. The quiet gap now waits while the step is open, and `step-completed` delivers the calls that parked.
- Fixed a repeated delivery of a parked tool call rejecting that call. Cursor shares one result for the same tool call, so the parked call stays until its result arrives.

## [0.0.4] - 2026-11-30

### Added

- Setting `PI_CURSOR_TURN_TRACE` to any value but `0`, `false`, `no`, or `off` appends a JSON line per turn milestone to `PI_CURSOR_TURN_TRACE_FILE`, defaulting to `/tmp/pi-cursor-turn-trace.jsonl` (the same name under the Windows temp directory). Each line has `elapsedMs` from the stream open and `sinceMs` from the previous line, so a long `durationMs` can be split into the wait before the first Cursor event and the span of a text or thinking burst. Delta text stays out of the log. A failed write is swallowed.

### Fixed

- Fixed a later thinking segment appending onto the earlier one. Cursor ends a segment with `thinking-completed`, and the next deltas were written into the same block.
- Fixed turn-trace lines appending out of order. A burst-end line and the next milestone started together, and the later append could finish first. Appends to the trace file now run one at a time.
- Fixed a step staying open when Cursor announces more tool calls than it parks. The quiet gap delivers the calls that arrived, and a new call after that step settles as an error.
- Fixed an `edit` of more than one file failing with `Could not find edits[N]`. Each hunk names its own file, because every hunk was applied to the top-level path.
- Fixed an assistant sentence that split around a tool result. The toolUse message keeps the whole sentence, because Cursor starts the tool calls before the sentence finishes.
- Fixed `write` calls that send `contents` and omit `content` failing validation. The provider renames `contents` to `content`.
- Fixed a user message that arrives during a parked tool call disposing the agent. The message is steered into the active run.
- Fixed `edit` calls that put `path` only on the hunks failing validation. Each file is delivered as its own edit.

## [0.0.3] - 2026-11-29

### New Features

- **Tool-argument debug log**: set `PI_CURSOR_TOOL_ARGS_DEBUG` to append one JSON line per forwarded tool call, with the arguments as the Cursor agent delivered them and after the `file_path` to `path` translation.

### Added

- Setting `PI_CURSOR_TOOL_ARGS_DEBUG` to any value but `0`, `false`, `no`, or `off` appends one JSON line per forwarded tool call to `PI_CURSOR_TOOL_ARGS_DEBUG_FILE`, defaulting to `/tmp/cursor-tool-args-debug.jsonl` (the same name under the Windows temp directory). Each line records the arguments as the Cursor agent delivered them and after the `file_path` to `path` translation, so a model that omitted the file parameter can be told apart from a delivery that lost it after emission. The lines hold full tool arguments, so the log stays opt-in.

### Changed

- Tools whose input schema declares a `path` property carry a one-sentence reminder in their description that the file location parameter is `path`. Cursor's native tools name it `file_path`, and models trained on that convention sometimes drop the parameter from custom tool calls instead of translating it.

### Fixed

- Fixed footer token totals and catalog cost counting only the latest model call in a turn, which undercounted a tool loop. Every call in the turn is included. The context percentage still uses the latest call.
- Fixed tool results whose JSON exceeds Cursor's 12KB spill threshold coming back as an in-memory `/tmp/<uuid>.txt`, which the next shell command cannot open. The result is shortened before it returns to the agent, and the full text is written under the host temp directory `pi-cursor-tool-output` at the path the result names.

## [0.0.2] - 2026-11-28

### New Features

- **Third-party model cost**: Kimi, GLM, and DeepSeek turns show an estimated cost at the API list prices Cursor publishes, instead of $0.

### Added

- Third-party models report an estimated per-turn cost. Kimi, GLM, and DeepSeek models are priced at the API list prices Cursor publishes for third-party models, instead of falling back to $0.

## [0.0.1] - 2026-11-28

### New Features

- **Cursor provider**: lists models from the account catalog, keeps one local agent for the session, and streams its replies. See [Install](README.md#install) and [What a session does](README.md#what-a-session-does).
- **Tools, thinking, and fast**: Pi's active tools are forwarded to the model, thinking levels map onto each model's reasoning parameter, and requests send `fast=false` when the catalog lists it. See [What a session does](README.md#what-a-session-does) and [Models](README.md#models).
- **Side requests**: extensions can run one-off completions outside the chat stream. See [Side requests](README.md#side-requests).

### Added

- The provider lists Cursor models from the account's catalog, keeps one local agent for the session, and streams its replies.
- Pi's active tools are forwarded to the model.
- Thinking levels map onto each model's reasoning parameter.
- Requests send `fast=false` when the catalog lists it.
- Billed cost is reported per turn.
- Extensions can run one-off completions through the `pi-provider-cursor/side-request` export.
