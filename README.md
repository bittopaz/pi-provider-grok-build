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

Append `@v0.1.5` to that address to pin this release. In a checkout of this repo, run `pi -e .`.

## Choose a model

Set `GROK_BUILD_API_KEY`, or run `/login` in Pi and choose Grok Build.

```sh
pi --model grok-build/grok-4.7
```

Auto, Grok Build's automatic model selection, appears as three models:
`auto-smart-cost` (Auto (Cost)), `auto-smart-balance` (Auto (Balance)), and
`auto-smart-intelligence` (Auto (Intelligence)).

```sh
pi --model grok-build/auto-smart-balance
```

Each entry fixes its effort mode, so Pi's `/thinking` levels do not apply to
it. Every request sends the mode as the Router contract's `optimize_for`
parameter; Balance is the label, `balanced` the value on the wire, and the
label's spelling the model id (`auto-smart-balance`). A turn
bills at the list price of the model the backend routes to. On Balance and
Intelligence the reply's first line names that model (for example
`> Auto routed to Grok 4.5`); Cost does not announce it. The backend
reports the turn's total cost, which the provider passes through; only the
per-million rate fields show $0, because the routed model is unknown when
the list is priced. The catalog's old `default` id is no longer offered;
the three Auto entries replace it (an explicit `grok-build/default` still
runs through Pi's unknown-id passthrough). The three ids also work on a
fresh install, before Pi has saved a model catalog: the provider maps a
bare `auto-smart-<mode>` id to the Router contract.

A few things worth noting:

- The id after `grok-build/` comes from your account's model catalog. With no
  API key, or with no saved catalog for the key, the only model is `grok-4.6`.
  When a list has been saved, Pi falls back to it if the network is off, the
  list call fails, or the call does not answer within ten seconds.
- Fast mode is not supported. 
- For the full model catalog available to your account, run `pi --list-models
  grok-build`.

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
| `PI_GROK_BUILD_TURN_DEADLINE_SECONDS` | The base turn deadline in seconds. A positive value that rounds to at least a millisecond wins over the built-in thirty minutes for the process; any other value keeps it. | `1800` |

On Windows the two file defaults land under the Windows temp directory.

### Files

These are all the files the extension writes.

| File | Purpose |
| --- | --- |
| `~/.pi/agent/grok-build-model-list.json` | The model catalog, saved after every successful list. Pi reuses it while the network is off or a list call fails. Delete it any time. The next successful list rewrites it. |
| `<temp>/grok-build-tool-args-debug.jsonl` | The tool-argument log. Created only while `PI_GROK_BUILD_TOOL_ARGS_DEBUG` is set. |
| `<temp>/pi-grok-build-turn-trace.jsonl` | The turn trace. Created only while `PI_GROK_BUILD_TURN_TRACE` is set. |

The local Grok Build agent keeps its own session store in a temporary directory. That directory is deleted when the agent is disposed, so it never accumulates.

## Contribute

See [CONTRIBUTING.md](CONTRIBUTING.md) for the Node version requirements, the checks, and the release process.

This package is a renamed fork of [pi-cursor-sdk](https://github.com/fitchmultz/pi-cursor-sdk). It was previously published as [pi-provider-cursor](https://github.com/bittopaz/pi-provider-cursor), before Cursor became Grok Build.
