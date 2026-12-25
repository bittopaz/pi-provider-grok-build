import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChildIsolateHost, type IsolateLaunch } from "../src/isolate/child-host.js";
import {
	DEFAULT_ISOLATE_CLOCKS,
	type GrokBuildIsolate,
	type IsolateClocks,
	IsolateUnavailableError,
} from "../src/isolate/index.js";
import { writeCachedGrokBuildModels } from "../src/model-cache.js";

const fixturePath = fileURLToPath(new URL("./isolate-fixtures/child.mjs", import.meta.url));
const model = { id: "m" };

const fast: IsolateClocks = {
	pingMs: 40,
	pongDeadlineMs: 60,
	confirmDeadlineMs: 30,
	bootMs: 4_000,
	gracefulMs: 80,
};

function deadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function hostFor(mode: string, limits: IsolateLaunch["limits"] = fast) {
	process.env.PI_GROK_BUILD_ISOLATE_FIXTURE = mode;
	return createChildIsolateHost({ scriptPath: fixturePath, limits });
}

async function acquire(mode: string, limits?: IsolateLaunch["limits"]): Promise<GrokBuildIsolate> {
	return deadline(
		hostFor(mode, limits).acquire({
			apiKey: "test-key",
			model,
			mcp: false,
			cwd: process.cwd(),
		}),
		8_000,
		`acquire ${mode}`,
	);
}

function isExit(value: unknown): value is { code: number | null; signal: NodeJS.Signals | null } {
	return typeof value === "object" && value !== null && "code" in value && "signal" in value;
}

async function exited(isolate: GrokBuildIsolate) {
	if (!("exited" in isolate)) throw new Error("isolate has no exit status");
	const status = await deadline(Promise.resolve(isolate.exited), 8_000, "exit");
	if (!isExit(status)) throw new Error("exit status missing code and signal");
	return status;
}

// Windows reports a killed process as exit code 1 with no signal; POSIX
// reports the SIGKILL signal and a null code.
function expectKilled(status: { code: number | null; signal: string | null }): void {
	if (process.platform === "win32") {
		expect(status.code).toBe(1);
		expect(status.signal).toBeNull();
	} else {
		expect(status.code).toBeNull();
		expect(status.signal).toBe("SIGKILL");
	}
}

async function release(isolate: GrokBuildIsolate | undefined) {
	if (!isolate) return;
	isolate.kill("test-cleanup");
	await isolate.dispose();
	await isolate.exited.catch(() => undefined);
}

let held: GrokBuildIsolate | undefined;

afterEach(async () => {
	const isolate = held;
	held = undefined;
	delete process.env.PI_GROK_BUILD_ISOLATE_FIXTURE;
	delete process.env.PI_GROK_BUILD_ISOLATE_PID_FILE;
	await release(isolate);
});

async function wedge(mode: "spin" | "storm") {
	const isolate = await acquire(mode);
	held = isolate;
	const run = await deadline(isolate.send("go", { model, onDelta() {} }), 8_000, "send");
	const started = Date.now();
	let timerAt = 0;
	const timer = new Promise<void>((resolve) => {
		setTimeout(() => {
			timerAt = Date.now() - started;
			resolve();
		}, 20);
	});
	const error = await deadline(
		run.wait().then(
			() => undefined,
			(caught: unknown) => caught,
		),
		8_000,
		"wait",
	);
	const waitAt = Date.now() - started;
	await deadline(timer, 1_000, "parent timer");
	expect(timerAt).toBeGreaterThan(0);
	expect(timerAt).toBeLessThan(waitAt);
	expect(error).toBeInstanceOf(IsolateUnavailableError);
	if (!(error instanceof IsolateUnavailableError)) return;
	expect(error.reason).toBe("wedged");
	expect(error.message).toMatch(/fresh agent/);
	const status = await exited(isolate);
	expectKilled(status);
}

