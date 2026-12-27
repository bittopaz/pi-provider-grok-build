# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-27

### Breaking Changes

- The catalog's `default` entry is no longer offered as a model. The three Auto entries replace it, and the isolate's injected validation catalog now lists `auto-smart` with an `optimize_for` parameter, so Agent.create accepts the Auto selections offline.

### Added

- Added turn-trace events for the interleave shape. An `interleave` line marks a step whose answer text was followed by thinking with no tool set announced, and `interleave-text` records a scrubbed prefix of the text that follows, so the next occurrence shows at a glance whether the generation continued or restarted.
- Added an `unfulfilled-listing` turn-trace line for tool calls a step announced but never delivered. Grok Build refuses a tool call before invoking it when the model emits the arguments as a JSON string instead of an object, feeds its parse error back to the model inside the run, and never starts the call, so the step completes with nothing parked or executed and the loss showed only as listed counts outrunning started counts. One glm-5p3 session lost 4 of 94 calls this way and fell back to computing its edit payload through bash. The line names the shortfall per step, with the calls the step listed and the calls that reached the executor. A replayed call counts as delivered, so the replay a resumed turn rides emits no line. The backend's own tool-discovery calls are announced the same way and never reach the executor, so a lone line before a tool's first delivery marks discovery, not a loss; a refusal shows as lines on consecutive steps while the model re-emits the same tool.
- Added Grok Build's Auto selection as three models: `auto-smart-cost` (Auto (Cost)), `auto-smart-balance` (Auto (Balance)), and `auto-smart-intelligence` (Auto (Intelligence)). Each entry fixes its effort mode and sends it as the Router contract's `optimize_for` parameter on every request, because Pi's own `/thinking` level names cannot carry the modes. The Balance entry's id spells the product label (`auto-smart-balance`); the value on the wire stays `balanced`. Turns bill at the routed model's list price; the backend reports each turn's total cost and the provider passes it through, while the per-million rate fields stay $0 because the routed model is unknown when the list is priced. A pinned `grok-build/auto-smart-<mode>` also works before the first catalog load, when Pi resolves it to a bare custom model: the provider maps its own id to the Router contract, so the fresh-install run of the documented command succeeds.

### Changed

- A tool call the backend finished itself no longer fails the turn. Grok Build can parse a malformed model emission into a well-formed-looking invocation, run it server-side, and report the call started and completed with an error result while the session's executor never sees it; every observed case was a glm-5p3 call whose arguments were glued into the tool name. The vanished-step close used to cancel the whole run and let Pi replay the turn, which recovered every time but cost a full turn replay. The completed update's result is the fact that the backend already answered the model, so the run goes on without Pi: the model retries the call in a later step (the shape a pre-invocation refusal already shows) or answers with text, and the sink stays open for either. A call with no completed result can still leave the run waiting on a delivery that never comes, so that one still fails the turn. The `vanished-step` trace line gains `recovered: true` for the stand-down and still dumps the call's payloads.
- A finished turn now closes before its bill is read. The provider used to hold the turn open between the run finishing and `getUsage` returning the billed cost, which kept Pi in "Working" for the 0.5-3s the billing roundtrip took after the reply was already on screen. The turn now pushes `done` as soon as the run finishes, and the bill lands afterwards as a `grok-build-bill` usage entry: the footer still converges to the billed cents, the entry persists across a session reload (a rewrite of the already-saved message would not), and it never enters the model context. The message itself keeps its catalog estimate, so the footer is the sum of message totals plus bill entries. A bill from an agent the session disposed or replaced is still dropped, and a turn that starts before the previous bill arrives is absorbed, because the correction reads the catalog counters at resolution time. A session that shuts down right after a turn, print mode exiting for example, waits for the reading still in flight, bounded at five seconds, so that turn's bill is recorded too.

### Fixed

