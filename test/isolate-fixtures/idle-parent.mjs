import { spawn } from "node:child_process";
import { appendFileSync, openSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const childPath = fileURLToPath(new URL("../../src/grok-build-isolate-child.ts", import.meta.url));
const hookPath = fileURLToPath(new URL("./register-ts-hooks.mjs", import.meta.url));
const pidFile = process.argv[2];
if (!pidFile) process.exit(2);

// The real child boots from TypeScript sources through the module hook,
// which takes several seconds on a slow runner. The wait and the log must
// outlive that. On Windows a bare drive-letter path reads as a "c:" URL
// scheme that the ESM loader rejects, so --import takes a file URL.
const log = openSync(`${pidFile}.log`, "w");

const child = spawn(process.execPath, ["--import", pathToFileURL(hookPath).href, childPath], {
	stdio: ["ignore", "ignore", log, "ipc"],
	detached: true,
});
if (child.pid === undefined) process.exit(1);
writeFileSync(pidFile, String(child.pid));

child.on("message", (raw) => {
	if (raw && typeof raw === "object" && "kind" in raw && raw.kind === "pong") process.exit(0);
});
child.on("error", (error) => {
	appendFileSync(`${pidFile}.log`, `spawn error: ${error.message}\n`);
	process.exit(4);
});
child.on("exit", (code) => {
	appendFileSync(`${pidFile}.log`, `child exited with ${code} before the pong\n`);
	process.exit(3);
});
try {
	child.send({ kind: "ping", id: "p", seq: 1 });
} catch (error) {
	appendFileSync(`${pidFile}.log`, `send failed: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(5);
}
setTimeout(() => process.exit(1), 15_000);
