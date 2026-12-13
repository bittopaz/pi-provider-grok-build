import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const childPath = fileURLToPath(new URL("../../src/grok-build-isolate-child.ts", import.meta.url));
const hookPath = fileURLToPath(new URL("./register-ts-hooks.mjs", import.meta.url));
const pidFile = process.argv[2];
if (!pidFile) process.exit(2);

const child = spawn(process.execPath, ["--import", hookPath, childPath], {
	stdio: ["ignore", "ignore", "ignore", "ipc"],
	detached: true,
});
if (child.pid === undefined) process.exit(1);
writeFileSync(pidFile, String(child.pid));

child.on("message", (raw) => {
	if (raw && typeof raw === "object" && "kind" in raw && raw.kind === "pong") process.exit(0);
});
child.send({ kind: "ping", id: "p", seq: 1 });
setTimeout(() => process.exit(1), 5_000);
