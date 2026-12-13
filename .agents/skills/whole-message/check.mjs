import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const model = join(here, "model");
const spec = join(model, "WholeMessage.tla");
const jarUrl = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const jarSha = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
const jar = join(tmpdir(), "pi-grok-build-tlc-1.7.4", "tla2tools.jar");

const good = "WholeMessage.cfg";
const broken = "WholeMessageBroken.cfg";

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function javaVersion(binary) {
  const probe = spawnSync(binary, ["-version"], { encoding: "utf8" });
  const banner = `${probe.stdout ?? ""}${probe.stderr ?? ""}`;
  const match = banner.match(/version "(?:1\.)?(\d+)/);
  if (probe.status !== 0 || !match) return 0;
  return Number(match[1]);
}

function javaBinary() {
  const fromEnv = process.env.JAVA;
  if (fromEnv && javaVersion(fromEnv) >= 11) return fromEnv;
  const mise = spawnSync("mise", ["where", "java"], { encoding: "utf8" });
  const miseJava = mise.status === 0 ? join(mise.stdout.trim().split("\n")[0] ?? "", "bin", "java") : "";
  if (miseJava && javaVersion(miseJava) >= 11) return miseJava;
  if (javaVersion("java") >= 11) return "java";
  fail("TLC needs Java 11 or later. Install it, or set JAVA to the java binary.");
}

function ensureJar() {
  if (existsSync(jar)) {
    const got = createHash("sha256").update(readFileSync(jar)).digest("hex");
    if (got === jarSha) return;
  }
  mkdirSync(dirname(jar), { recursive: true });
  const partial = `${jar}.partial`;
  const curl = spawnSync("curl", ["-fsSL", "-o", partial, jarUrl], { encoding: "utf8" });
  if (curl.status !== 0) fail(`Could not download TLC 1.7.4.\n${curl.stderr}`);
  const got = createHash("sha256").update(readFileSync(partial)).digest("hex");
  if (got !== jarSha) {
    rmSync(partial, { force: true });
    fail(`TLC 1.7.4 checksum mismatch: ${got}`);
  }
  renameSync(partial, jar);
}

function runTlc(config) {
  const dir = join(tmpdir(), `pi-grok-build-tlc-${config.replace(/\W/g, "")}-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const result = spawnSync(
    javaBinary(),
    [
      "-cp",
      jar,
      "tlc2.TLC",
      "-workers",
      "1",
      "-fp",
      "0",
      "-lncheck",
      "final",
      "-deadlock",
      "-metadir",
      join(dir, "meta"),
      "-config",
      join(model, config),
      spec,
    ],
    { encoding: "utf8", cwd: dir, maxBuffer: 16 * 1024 * 1024 },
  );
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  writeFileSync(join(dir, "tlc.out"), output);
  return { status: result.status, output, dir };
}

function violated(output) {
  return output.includes("Temporal properties were violated") || output.includes("Error: Invariant");
}

function passed(output, status) {
  return status === 0 && output.includes("Model checking completed. No error has been found.") && !violated(output);
}

function showTrace(output) {
  const lines = output.split("\n");
  const start = lines.findIndex((line) => line.includes("Temporal properties were violated") || line.includes("Error: Invariant") || line.includes("Error: Deadlock"));
  const slice = start < 0 ? lines.slice(-40) : lines.slice(start, start + 80);
  process.stderr.write(`${slice.join("\n")}\n`);
}

const contract = spawnSync("node", [join(here, "contract.mjs")], { encoding: "utf8" });
if (contract.status !== 0) {
  process.stderr.write(`${contract.stdout ?? ""}${contract.stderr ?? ""}`);
  process.exit(contract.status ?? 1);
}
process.stdout.write(contract.stdout ?? "");

ensureJar();
chmodSync(join(here, "check.sh"), 0o755);

const goodRun = runTlc(good);
if (!passed(goodRun.output, goodRun.status)) {
  process.stderr.write(`WholeMessage.cfg failed. Trace directory: ${goodRun.dir}\n`);
  showTrace(goodRun.output);
  process.exit(1);
}
process.stdout.write("WholeMessage.cfg passed\n");

const brokenRun = runTlc(broken);
if (passed(brokenRun.output, brokenRun.status) || !violated(brokenRun.output)) {
  process.stderr.write(`WholeMessageBroken.cfg did not fail. Trace directory: ${brokenRun.dir}\n`);
  showTrace(brokenRun.output);
  process.exit(1);
}
process.stdout.write("WholeMessageBroken.cfg failed as required\n");
