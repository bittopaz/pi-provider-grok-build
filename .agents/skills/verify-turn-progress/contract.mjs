import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const source = readFileSync(resolve(root, "src/session.ts"), "utf8");

function bodyOf(signature) {
  const start = source.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const brace = source.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < source.length; i += 1) {
    const char = source[i];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(brace, i + 1);
    }
  }
  throw new Error(`unclosed ${signature}`);
}

const missing = [];

function has(name, ok) {
  if (!ok) missing.push(name);
}

const schedule = bodyOf("function scheduleFlush(): void");
const timeoutAt = schedule.indexOf("setTimeout");
const callback = timeoutAt < 0 ? "" : schedule.slice(timeoutAt);
const clearAt = callback.indexOf("expectedToolCount = undefined");
const flushAt = callback.indexOf("flushParks()");
has("quiet", clearAt >= 0 && flushAt >= 0 && clearAt < flushAt);

const turn = bodyOf("export async function runGrokBuildTurn");
const resolveAt = turn.indexOf("for (const message of matched) resolvePark(message)");
const steerAt = turn.indexOf("await planSteer(run, steer)");
has("steer", resolveAt >= 0 && steerAt >= 0 && resolveAt < steerAt);
has(
  "image",
  turn.includes("images.length === 0 ? await planSteer(run, steer) : followUpSteer"),
);

const flush = bodyOf("function flushParks(): void");
has(
  "flush",
  flush.includes("closeSink(current)")
    && flush.includes('current.partial.stopReason = "toolUse"')
    && flush.includes('reason: "toolUse"'),
);

const drive = bodyOf("function startDrive");
has(
  "reply",
  drive.includes('current.partial.stopReason = "stop"')
    && drive.includes("closeSink(current)")
    && drive.includes('reason: "stop"'),
);

const finish = bodyOf("function finishSink");
const aborted = bodyOf("function finishAborted");
const error = bodyOf("function finishError");
has(
  "abort",
  finish.includes("current.partial.stopReason = reason")
    && finish.includes("reason, error: current.partial")
    && aborted.includes('finishSink(current, "aborted", ABORTED)'),
);
has(
  "error",
  finish.includes("current.partial.stopReason = reason")
    && finish.includes("reason, error: current.partial")
    && error.includes('finishSink(current, "error", message)'),
);

if (missing.length === 0) {
  process.stdout.write("contract ok\n");
  process.exit(0);
}

const hang = missing.filter((name) => name === "quiet" || name === "steer");
process.stderr.write(`contract drift: ${missing.join(", ")}\n`);
if (missing.includes("quiet")) {
  process.stderr.write(
    "The quiet timer in scheduleFlush no longer clears expectedToolCount before flushParks. A step that parks fewer calls than tool-requests-listed announced stays on Working: the timer fires, flushParks returns, and the timer is not armed again.\n",
  );
}
if (missing.includes("steer")) {
  process.stderr.write(
    "runGrokBuildTurn no longer resolves the parked tool before await planSteer. Steer waits for that tool promise, and this turn is the one that would resolve it, so the follow-up stays on Working.\n",
  );
}
if (hang.length === 0) {
  process.stderr.write(
    "A close that the model treats as one step no longer matches src/session.ts. Update the model from the code before trusting a pass.\n",
  );
}
process.exit(missing.includes("quiet") ? 2 : missing.includes("steer") ? 3 : 4);
