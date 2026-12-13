# Reject a tool call missing a required argument

Reject a tool call missing a required argument extends the empty-argument rejection to partially filled calls. When the model delivers some parameters but omits a required one — a `write` call with `path` and no `content` — the provider answers the call directly with an error naming the missing fields instead of parking it, so Pi never records a failed tool call and the model corrects the call in the same run. The check runs on the arguments Pi would receive, after the provider's own translation, so a call the translation completes still parks.

## Sub-features

- `partialargs-write` asks the model to call `write` with `path` only and, if the call is rejected, to call again with both `path` and `content`, then requires a settled run whose scratch directory holds the corrected file and whose transcript holds no failed tool event.

## How to get to it (user POV)

- Run Pi with the `write` tool enabled, for example `pi -e <repo> --model grok-build/grok-4.6 --tools write`, then ask the model to write a file but omit one required parameter.
- In any session whose tools have required fields, a model that omits a required parameter sees the targeted error and can retry in the same run, instead of a validation failure landing in the transcript and burning a model call.

## Driving it with verify.sh

Preconditions:

- `verify.sh doctor` printed `auth api_key` and `grok-4.6`.
- The harness enables `PI_GROK_BUILD_TOOL_ARGS_DEBUG` for the child, writing `evidence/partialargs/tool-args.jsonl`.

- **Ask for the short call.** Run `.agents/skills/verify/verify.sh partialargs`. The command exits 0. The prompt tells the model to retry with both parameters if the short call is rejected, and the scratch directory holds `sample-partial.txt`. The drive does not check the reply text for the rejection.
- **See a clean transcript.** The last assistant `message_end` has `provider` `grok-build`, model `grok-4.6`, and `stopReason` `stop`, no `tool_execution_end` in the stream has `isError` true, `agent_settled` has `aborted` false, and the scratch directory holds `sample-partial.txt` starting with `hello-partial`.
- **See the rejection.** `meta.txt` records how many `rejected: true` lines the args debug log holds. Zero means the rejection path was not exercised that run — a call whose translation fills the missing field parks without a rejected line, and a missing debug log also reads as zero; the deterministic coverage is the unit tests.

## Gotchas

- Model compliance is the one flaky input. When the model passes both parameters the drive still passes, and `meta.txt` says the path was not exercised.
- A pass with `rejected-lines=0` proves the transcript stayed clean, not that the rejection branch ran. Read `meta.txt` before claiming the branch ran.
- The failed-call assertion runs on every `tool_execution_end`. An unrelated failing tool also fails this drive, which is correct: the feature's claim is a transcript with no failed tool call.
- The scratch file is deleted with the run directory on cleanup. The JSONL under `evidence/` stays.
