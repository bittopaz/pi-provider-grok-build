import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createChildIsolateHost } from "../src/isolate/child-host.js";
import {
	type GrokBuildIsolate,
	type IsolateClocks,
	IsolateUnavailableError,
	parseChildMessage,
	setGrokBuildIsolateClocks,
	setGrokBuildIsolateHost,
	setGrokBuildIsolateScript,
} from "../src/isolate/index.js";
import { resetGrokBuildSession, streamGrokBuild } from "../src/provider.js";
import { model as sessionModel, transcript } from "./stream-harness.js";

const model = { id: "m" };
const fast: IsolateClocks = {
	pingMs: 40,
	pongDeadlineMs: 60,
	confirmDeadlineMs: 30,
	bootMs: 4_000,
	gracefulMs: 200,
};
const cancelClocks: IsolateClocks = {
	pingMs: 1_000,
	pongDeadlineMs: 2_000,
	confirmDeadlineMs: 500,
	bootMs: 4_000,
	gracefulMs: 200,
};
const held: GrokBuildIsolate[] = [];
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
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
async function acquire(
	scriptPath: string,
	limits: IsolateClocks = fast,
): Promise<GrokBuildIsolate> {
	const isolate = await deadline(
		createChildIsolateHost({ scriptPath, limits }).acquire({
			apiKey: "k",
			model,
			mcp: false,
			cwd: process.cwd(),
		}),
		8_000,
		"acquire",
	);
	held.push(isolate);
	return isolate;
}
async function releaseAll(): Promise<void> {
	const pending = held.splice(0);
	await Promise.all(
		pending.map(async (isolate) => {
			isolate.kill("test-cleanup");
			await isolate.dispose();
			await isolate.exited.catch(() => undefined);
		}),
	);
}
async function waitUntil(check: () => boolean, ms: number): Promise<boolean> {
	const started = Date.now();
	while (Date.now() - started < ms) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return check();
}
function lines(path: string): string[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}
afterEach(async () => {
	delete process.env.PI_GROK_BUILD_ISOLATE_FIXTURE;
	delete process.env.PI_GROK_BUILD_ISOLATE_SPAWN_LOG;
	delete process.env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON;
	setGrokBuildIsolateScript(undefined);
	setGrokBuildIsolateClocks({});
	setGrokBuildIsolateHost(undefined);
	await releaseAll();
	await resetGrokBuildSession();
});
describe("isolate regression findings", () => {
	it("accepts a follow-up send after cancel waits out a slow run.cancel", async () => {
		const isolate = await acquire(
			fileURLToPath(new URL("./isolate-fixtures/cancel-delay.mjs", import.meta.url)),
			cancelClocks,
		);
		const first = await deadline(
			isolate.send("first", { model, onDelta() {} }),
			2_000,
			"first send",
		);
		const started = Date.now();
		await deadline(first.cancel(), 2_000, "cancel");
		expect(Date.now() - started).toBeGreaterThanOrEqual(250);
		const second = await deadline(
			isolate.send("second", { model, onDelta() {} }),
			2_000,
			"second send",
		);
		expect(second.id).toBe("run-2");
	});
	it("rejects a pending send after dispose resolves", async () => {
		const isolate = await acquire(
			fileURLToPath(new URL("./isolate-fixtures/stall-send.mjs", import.meta.url)),
		);
		const events: string[] = [];
		isolate.onEvent((event) => events.push(event.kind));
		const outcomePromise = isolate.send("stall", { model, onDelta() {} }).then(
			() => "resolved",
			(error: unknown) => error,
		);
		await deadline(isolate.dispose(), 2_000, "dispose stall");
		const outcome = await Promise.race([
			outcomePromise,
			new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 500)),
		]);
		expect(outcome).toBeInstanceOf(IsolateUnavailableError);
		expect(events).toEqual([]);
	});
	it("rejects a pending wait after dispose resolves", async () => {
		const isolate = await acquire(
			fileURLToPath(new URL("./isolate-fixtures/stall-send.mjs", import.meta.url)),
		);
		const run = await deadline(isolate.send("wait", { model, onDelta() {} }), 2_000, "wait send");
		const waiting = run.wait().then(
			() => "resolved",
			(error: unknown) => error,
		);
		await deadline(isolate.dispose(), 2_000, "dispose wait");
		const outcome = await Promise.race([
			waiting,
			new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 500)),
		]);
		expect(outcome).toBeInstanceOf(IsolateUnavailableError);
	});
	it("settles wait when a tool image omits mimeType", async () => {
		const isolate = await acquire(
			fileURLToPath(new URL("./isolate-fixtures/parse-loop.mjs", import.meta.url)),
		);
		const run = await deadline(
			isolate.send("go", {
				model,
				onDelta() {},
				customTools: {
					echo: {
						description: "Echo",
						execute: async () => ({ content: [{ type: "image", data: "abc" }] }),
					},
				},
			}),
			2_000,
			"image send",
		);
		const outcome = await Promise.race([
			run.wait().then(
				(result) => ({ kind: "settled" as const, status: result.status }),
				() => ({ kind: "rejected" as const, status: "" }),
			),
			new Promise<{ kind: "hang"; status: string }>((resolve) => {
				setTimeout(() => resolve({ kind: "hang", status: "" }), 400);
			}),
		]);
		expect(outcome).toEqual({ kind: "settled", status: "finished" });
	});
	it("rejects boot and removes storeDir when spawn emits error without exit", async () => {
		const prefix = `pi-grok-build-spawn-miss-${randomUUID()}-`;
		const host = createChildIsolateHost({
			execPath: "/no/such/grok-build-isolate-node",
			scriptPath: fileURLToPath(new URL("./isolate-fixtures/child.mjs", import.meta.url)),
			storePrefix: prefix,
			limits: fast,
		});
		const error = await deadline(
			host
				.acquire({
					apiKey: "k",
					model,
					mcp: false,
					cwd: process.cwd(),
				})
				.then(
					() => undefined,
					(caught: unknown) => caught,
				),
			8_000,
			"spawn error",
		);
		expect(error).toBeInstanceOf(IsolateUnavailableError);
		if (!(error instanceof IsolateUnavailableError)) return;
		expect(error.reason).toBe("boot");
		const gone = await waitUntil(
			() => readdirSync(tmpdir()).filter((name) => name.startsWith(prefix)).length === 0,
			1_000,
		);
		expect(gone).toBe(true);
	});
	it("reaps an idle child after its parent exits", { timeout: 30_000 }, async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-grok-build-idle-"));
		const pidFile = join(dir, "pid");
		const parentPath = fileURLToPath(
			new URL("./isolate-fixtures/idle-parent.mjs", import.meta.url),
		);
		const parent = spawn(process.execPath, [parentPath, pidFile], { stdio: "ignore" });
		try {
			const parentCode = await deadline(
				new Promise<number | null>((resolve) => {
					parent.on("exit", (code) => resolve(code));
				}),
				20_000,
				"idle parent",
			);
			const childLog = (): string => {
				try {
					return readFileSync(`${pidFile}.log`, "utf8").slice(0, 400);
				} catch {
					return "no child log";
				}
			};
			expect(parentCode, childLog()).toBe(0);
			const pid = Number(readFileSync(pidFile, "utf8"));
			const gone = await waitUntil(() => !alive(pid), 3_000);
			if (!gone) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					/* already gone */
				}
			}
			expect(gone, childLog()).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
	it("retries the child after a boot failure instead of latching the fallback", {
		timeout: 15_000,
	}, async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-grok-build-probe-"));
		const logPath = join(dir, "pids");
		process.env.PI_GROK_BUILD_ISOLATE_FIXTURE = "boot-spin";
		process.env.PI_GROK_BUILD_ISOLATE_SPAWN_LOG = logPath;
		// The in-process fallback's Agent.create waits on a network model catalog
		// before it can fail, and under concurrent suite load that wait once
		// outgrew this test's 8s turn deadline. An empty local catalog makes the
		// fallback fail fast and offline instead: the model is not in the list,
		// so create rejects without a request.
		process.env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON = "[]";
		// The spawn log records a child only once the child reaches the
		// fixture's first line, so the boot clock must clear node child
		// startup with room for a loaded machine. At 250ms a rare stall once
		// killed the child before it wrote, and the count assertion below
		// failed while every behavior assertion passed. Observed startup
		// ranges from ~40ms idle to ~113ms under heavy load; 1000ms keeps a
		// wide margin without slowing the test much.
		setGrokBuildIsolateClocks({
			pingMs: 40,
			pongDeadlineMs: 80,
			confirmDeadlineMs: 30,
			bootMs: 1_000,
			gracefulMs: 80,
		});
		setGrokBuildIsolateScript(
			fileURLToPath(new URL("./isolate-fixtures/child.mjs", import.meta.url)),
		);
		setGrokBuildIsolateHost(undefined);
		const warnings: string[] = [];
		const original = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map((arg) => String(arg)).join(" "));
		};
		try {
			const first = await deadline(
				streamGrokBuild(
					sessionModel,
					transcript([{ role: "user", content: "boot wedge", timestamp: 1 }]),
					{ apiKey: "test-key" },
				).result(),
				8_000,
				"first turn",
			);
			expect(first.stopReason).toBe("error");
			expect(first.errorMessage).toMatch(/fresh agent/);
			expect(first.errorMessage).not.toMatch(/Invalid User API Key/);
			const second = await deadline(
				streamGrokBuild(
					sessionModel,
					transcript([{ role: "user", content: "second turn", timestamp: 2 }]),
					{ apiKey: "test-key" },
				).result(),
				8_000,
				"second turn",
			);
			expect(second.stopReason).toBe("error");
			expect(second.errorMessage).toMatch(/fresh agent/);
			expect(lines(logPath).length).toBeGreaterThanOrEqual(2);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toMatch(/Falling back to an in-process agent/);
		} finally {
			console.warn = original;
			delete process.env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON;
			for (const line of lines(logPath)) {
				const pid = Number(line);
				if (pid > 0) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {
						/* already gone */
					}
				}
			}
			await rm(dir, { recursive: true, force: true });
		}
	});
});
describe("isolate frame parsers", () => {
	it("normalizes an MCP tool result image that the SDK reports as protobuf bytes", () => {
		const update = {
			type: "tool-call-completed",
			callId: "call-1",
			modelCallId: "mc-1",
			toolCall: {
				type: "mcp",
				args: { toolName: "read" },
				result: {
					status: "success",
					value: {
						isError: false,
						content: [
							{ text: { text: "Host copy: /tmp/shot.png (70 bytes)" } },
							{ image: { data: new Uint8Array([1, 2, 3, 4]), mimeType: "image/png" } },
						],
					},
				},
			},
		};
		expect(parseChildMessage({ kind: "delta", id: "d1", update })).toEqual({
			kind: "delta",
			id: "d1",
			update: {
				type: "tool-call-completed",
				callId: "call-1",
				modelCallId: "mc-1",
				toolCall: {
					type: "mcp",
					args: { toolName: "read" },
					result: {
						status: "success",
						value: {
							isError: false,
							content: [
								{ text: { text: "Host copy: /tmp/shot.png (70 bytes)" } },
								{ image: { data: "AQIDBA==", mimeType: "image/png" } },
							],
						},
					},
				},
			},
		});
		// The same bytes as a plain digit-key object, as a JSON round-trip would leave them.
		const digitKeys: Record<string, unknown> = { "0": 5, "1": 6, "2": 7 };
		const asObject = {
			type: "tool-call-completed",
			callId: "call-2",
			modelCallId: "mc-2",
			toolCall: {
				type: "mcp",
				args: { toolName: "read" },
				result: {
					status: "success",
					value: {
						isError: false,
						content: [{ image: { data: digitKeys, mimeType: "image/png" } }],
					},
				},
			},
		};
		expect(parseChildMessage({ kind: "delta", id: "d2", update: asObject })).toEqual({
			kind: "delta",
			id: "d2",
			update: {
				type: "tool-call-completed",
				callId: "call-2",
				modelCallId: "mc-2",
				toolCall: {
					type: "mcp",
					args: { toolName: "read" },
					result: {
						status: "success",
						value: {
							isError: false,
							content: [{ image: { data: "BQYH", mimeType: "image/png" } }],
						},
					},
				},
			},
		});
		for (const data of [
			42,
			{ "0": 256 },
			{ "0": -1 },
			{ "0": 1.5 },
			{ "0": Number.NaN },
			{ "0": 1, "00": 2 },
			[300, 2],
		]) {
			expect(
				parseChildMessage({
					kind: "delta",
					id: "d3",
					update: {
						type: "tool-call-completed",
						callId: "call-3",
						modelCallId: "mc-3",
						toolCall: {
							type: "mcp",
							args: { toolName: "read" },
							result: {
								status: "success",
								value: {
									isError: false,
									content: [{ image: { data, mimeType: "image/png" } }],
								},
							},
						},
					},
				}),
			).toBeUndefined();
		}
	});
	it("normalizes an MCP tool result image that the SDK reports as the Buffer JSON form", () => {
		// The SDK's local agent store JSON round-trips a Buffer as
		// { type: "Buffer", data: [...] }. An update echoed through the store
		// carries that form, captured from a live Grok Build turn.
		const data: unknown = { type: "Buffer", data: [1, 2, 3, 4] };
		const image = { data, mimeType: "image/png" };
		const update = {
			type: "tool-call-completed",
			callId: "call-1",
			modelCallId: "mc-1",
			toolCall: {
				type: "mcp",
				args: { toolName: "read" },
				result: {
					status: "success",
					value: {
						isError: false,
						content: [{ text: { text: "Read image file [image/png]" } }, { image }],
					},
				},
			},
		};
		// The repair rewrites image.data in place, so the parsed frame carries the
		// repaired input, with the bytes as base64.
		expect(parseChildMessage({ kind: "delta", id: "d1", update })).toEqual({
			kind: "delta",
			id: "d1",
			update,
		});
		expect(image.data).toBe("AQIDBA==");
	});
	it("leaves a Buffer-shaped image data that does not carry bytes unrecognized", () => {
		for (const data of [
			{ type: "Buffer", data: [300, 2] },
			{ type: "Buffer", data: "AQIDBA==" },
			{ type: "Buffer" },
			{ type: "buffer", data: [1, 2] },
		]) {
			expect(
				parseChildMessage({
					kind: "delta",
					id: "d2",
					update: {
						type: "tool-call-completed",
						callId: "call-2",
						modelCallId: "mc-2",
						toolCall: {
							type: "mcp",
							args: { toolName: "read" },
							result: {
								status: "success",
								value: {
									isError: false,
									content: [{ image: { data, mimeType: "image/png" } }],
								},
							},
						},
					},
				}),
			).toBeUndefined();
		}
	});
	it("repairs image bytes nested under a task update", () => {
		const taskUpdate = {
			type: "tool-call-completed",
			callId: "call-1",
			modelCallId: "mc-1",
			toolCall: {
				type: "mcp",
				args: { toolName: "read" },
				result: {
					status: "success",
					value: {
						isError: false,
						content: [
							{ image: { data: { "0": 1, "1": 2, "2": 3, "3": 4 }, mimeType: "image/png" } },
						],
					},
				},
			},
		};
		expect(
			parseChildMessage({
				kind: "delta",
				id: "d4",
				update: {
					type: "tool-call-delta",
					callId: "outer",
					modelCallId: "mc-outer",
					taskUpdate,
				},
			}),
		).toEqual({
			kind: "delta",
			id: "d4",
			update: {
				type: "tool-call-delta",
				callId: "outer",
				modelCallId: "mc-outer",
				taskUpdate: {
					...taskUpdate,
					toolCall: {
						...taskUpdate.toolCall,
						result: {
							status: "success",
							value: {
								isError: false,
								content: [{ image: { data: "AQIDBA==", mimeType: "image/png" } }],
							},
						},
					},
				},
			},
		});
	});
});