- Fixed large tool results by removing the tool-result clip and letting Grok Build handle them. The clip existed because the backend spilled results over 12KB onto an in-memory /tmp path the shell could not open, so the provider clipped to 11000 bytes and wrote its own host copy. The backend now keeps results up to 40000 bytes inline and spills larger ones to a real file under ~/.cursor/projects/<cwd>/agent-tools/ that the model can read back, so the provider no longer duplicates that threshold. The agent isolate runs on the real filesystem for this, with settings and file-based MCP discovery still disabled, verified live: project hooks and .cursor/mcp.json do not load. A model that reads a spilled file whole gets another spill, so results over the backend threshold still need chunked reads. The real filesystem also lets the backend add the workspace git status (branch and dirty state) to the model context, which the in-memory filesystem used to suppress; project hooks, .cursor/mcp.json servers, and .cursor/skills skills still do not load, all verified live.
- Fixed the regeneration cut that fired inside a live model step, after it ended two real sessions mid-work right after the model announced its next action, such as "Let me write the code." Grok Build can resume a stalled step with thinking after the step already streamed answer text; the resumption was never observed to completion and no confirmed same-step rewrite appears in the trace, so that thinking and the text that follows now stay on the message, and a regeneration is cut only after Grok Build ended the turn. A true same-step rewrite, if one ever occurs, now leaves both drafts concatenated on one message, and the `interleave` and `interleave-text` trace events settle which case the next occurrence is.

## [0.1.5] - 2026-12-21

### Added

- Added `PI_GROK_BUILD_TURN_DEADLINE_SECONDS`, which moves the base turn deadline per process in seconds, so a live session can be tuned without a release. A positive value that rounds to at least a millisecond wins over the built-in thirty minutes; any other value keeps it.
- Added a record of a vanished tool call. When Grok Build finishes a tool call without ever running it through the session, the turn-trace `vanished-step` line now names the tool and whether its completed update carried a result, and writes the call's started and completed payloads to a scrubbed `pi-grok-build-vanished-call/<uuid>.json` file under the temp directory, so the next occurrence shows what the server ran instead of leaving only a call id.

### Changed

- Changed the turn deadline from ten minutes to thirty minutes. A max-thinking glm turn can stream thinking for longer than ten minutes while its run is alive and still working: one classification turn streamed 245k characters of thinking inside ten minutes and was cut mid-thought, and every retry was cut the same way, so the whole session died retrying. A turn that thinks for twenty minutes now completes instead of failing and re-billing the retry.
- Changed a turn whose tool call completed without its started frame ever arriving to fail fast with a retryable error, so the session retries on a fresh agent. Such a turn was invisible to the vanished-call check and rode the turn deadline, because no delivery could ever close its message.

## [0.1.4] - 2026-12-20

### Changed

- Changed a first run on a fresh API key so a failed model-catalog request no longer fails the turn at boot. With SDK 1.6.0 the agent is created without the catalog, so the turn completes when only the catalog endpoint was down, and fails at its first model call when the backend is down.

### Fixed

- Fixed a pi package install failing on a host that installs the package without its dev dependencies. The pi runtime packages are supplied by pi's extension loader, but were declared as dev dependencies with a versioned peer range the loader does not map; they are now peer dependencies with a `*` range, as pi requires.
- Fixed the first turn on such a host failing in the isolate child host, whose lazy import escapes the loader's mapping; it now receives the agent directory from its caller and imports nothing from pi.
- Fixed every session's first turn on a pi install falling back to an in-process agent with a warning. The isolate child loads the protocol module, which had come to import a host package the child cannot resolve, so it died at boot; the extension entry now wires the agent directory in instead.

## [0.1.3] - 2026-12-19

### Fixed

- Fixed a first send near the context window failing with `Grok Build turn timed out: no completion for 600s` while the model was still prefilling. The turn deadline now grows by a prefill allowance scaled to the text a turn sends, so a near-window prefill completes instead of failing and re-billing the retry.
- Fixed a turn failing with `Grok Build run timed out: no updates for 120s` while the model was still working. The silence clock is gone; a quiet run rides the turn deadline, and a dead agent is still failed in seconds by the isolate supervisor.

## [0.1.2] - 2026-12-17

### Added

- Added the raw frame to a protocol failure report. When the isolate dies on a frame it does not recognize, the frame is written to `pi-grok-build-protocol-frame/<uuid>.json` under the temp directory, scrubbed of the API key and Bearer tokens, and named in the error.

### Changed