describe("child isolate host", () => {
	it("kills a synchronous spin and leaves the parent able to time out", async () => {
		await wedge("spin");
	});

	it("kills a microtask storm", async () => {
		await wedge("storm");
	});

	it("reports a child crash", async () => {
		const isolate = await acquire("crash");
		held = isolate;
		const events: string[] = [];
		isolate.onEvent((event) => events.push(event.kind));
		const error = await deadline(
			isolate.send("go", { model, onDelta() {} }).then(
				() => undefined,
				(caught: unknown) => caught,
			),
			8_000,
			"crash",
		);
		expect(error).toBeInstanceOf(IsolateUnavailableError);
		if (!(error instanceof IsolateUnavailableError)) return;
		expect(error.reason).toBe("crashed");
		expect(events).toContain("crashed");
	});

	it("fails boot when the child exits before ready", async () => {
		const error = await deadline(
			acquire("exit-before-ready").then(
				() => undefined,
				(caught: unknown) => caught,
			),
			8_000,
			"boot exit",
		);
		expect(error).toBeInstanceOf(IsolateUnavailableError);
		if (!(error instanceof IsolateUnavailableError)) return;
		expect(error.reason).toBe("boot");
	});

	it("fails boot when the child never becomes ready", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-grok-build-pid-"));
		const pidFile = join(dir, "pid");
		process.env.PI_GROK_BUILD_ISOLATE_PID_FILE = pidFile;
		try {
			const error = await deadline(
				acquire("never-ready", { ...fast, bootMs: 200 }).then(
					() => undefined,
					(caught: unknown) => caught,
				),
				8_000,
				"boot hang",
			);
			expect(error).toBeInstanceOf(IsolateUnavailableError);
			if (!(error instanceof IsolateUnavailableError)) return;
			expect(error.reason).toBe("boot");
			const pid = Number(await readFile(pidFile, "utf8"));
			await deadline(waitDead(pid), 8_000, "boot kill");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("kills the child when a frame fails to parse", async () => {
		const isolate = await acquire("bad-frame");
		held = isolate;
		const error = await deadline(
			isolate.send("go", { model, onDelta() {} }).then(
				() => undefined,
				(caught: unknown) => caught,
			),
			8_000,
			"protocol",
		);
		expect(error).toBeInstanceOf(IsolateUnavailableError);
		if (!(error instanceof IsolateUnavailableError)) return;
		expect(error.reason).toBe("protocol");
		const status = await exited(isolate);
		expectKilled(status);
	});

	it("disposes a child that acknowledges and kills one that ignores dispose", async () => {
		const graceful = await acquire("graceful");
		held = graceful;
		await deadline(graceful.dispose(), 8_000, "graceful dispose");
		const clean = await exited(graceful);
		expect(clean.code).toBe(0);
		expect(clean.signal).toBeNull();
		held = undefined;

		const ignoring = await acquire("ignore-dispose");
		held = ignoring;
		const started = Date.now();
		await deadline(ignoring.dispose(), 8_000, "forced dispose");
		expect(Date.now() - started).toBeLessThan(fast.gracefulMs + 1_000);
		const killed = await exited(ignoring);
		expectKilled(killed);
	});

	it("keeps the api key out of argv and env", async () => {
		const secret = `cursor-iso-secret-${crypto.randomUUID()}`;
		process.env.PI_GROK_BUILD_ISOLATE_FIXTURE = "apikey";
		const isolate = await deadline(
			createChildIsolateHost({ scriptPath: fixturePath, limits: fast }).acquire({
				apiKey: secret,
				model,
				mcp: false,
				cwd: process.cwd(),
			}),
			8_000,
			"acquire apikey",
		);
		held = isolate;
		const snapshot = JSON.parse(await readFile(join(isolate.storeDir, "spawn.json"), "utf8")) as {
			argv?: unknown;
			env?: unknown;
			apiKeyFromIpc?: unknown;
		};
		expect(snapshot.apiKeyFromIpc).toBe(secret);
		expect(JSON.stringify(snapshot.argv ?? [])).not.toContain(secret);
		const env = snapshot.env;
		if (typeof env !== "object" || env === null) throw new Error("fixture env missing");
		for (const value of Object.values(env)) {
			expect(value).not.toBe(secret);
			if (typeof value === "string") expect(value).not.toContain(secret);
		}
	});

	it("gives the child the saved model catalog so its create needs no network", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "pi-grok-build-agent-dir-"));
		try {
			writeCachedGrokBuildModels(
				"test-key",
				[
					{ id: "default", displayName: "Auto" },
					{ id: "glm-5p3", displayName: "GLM 5.3" },
					{ id: "grok-4.7", displayName: "Grok 4.7" },
				],
				agentDir,
			);
			process.env.PI_GROK_BUILD_ISOLATE_FIXTURE = "apikey";
			const isolate = await deadline(
				createChildIsolateHost({ scriptPath: fixturePath, limits: fast, agentDir }).acquire({
					apiKey: "test-key",
					model,
					mcp: false,
					cwd: process.cwd(),
				}),
				8_000,
				"acquire catalog",
			);
			held = isolate;
			const snapshot = JSON.parse(await readFile(join(isolate.storeDir, "spawn.json"), "utf8")) as {
				env?: Record<string, string>;
			};
			const env = snapshot.env;
			if (typeof env !== "object" || env === null) throw new Error("fixture env missing");
			expect(env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON).toBe(
				JSON.stringify([
					{
						id: "auto-smart",
						displayName: "Auto",
						parameters: [
							{
								id: "optimize_for",
								values: [{ value: "cost" }, { value: "balanced" }, { value: "intelligence" }],
							},
						],
					},
					{ id: "glm-5p3", displayName: "GLM 5.3" },
					{ id: "grok-4.7", displayName: "Grok 4.7" },
				]),
			);
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("omits the catalog when no cache matches the key", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "pi-grok-build-agent-dir-"));
		try {
			writeCachedGrokBuildModels(
				"other-key",
				[{ id: "glm-5p3", displayName: "GLM 5.3" }],
				agentDir,
			);
			process.env.PI_GROK_BUILD_ISOLATE_FIXTURE = "apikey";
			const isolate = await deadline(
				createChildIsolateHost({ scriptPath: fixturePath, limits: fast, agentDir }).acquire({
					apiKey: "test-key",
					model,
					mcp: false,
					cwd: process.cwd(),
				}),
				8_000,
				"acquire without catalog",
			);
			held = isolate;
			const snapshot = JSON.parse(await readFile(join(isolate.storeDir, "spawn.json"), "utf8")) as {
				env?: Record<string, string>;
			};
			const env = snapshot.env;
			if (typeof env !== "object" || env === null) throw new Error("fixture env missing");
			expect(env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON).toBeUndefined();
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("keeps the boot budget above the SDK's ten-second catalog ceiling", () => {
		expect(DEFAULT_ISOLATE_CLOCKS.bootMs).toBeGreaterThanOrEqual(10_000);
	});

	it("round-trips a tool execute to the parent", async () => {
		const isolate = await acquire("tool");
		held = isolate;
		let seen = "";
		const run = await deadline(
			isolate.send("go", {
				model,
				onDelta() {},
				customTools: {
					echo: {
						description: "Echo",
						execute: (args) => {
							const text = args.text;
							seen = typeof text === "string" ? text : "";
							return Promise.resolve("echoed");
						},
					},
				},
			}),
			8_000,
			"send tool",
		);
		const result = await deadline(run.wait(), 8_000, "tool result");
		expect(seen).toBe("hi");
		expect(result.status).toBe("finished");
		expect(result.result).toBe("got-tool-result");
	});

	it("materializes a queued steer as a run", async () => {
		const isolate = await acquire("steer");
		held = isolate;
		const run = await deadline(isolate.send("go", { model, onDelta() {} }), 8_000, "send steer");
		const steer = run.steer;
		if (!steer) throw new Error("run cannot steer");
		const steered = await deadline(steer("next"), 8_000, "steer");
		expect(steered).not.toBe("complete_delivered");
		if (steered === "complete_delivered" || steered === "revert_to_followup") return;
		expect(steered.outcome).toBe("queued");
		expect(steered.run?.id).toBe("run-b");
	});

	it("drops a delta that arrives after kill", async () => {
		const isolate = await acquire("late-delta");
		held = isolate;
		const texts: string[] = [];
		const error = await deadline(
			isolate
				.send("go", {
					model,
					onDelta(update) {
						if (update.type === "text-delta" && update.text) texts.push(update.text);
						isolate.kill("drop-late");
					},
				})
				.then(
					() => undefined,
					(caught: unknown) => caught,
				),
			8_000,
			"late delta",
		);
		expect(texts).toEqual(["one"]);
		expect(error).toBeInstanceOf(IsolateUnavailableError);
	});

	// A second send on the same isolate must not receive the first run's
	// delta frames. The frames carry the id of the send whose run produced
	// them; routing them anywhere else lets a cancelled run's dying deltas
	// stream into the next turn's message and cut it as a rewrite.
	it("routes each send's delta frames only to that send", async () => {
		const isolate = await acquire("leak");
		held = isolate;
		const first: string[] = [];
		const second: string[] = [];
		const collect = (into: string[]) => (update: { type: string; text?: string }) => {
			if (update.type === "text-delta" && update.text) into.push(update.text);
		};
		const runOne = await deadline(
			isolate.send("first", { model, onDelta: collect(first) }),
			8_000,
			"leak send one",
		);
		const runTwo = await deadline(
			isolate.send("second", { model, onDelta: collect(second) }),
			8_000,
			"leak send two",
		);
		const results = await Promise.all([runOne.wait(), runTwo.wait()]);
		expect(results.map((result) => result.status)).toEqual(["finished", "finished"]);
		// The last old frame is delivered after both runs settled, and the
		// waits can resolve before the host reads it, so wait for it here.
		await vi.waitFor(() =>
			expect(first).toEqual(["old-live", "old-debris", "old-late", "old-after-settle"]),
		);
		expect(second).toEqual(["new-live"]);
	});

	it("removes storeDir after the child exits", async () => {
		const isolate = await acquire("graceful");
		held = isolate;
		expect(existsSync(isolate.storeDir)).toBe(true);
		await deadline(isolate.dispose(), 8_000, "dispose store");
		await exited(isolate);
		expect(existsSync(isolate.storeDir)).toBe(false);
	});
});

function waitDead(pid: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setInterval(() => {
			try {
				process.kill(pid, 0);
			} catch (error) {
				const code =
					typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
				if (code === "ESRCH") {
					clearInterval(timer);
					resolve();
				}
			}
		}, 10);
		setTimeout(() => {
			clearInterval(timer);
			reject(new Error(`pid ${pid} still alive`));
		}, 4_000);
	});
}
