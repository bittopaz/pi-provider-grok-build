import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const source = readFileSync(resolve(root, "src/grok-build-session.ts"), "utf8");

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
has("hold", schedule.includes("if (stepOpen && !announcedSetParked(fresh))") && !schedule.includes("queueMicrotask"));

const timeoutAt = schedule.indexOf("setTimeout");
const callback = timeoutAt < 0 ? "" : schedule.slice(timeoutAt);
const waitAt = callback.indexOf("if (stepOpen && !announcedSetParked(pending)) return");
const clearAt = callback.indexOf("expectedToolCount = undefined");
has("timer", waitAt >= 0 && clearAt >= 0 && waitAt < clearAt);

const stall = bodyOf("function armStall(): void");
has(
  "stall",
  schedule.includes("armStall()") &&
    stall.includes("if (pending.length === 0 || !stepOpen || announcedSetParked(pending)) return;") &&
    stall.includes("flushParks()"),
);

const update = bodyOf("function applyUpdate");

// One arm of applyUpdate, brace-matched. The step arms carry more bookkeeping
// than they used to (the rejection credits, stepHasAnswer), so a fixed-width
// window after the update type no longer holds the arm's own statements.
function armOf(marker) {
  const at = update.indexOf(marker);
  if (at < 0) return "";
  const brace = update.indexOf("{", at);
  let depth = 0;
  for (let i = brace; i < update.length; i += 1) {
    const char = update[i];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return update.slice(brace, i + 1);
    }
  }
  return "";
}

const startedArm = armOf('update.type === "step-started"');
const completedArm = armOf('update.type === "step-completed"');
has("start", startedArm.includes("stepOpen = true") && startedArm.includes("scheduleFlush()"));
has("complete", completedArm.includes("stepOpen = false") && completedArm.includes("flushParks()"));

if (missing.length === 0) {
  process.stdout.write("contract ok\n");
  process.exit(0);
}

process.stderr.write(`contract drift: ${missing.join(", ")}\n`);
if (missing.includes("hold") || missing.includes("timer")) {
  process.stderr.write(
    "scheduleFlush delivers a short set while stepOpen is true. A tool call that arrives later in the same Grok Build step is rejected, and the write it was supposed to do never runs.\n",
  );
}
if (missing.includes("start") || missing.includes("complete")) {
  process.stderr.write(
    "applyUpdate no longer treats step-started and step-completed as the open and close of the model step.\n",
  );
}
process.exit(2);