- Changed the session footer to reconcile each turn against the server's raw token spend instead of the amount charged beyond the plan, so calls covered by the plan keep their dollars instead of collapsing the footer to $0.

### Fixed

- Fixed a reply shattering into fragments when the model interleaved thinking with text; a message now keeps one thinking block and one text block.
- Fixed a follow-up answer ending at its first words when the cancelled run kept streaming into it; late output from a cancelled run is now routed back to that run and dropped.
- Fixed a truncated reply when a follow-up message arrived while a tool call was still open; a run cancelled on purpose is now marked before the cancel, so its late output is dropped.
- Fixed a thinking sentence staying torn when the model interrupted it with a visible reply; the interrupted fragment is held off the message and reopened when the thinking continues.
- Fixed a sentence torn by a tool call staying torn when it ended on a quote, apostrophe, or backtick; such a fragment is now held off the tool message too.
- Fixed a turn waiting forever when its run neither completed nor died. Every turn now carries a ten-minute deadline, disarmed by its first delivered message; a turn that never completes fails with a retryable error and retries on a fresh agent.
- Fixed a turn stalling until its deadline, or ending as if it were done, when Grok Build finished a tool call without ever running it through the session; such a step now fails the turn with a retryable error, and the session replays it on a fresh run.
- Fixed a turn hanging before its first token when the model list request wedged; a refresh now falls back to the saved catalog after ten seconds and honors Pi's abort signal.
- Fixed a turn failing with `Grok Build agent isolate was not ready` on a slow network; the agent now boots from the saved catalog with no network, and the boot budget clears the SDK's catalog-fetch ceiling.
- Fixed a turn failing with `Grok Build agent isolate sent an unrecognized frame` when a tool result carried an image; every byte shape the SDK reports is now repaired at the frame boundary.
- Fixed a wedged agent staying alive on Windows; the kill no longer relies on a POSIX process group.
- Fixed the footer showing a small cost on a session whose calls cost nothing; an agent switch now carries earlier estimates forward, so a zero bill cancels them.

## [0.1.1] - 2026-12-13

### Fixed

- Fixed a source install failing on a machine whose npm uses a registry mirror; the package's `.npmrc` no longer pins `registry.npmjs.org`.
- Fixed the extension failing to load from a fresh source install with `Cannot find module 'zod'`; `zod` is a direct dependency again.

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

- Fixed a Grok Build agent that stops answering freezing the whole session; the agent runs in its own process, and a stuck one is killed so the session can retry on a fresh agent.
- Fixed an assistant sentence torn across a tool call; a text or thinking tail that does not end a sentence now moves to the next message, so the continuation reads as one sentence.
- Fixed an agent reply appearing twice when Grok Build regenerates its answer; the reply keeps the streamed answer and the rewrite is cancelled.
- Fixed a resumed turn never finishing when Grok Build ends its turn without a reply and starts rewriting on its own; a regeneration storm with no reply now closes the message as an error and retries instead of hanging.
- Fixed thinking blocks reading as two answers woven together when Grok Build continued a run beside an in-flight tool call; the run is now cancelled and replayed on a fresh run instead of resumed.

## [0.0.9] - 2026-12-07

### Changed

- Changed the Pi floor to 1.8.0: the peer dependencies now require `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` 1.8.0 or newer.

### Fixed

- Fixed auto-compact on a finished reply whose latest call still fits the window; a reply now reports its latest call as its prompt, while earlier calls stay session usage in the footer and the dollar total.
- Fixed a one-off completion taking over the session's agent, re-billing the transcript on the next turn, advertising the session's tools to a caller that cannot run them, and stranding a user turn that arrived during the call; a one-off call now runs on its own throwaway agent and cannot touch session state.

### Removed

- Removed the unused `zod` direct dependency; the SDK brings its own copy.
- Removed the `./side-request` export and `completeCursorSideRequest`; call `ctx.modelRegistry.complete()` on the registered provider instead.

## [0.0.8] - 2026-12-05

### Fixed

- Fixed a tool call whose delivered arguments miss a required field by answering it directly with an error naming the fields, so the model corrects the call in the same run.
- Fixed an empty or mis-nested tool call landing in the transcript or stalling its step; such calls are answered directly with an error naming the required fields, and a rejected call id stays answered for the life of the agent, so redeliveries and corrected retries behave.
- Fixed a new question being ignored when a fresh agent replays a transcript longer than the context window; the replay now drops the oldest turns until the latest user text fits.

