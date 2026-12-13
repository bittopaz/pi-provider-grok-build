# Reject an empty-argument tool call

Reject an empty-argument tool call keeps a model's misnested tool call out of the transcript. When the model puts a tool's parameters beside the tool name instead of inside the arguments object, Grok Build delivers an empty argument map, and the provider answers the call directly with an error naming the required fields. The model can then correct the call in the same run, and Pi never records a failed tool call.

## Sub-features

- `emptyargs-flat` asks the model to deliver `pattern` and `path` as top-level keys beside the tool name and, if the call is rejected, to call again with the parameters nested inside the arguments object, then requires a finished grep reply whose transcript holds no failed tool event.

## How to get to it (user POV)

- Run Pi with the `grep` tool enabled, for example `pi -e <repo> --model grok-build/grok-4.6 --tools grep`, then ask the model to call a tool with the parameters placed beside the tool name rather than inside the arguments object.
- In any session whose tools have required fields, a model that misnests its arguments sees the targeted error and can retry in the same turn, instead of a validation failure landing in the transcript.

## Driving it with verify.sh

Preconditions:

- `verify.sh doctor` printed `auth api_key` and `grok-4.6`.
- The harness writes `sample.txt` containing `// comment` into the scratch directory and enables `PI_GROK_BUILD_TOOL_ARGS_DEBUG` for the child, writing `evidence/emptyargs/tool-args.jsonl`.

- **Ask for the flat call.** Run `.agents/skills/verify/verify.sh emptyargs`. The command exits 0. The prompt tells the model to retry nested if the flat call is rejected, so the reply reports the match either way.
- **See a clean transcript.** The last assistant `message_end` has `provider` `grok-build`, model `grok-4.6`, and `stopReason` `stop`, the text contains `// comment`, no `tool_execution_end` in the stream has `isError` true, and `agent_settled` has `aborted` false.
- **See the rejection.** `meta.txt` records how many `rejected: true` lines the args debug log holds. Zero means the rejection path was not exercised that run — a reply that never calls the tool also reads as zero, and a missing debug log reads as zero; the deterministic coverage is the unit tests in `test/grok-build-session-emptyargs.test.ts`, `test/grok-build-emptyargs-count.test.ts`, `test/grok-build-session-emptyargs-matrix.test.ts`, and `test/grok-build-missing-required.test.ts`.

## Gotchas

- Model compliance is the one flaky input. The prompt wording is the one a live grok-4.7 run complied with on 2026-12-05. When the model nests correctly the drive still passes, and `meta.txt` says the path was not exercised.
- A pass with `rejected-lines=0` proves the transcript stayed clean, not that the rejection branch ran. Read `meta.txt` before claiming the branch ran.
- The failed-call assertion runs on every `tool_execution_end`. An unrelated failing tool also fails this drive, which is correct: the feature's claim is a transcript with no failed tool call.
- The scratch file is deleted with the run directory on cleanup. The JSONL under `evidence/` stays.
