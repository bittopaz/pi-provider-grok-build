import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const model = join(here, "model");
const spec = join(model, "TurnProgress.tla");

const good = "TurnProgress.cfg";
const brokenQuiet = "TurnProgressBrokenQuiet.cfg";
const brokenSteer = "TurnProgressBrokenSteer.cfg";
const brokenOpen = "TurnProgressBrokenOpen.cfg";

function fail(message) {
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

// tla-ts is a devDependency of this repo. The version is pinned in
// package.json, and npm install puts this binary in place.
const tla = join(resolve(here, "../../.."), "node_modules", ".bin", "tla");
if (!existsSync(tla)) {
	fail("The tla binary is missing. Run npm install; tla is a devDependency of this repo.");
}

function runTlc(config) {
	const dir = join(tmpdir(), `pi-grok-build-tlc-${config.replace(/\W/g, "")}-${process.pid}`);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const result = spawnSync(
		tla,
		["-workers", "1", "-fp", "0", "-lncheck", "final", "-deadlock", "-config", join(model, config), spec, "-noTE"],
		{ encoding: "utf8", cwd: dir, maxBuffer: 16 * 1024 * 1024 },
	);
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
	writeFileSync(join(dir, "tlc.out"), output);
	return { status: result.status, output, dir };
}

// tla-ts prints "Error: Temporal property ... was violated" (singular) where
// the Java TLC printed "Temporal properties were violated" (plural).
function violated(output) {
	return (
		output.includes("Temporal properties were violated") ||
		output.includes("Error: Temporal property") ||
		output.includes("Error: Invariant")
	);
}

function passed(output, status) {
	return status === 0 && output.includes("Model checking completed. No error has been found.") && !violated(output);
}

function showTrace(output) {
	const lines = output.split("\n");
	const start = lines.findIndex(
		(line) =>
			line.includes("Temporal properties were violated") ||
			line.includes("Error: Temporal property") ||
			line.includes("Error: Invariant") ||
			line.includes("Error: Deadlock"),
	);
	const slice = start < 0 ? lines.slice(-40) : lines.slice(start, start + 80);
	process.stderr.write(`${slice.join("\n")}\n`);
}

chmodSync(join(here, "check.sh"), 0o755);

const contract = spawnSync("node", [join(here, "contract.mjs")], { encoding: "utf8" });
if (contract.status !== 0) {
	process.stderr.write(contract.stderr ?? "");
	if (contract.status === 2) {
		process.stderr.write("\nBroken quiet model:\n");
		const broken = runTlc(brokenQuiet);
		showTrace(broken.output);
	} else if (contract.status === 3) {
		process.stderr.write("\nBroken steer model:\n");
		const broken = runTlc(brokenSteer);
		showTrace(broken.output);
	}
	process.exit(1);
}
process.stdout.write(contract.stdout ?? "");

const configs = [
	{ file: good, expect: "pass" },
	{ file: brokenQuiet, expect: "fail" },
	{ file: brokenSteer, expect: "fail" },
	{ file: brokenOpen, expect: "fail" },
];

for (const config of configs) {
	const result = runTlc(config.file);
	const ok = config.expect === "pass" ? passed(result.output, result.status) : violated(result.output);
	if (!ok) {
		process.stderr.write(`${config.file} ${config.expect === "pass" ? "did not pass" : "did not fail"}.\n`);
		showTrace(result.output);
		process.exit(1);
	}
	const states = result.output.match(/(\d+) states generated(?:, (\d+) distinct states found)?/);
	const count = states?.[2] ? `${states[2]} distinct states` : `${states?.[1] ?? "?"} states`;
	process.stdout.write(`${config.file} ${config.expect} (${count})\n`);
}
