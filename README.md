# pi-provider-grok-build

This package is a [Pi](https://github.com/earendil-works/pi) provider for the models on your Grok Build account. It lists those models, keeps one local Grok Build agent for the session, and streams that agent's replies.

## Install

```sh
pi install git:github.com/bittopaz/pi-provider-grok-build
```

For one run, load it without installing.

```sh
pi -e git:github.com/bittopaz/pi-provider-grok-build
```

Append `@v0.0.9` to that address to pin this release. In a checkout of this repo, run `pi -e .`.

## Choose a model

Set `GROK_BUILD_API_KEY`, or run `/login` in Pi and choose Grok Build.

```sh
pi --model grok-build/grok-4.7
```

The id after `grok-build/` comes from your account's catalog. With no API key, or with nothing saved, the only model is `grok-4.6`. When a list is saved, Pi uses it if the network is off or the list call fails.

## Configure

The extension has no config file of its own. You configure it with the environment variables below and with Pi's own commands. It registers the `grok-build` provider and refreshes the model list from your account, so nothing else needs setup.

### Authentication

Set `GROK_BUILD_API_KEY`, or run `/login` in Pi and choose Grok Build. `/login` stores the key in Pi's credential store, and a stored key wins over the environment variable.

### Environment variables

| Variable | Effect | Default |
| --- | --- | --- |
| `GROK_BUILD_API_KEY` | The API key for your Grok Build account. A key stored by `/login` wins over this variable. | unset |
| `PI_GROK_BUILD_TOOL_ARGS_DEBUG` | Any value except `0`, `false`, `no`, and `off` logs every forwarded tool call as one JSON line, with the arguments as the model delivered them and as Pi receives them. | off |
| `PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE` | Where that log goes. | `grok-build-tool-args-debug.jsonl` under the temp directory |
| `PI_GROK_BUILD_TURN_TRACE` | Any value except `0`, `false`, `no`, and `off` logs one JSON line per turn milestone, with event timings. Delta text stays out of the log. | off |
| `PI_GROK_BUILD_TURN_TRACE_FILE` | Where that trace goes. | `pi-grok-build-turn-trace.jsonl` under the temp directory |

On Windows the two file defaults land under the Windows temp directory.

### Files

These are all the files the extension writes.

| File | Purpose |
| --- | --- |
| `~/.pi/agent/grok-build-model-list.json` | The model catalog, saved after every successful list. Pi reuses it while the network is off or a list call fails. Delete it any time. The next successful list rewrites it. |
| `<temp>/pi-grok-build-tool-output/` | A tool result whose JSON encoding exceeds 11,000 bytes is written here, and the model is told to read that file. |
| `<temp>/grok-build-tool-args-debug.jsonl` | The tool-argument log. Created only while `PI_GROK_BUILD_TOOL_ARGS_DEBUG` is set. |
| `<temp>/pi-grok-build-turn-trace.jsonl` | The turn trace. Created only while `PI_GROK_BUILD_TURN_TRACE` is set. |

The local Grok Build agent keeps its own session store in a temporary directory. That directory is deleted when the agent is disposed, so it never accumulates.

## What a session does

The agent sees an empty file tree. Your workspace, your Grok Build rules, and your Grok Build plugins stay out. Pi passes every active tool, including extension tools such as `agent`. Each call runs in Pi, and the result goes back to the model. With no active tools, the agent receives none. Escape rejects a waiting tool call and cancels the run.

The same agent stays across turns that only append. The first turn sends the transcript. Later turns send only the new user text. A shorter transcript, or one whose earlier turns differ, replaces that agent and sends the transcript again. That agent writes each past tool call as "The read tool already ran with ...". It leaves thinking text out.

Images go on the model request and stay out of the transcript text.

## Models

Grok Build does not report a context window, so this package publishes one. Output is 16,384 tokens. An id missing from the table is 128,000 tokens.

| Context tokens | Model ids |
| --- | --- |
| 200,000 | `composer-2.5`, `default`, `glm-5.2` |
| 256,000 | `grok-4.5`, `grok-4.6` |
| 262,144 | `kimi-k2.7-code` |
| 500,000 | `grok-4.7` |
| 1,000,000 | `glm-5p3`, `glm-5p3-flash` |
| 1,048,576 | `deepseek-v41-flash-1017`, `kimi-k3` |

When the catalog has a `context` value equal to that window, the request sends it.

If the catalog lists `reasoning`, `reasoning_effort`, `effort`, or `thinking`, the thinking picker uses that parameter's values. Off sends the first of `off`, `none`, and `false` that the catalog lists. A model with none of those parameters has thinking off.

When the catalog lists `fast` as `false`, every request sends `fast=false`, at every thinking level.

## Develop

On Node 24, use 24.22.3 or newer. Node 26 and later need 26.13.1 or newer. Node 25 is outside the supported range. With [mise](https://mise.jdx.dev), `mise install` installs the pinned Node.

```sh
npm test
npm run typecheck
npm run build
```

Commit a non-empty `## [Unreleased]` section in `CHANGELOG.md` first. Match the sections already in that file. Run `mise run release 0.0.5` with the version you are shipping. The task dates that entry, bumps the version, runs the checks, tags, and pushes `main` and the tag. The tag push creates the GitHub Release.

This package is a renamed fork of [pi-cursor-sdk](https://github.com/fitchmultz/pi-cursor-sdk). It was previously published as [pi-provider-cursor](https://github.com/bittopaz/pi-provider-cursor), before Cursor became Grok Build.
