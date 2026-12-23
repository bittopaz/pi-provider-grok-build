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
const beforeTimer = timeoutAt < 0 ? schedule : schedule.slice(0, timeoutAt);
has("quiet", timeoutAt >= 0 && schedule.includes("FLUSH_QUIET_MS"));
has("no-microtask", !schedule.includes("queueMicrotask") && !beforeTimer.includes("flushParks("));

const update = bodyOf("function applyUpdate");
const textAt = update.indexOf('update.type === "text-delta"');
// The arm runs to the next handler, not a fixed window: guards added to the
// text-delta branch must not push scheduleFlush out of the checked span.
const nextHandler = update.indexOf('update.type === "thinking-delta"');
const textArm = textAt < 0 ? "" : update.slice(textAt, nextHandler > textAt ? nextHandler : textAt + 600);
has("rearm", textArm.includes("scheduleFlush()"));

if (missing.length === 0) {
  process.stdout.write("contract ok\n");
  process.exit(0);
}

process.stderr.write(`contract drift: ${missing.join(", ")}\n`);
if (missing.includes("no-microtask") || missing.includes("quiet")) {
  process.stderr.write(
    "scheduleFlush closes the tool message before the quiet gap. A text callback on the next turn is held and written at the start of the next reply.\n",
  );
}
if (missing.includes("rearm")) {
  process.stderr.write(
    "a text-delta no longer rearms the quiet timer, so the rest of the sentence can miss the tool message.\n",
  );
}
process.exit(2);