## [0.0.7] - 2026-12-03

### Fixed

- Fixed a turn staying on Working when Cursor lists a tool call that never starts beside one that does; parked calls are delivered after 8 seconds instead of waiting for `step-completed`.
- Fixed the footer dollar total when Cursor reports a bill; the bill replaces the catalog estimate on screen, a charge of zero does too, a missing cost leaves it, and a new agent starts from zero.
- Fixed a tool step that recorded its tokens and showed $0, and a turn that kept every call on the final message; each assistant message now records the calls since the previous one.
- Fixed cache tokens that do not fit in the input count being dropped; they stay on the message and are priced at the cache rates.

## [0.0.6] - 2026-12-02

### Fixed

- Fixed an assistant sentence that split onto the next reply when announced tool calls closed the message before the rest of the sentence arrived.
- Fixed a turn staying on Working after every announced tool call had parked; the announced set is delivered while the step is open.

## [0.0.5] - 2026-12-02

### Fixed

- Fixed a tool call that starts before the model step completes being dropped; the quiet gap now waits while the step is open, and `step-completed` delivers the calls that parked.
- Fixed a repeated delivery of a parked tool call rejecting that call; the parked call stays until its result arrives.

## [0.0.4] - 2026-11-30

### Added

- Added a turn-trace log: setting `PI_CURSOR_TURN_TRACE` appends one JSON line per turn milestone to `PI_CURSOR_TURN_TRACE_FILE` (default `/tmp/pi-cursor-turn-trace.jsonl`), with `elapsedMs` and `sinceMs` so a long turn can be split into the wait before the first event and the span of a burst.

### Fixed

- Fixed a later thinking segment appending onto the earlier one after `thinking-completed`.
- Fixed turn-trace lines appending out of order; appends now run one at a time.
- Fixed a step staying open when Cursor announces more tool calls than it parks; the quiet gap delivers the calls that arrived.
- Fixed an `edit` of more than one file failing with `Could not find edits[N]`; each hunk now names its own file.
- Fixed an assistant sentence that split around a tool result; the toolUse message keeps the whole sentence.
- Fixed `write` calls that send `contents` and omit `content` failing validation; the provider renames it.
- Fixed a user message that arrives during a parked tool call disposing the agent; the message is steered into the active run.
- Fixed `edit` calls that put `path` only on the hunks failing validation; each file is delivered as its own edit.

## [0.0.3] - 2026-11-29

### New Features

- **[Tool-argument debug log](README.md#environment-variables):** set `PI_CURSOR_TOOL_ARGS_DEBUG` to append one JSON line per forwarded tool call, with the arguments as the Cursor agent delivered them and after the `file_path` to `path` translation.

### Changed

- Tools whose input schema declares a `path` property now carry a one-sentence reminder in their description, because models trained on Cursor's `file_path` convention sometimes drop the parameter.

### Fixed

- Fixed footer token totals and catalog cost counting only the latest model call in a turn, which undercounted a tool loop; every call in the turn is now included.
- Fixed spilled tool results coming back as an in-memory `/tmp/<uuid>.txt` the next shell command cannot open; the result is shortened before it returns, and the full text is written under `pi-cursor-tool-output` at the path the result names.

## [0.0.2] - 2026-11-28

### New Features

- **[Third-party model cost](README.md#choose-a-model):** Kimi, GLM, and DeepSeek turns show an estimated cost at the API list prices Cursor publishes, instead of $0.

## [0.0.1] - 2026-11-28

### New Features

- **[Cursor provider](README.md#choose-a-model):** lists models from the account catalog, keeps one local agent for the session, streams its replies, and reports billed cost per turn. See [Install](README.md#install).
- **[Tools, thinking, and fast](README.md#choose-a-model):** Pi's active tools are forwarded to the model, thinking levels map onto each model's reasoning parameter, and requests send `fast=false` when the catalog lists it.
- **[Side requests](src/side-stream.ts):** extensions can run one-off completions outside the chat stream.
