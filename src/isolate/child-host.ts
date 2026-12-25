import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import type { InteractionUpdate, RunResult } from "@cursor/sdk";
import { readCachedGrokBuildModels } from "../model-cache.js";
import { ensureGrokBuildAutoListItem } from "../models.js";
import { errorText, scrubGrokBuildText } from "../output.js";
import { GROK_BUILD_TEMP_PREFIX, grokBuildTempDir } from "../temp-paths.js";
import {
	type ChildToParent,
	currentIsolateClocks,
	type GrokBuildIsolate,
	type GrokBuildIsolateHost,
	type GrokBuildIsolateRun,
	type IsolateClocks,
	type IsolateDeathReason,
	type IsolateEvent,
	type IsolateInit,
	type IsolateTool,
	type IsolateToolSpec,
	IsolateUnavailableError,
	type ParentToChild,
	parseChildMessage,
	type SteerOutcome,
} from "./index.js";
import { createIsolateSupervisor, type IsolateSupervisor } from "./supervisor.js";

export type IsolateLaunch = {
	scriptPath?: string;
	execPath?: string;
	storePrefix?: string;
	limits?: Partial<IsolateClocks>;
	/** Where the saved model catalog lives. The caller supplies this because this module is imported lazily, and a lazy import escapes pi's mapping of host-provided packages. */
	agentDir?: string;
};

type Waiter = {
	resolve: (message: ChildToParent) => void;
	reject: (error: unknown) => void;
};

type RunWaiter = {
	resolve: (result: RunResult) => void;
	reject: (error: unknown) => void;
};

type RunSlot = {
	id: string;
	settled?: RunResult;
	waiters: RunWaiter[];
	proxy: GrokBuildIsolateRun;
};

type ExitStatus = { code: number | null; signal: NodeJS.Signals | null };

const childStdio: ["ignore", "ignore", "ignore", "ipc"] = ["ignore", "ignore", "ignore", "ipc"];

export function createChildIsolateHost(launch: IsolateLaunch = {}): GrokBuildIsolateHost {
	const clocks = currentIsolateClocks(launch.limits);
	const scriptPath = launch.scriptPath ?? fileURLToPath(new URL("./child.js", import.meta.url));
	const execPath = launch.execPath ?? process.execPath;
	const storePrefix = launch.storePrefix ?? GROK_BUILD_TEMP_PREFIX;
	return {
		acquire: (init) =>
			startIsolate({ scriptPath, execPath, storePrefix, clocks, agentDir: launch.agentDir, init }),
	};
}

async function startIsolate(launch: {
	scriptPath: string;
	execPath: string;
	storePrefix: string;
	clocks: IsolateClocks;
	agentDir?: string;
	init: IsolateInit;
}): Promise<GrokBuildIsolate> {
	const storeDir = await mkdtemp(join(tmpdir(), launch.storePrefix));
	let child: ChildProcess;
	try {
		child = spawn(launch.execPath, [launch.scriptPath], {
			stdio: childStdio,
			detached: true,
			env: childEnvironment(savedCatalogJson(launch.init.apiKey, launch.agentDir)),
		});
	} catch (error) {
		await rm(storeDir, { recursive: true, force: true }).catch(() => undefined);
		throw new IsolateUnavailableError("boot", errorText(error));
	}
	return bindChild(child, storeDir, launch.clocks, launch.init);
}

function childEnvironment(catalogJson: string | undefined): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	if (process.versions.bun) env.BUN_BE_BUN = "1";
	// Agent.create validates the model against a catalog. Without this variable
	// it fetches GET /v1/models and waits out its own ten-second ceiling before
	// creating the agent unchecked, so a slow network kills the boot inside the
	// boot budget. The saved catalog for this key answers offline.
	if (catalogJson !== undefined) env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON = catalogJson;
	return env;
}

function savedCatalogJson(apiKey: string, agentDir: string | undefined): string | undefined {
	if (agentDir === undefined) return undefined;
	const cached = readCachedGrokBuildModels(apiKey, agentDir);
	// The catalog the child validates against must accept the auto-smart
	// selections the provider offers, even when the saved list still names
	// Auto as the bare default entry.
	return cached !== undefined ? JSON.stringify(ensureGrokBuildAutoListItem(cached)) : undefined;
}

function bindChild(
	child: ChildProcess,
	storeDir: string,
	clocks: IsolateClocks,
	init: IsolateInit,
): Promise<GrokBuildIsolate> {
	let death: IsolateUnavailableError | undefined;
	let ready = false;
	let disposing = false;
	let killed = false;
	let emitted = false;
	let exitStatus: ExitStatus | undefined;
	let supervisor: IsolateSupervisor | undefined;
	let disposePromise: Promise<void> | undefined;
	let disposeFinish: (() => void) | undefined;
	// Delta frames carry the id of the send whose run produced them, so each
	// send's frames reach only its own callback. Routing by id keeps a
	// cancelled or replaced run's late frames off the newest send's callback,
	// where they would stream into the live turn's message and cut it as a
	// rewrite. A frame whose send is unknown is debris and is dropped. The
	// handlers live as long as the isolate: the run a steer queues streams
	// through the send that steered, so its frames must keep flowing after the
	// steered-from run settles.
	const deltaHandlers = new Map<string, (update: InteractionUpdate) => void>();
	let activeTools: Record<string, IsolateTool> = {};
	const waiters = new Map<string, Waiter>();
	const runs = new Map<string, RunSlot>();
	const earlyResults = new Map<string, RunResult>();
	const listeners: Array<(event: IsolateEvent) => void> = [];
	let resolveExited: (status: ExitStatus) => void = () => undefined;
	const exited = new Promise<ExitStatus>((resolve) => {
		resolveExited = resolve;
	});
	const bootTimer = setTimeout(() => {
		die("boot", "Grok Build agent isolate was not ready.");
	}, clocks.bootMs);

	function die(reason: IsolateDeathReason, detail: string): void {
		if (death) return;
		death = new IsolateUnavailableError(reason, detail);
		supervisor?.stop();
		clearTimeout(bootTimer);
		killGroup();
		deltaHandlers.clear();
		const error = death;
		for (const waiter of waiters.values()) waiter.reject(error);
		waiters.clear();
		for (const slot of runs.values()) {
			const pending = slot.waiters;
			slot.waiters = [];
			for (const waiter of pending) waiter.reject(error);
		}
		if (
			!disposing &&
			!emitted &&
			(reason === "wedged" || reason === "crashed" || reason === "protocol")
		) {
			emitted = true;
			const event: IsolateEvent = { kind: reason, detail };
			for (const listener of [...listeners]) listener(event);
		}
	}

	function killGroup(): void {
		if (killed) return;
		killed = true;
		const pid = child.pid;
		if (pid === undefined || pid <= 0) return;
		// Windows has no process groups. There the group kill failed with
		// ESRCH, which read as "already gone" and skipped the direct kill,
		// so every killed child kept running.
		if (process.platform === "win32") {
			killDirect(pid);
			return;
		}
		try {
			process.kill(-pid, "SIGKILL");
		} catch (error) {
			if (isErrno(error, "ESRCH")) return;
			killDirect(pid);
		}
	}

	function post(message: ParentToChild): boolean {
		if (!child.connected) return false;
		try {
			return child.send(message);
		} catch {
			return false;
		}
	}

	function rpc(message: ParentToChild): Promise<ChildToParent> {
		if (death) return Promise.reject(death);
		return new Promise((resolve, reject) => {
			waiters.set(message.id, { resolve, reject });
			if (post(message)) return;
			waiters.delete(message.id);
			die(ready ? "crashed" : "boot", "Grok Build agent isolate channel closed.");
			reject(
				death ?? new IsolateUnavailableError("crashed", "Grok Build agent isolate channel closed."),
			);
		});
	}

	function settleWaiter(message: ChildToParent): void {
		const waiter = waiters.get(message.id);
		if (!waiter) return;
		waiters.delete(message.id);
		waiter.resolve(message);
	}

	function materialize(runId: string, canSteer: boolean): GrokBuildIsolateRun {
		const existing = runs.get(runId);
		if (existing) return existing.proxy;
		const slot: RunSlot = {
			id: runId,
			waiters: [],
			proxy: {
				id: runId,
				wait: () => waitForRun(runId),
				cancel: () => cancelRun(runId),
			},
		};
		if (canSteer) slot.proxy = { ...slot.proxy, steer: (text) => steerRun(runId, text) };
		runs.set(runId, slot);
		const early = earlyResults.get(runId);
		if (early) {
			earlyResults.delete(runId);
			settleRun(runId, early);
		}
		return slot.proxy;
	}

	function waitForRun(runId: string): Promise<RunResult> {
		if (death) return Promise.reject(death);
		const slot = runs.get(runId);
		if (!slot) return Promise.reject(new Error("Grok Build agent isolate run is gone."));
		if (slot.settled) return Promise.resolve(slot.settled);
		return new Promise((resolve, reject) => {
			slot.waiters.push({ resolve, reject });
		});
	}

	function settleRun(runId: string, result: RunResult): void {
		const slot = runs.get(runId);
		if (!slot) {
			earlyResults.set(runId, result);
			return;
		}
		if (slot.settled) return;
		slot.settled = result;
		const pending = slot.waiters;
		slot.waiters = [];
		for (const waiter of pending) waiter.resolve(result);
	}

	async function cancelRun(runId: string): Promise<void> {
		if (death) return;
		const id = randomUUID();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const outcome = await new Promise<"ack" | "timeout" | "dead">((resolve) => {
			waiters.set(id, {
				resolve: () => resolve("ack"),
				reject: () => resolve("dead"),
			});
			timer = setTimeout(() => {
				if (!waiters.has(id)) return;
				waiters.delete(id);
				resolve("timeout");
			}, clocks.pongDeadlineMs);
			if (!post({ kind: "cancel", id, runId })) {
				waiters.delete(id);
				resolve("dead");
			}
		});
		if (timer) clearTimeout(timer);
		if (outcome === "timeout" && !death)
			die("wedged", "Grok Build agent isolate did not acknowledge cancel.");
	}

	async function steerRun(runId: string, text: string): Promise<SteerOutcome> {
		if (death) throw death;
		const reply = await rpc({ kind: "steer", id: randomUUID(), runId, text });
		if (reply.kind !== "steer-ack") throw new Error("Grok Build agent isolate steer failed.");
		if (reply.outcome === "queued") {
			return reply.runId
				? { outcome: "queued", run: materialize(reply.runId, true) }
				: { outcome: "queued" };
		}
		return reply.outcome;
	}

	function startSupervisor(): void {
		supervisor = createIsolateSupervisor({
			pingMs: clocks.pingMs,
			pongDeadlineMs: clocks.pongDeadlineMs,
			confirmDeadlineMs: clocks.confirmDeadlineMs,
			setTimer(callback, ms) {
				const handle = setTimeout(callback, ms);
				return {
					clear() {
						clearTimeout(handle);
					},
				};
			},
			sendPing(seq) {
				post({ kind: "ping", id: randomUUID(), seq });
			},
			onKill() {
				die("wedged", "Grok Build agent isolate stopped answering.");
			},
		});
		supervisor.start();
	}

	function onMessage(raw: unknown): void {
		if (death) return;
		const message = parseChildMessage(raw);
		if (!message) {
			die(
				"protocol",
				`Grok Build agent isolate sent an unrecognized frame.${dumpUnrecognizedFrame(raw, init.apiKey)}`,
			);
			return;
		}
		if (message.kind === "ready") {
			if (!ready) {
				ready = true;
				clearTimeout(bootTimer);
				startSupervisor();
			}
			settleWaiter(message);
			return;
		}
		supervisor?.received();
		switch (message.kind) {
			case "pong":
				return;
			case "sent":
			case "steer-ack":
			case "usage":
			case "cancel-ack":
			case "disposed":
				settleWaiter(message);
				return;
			case "fail": {
				const waiter = waiters.get(message.id);
				if (waiter) {
					waiters.delete(message.id);
					waiter.reject(new Error(message.message));
					return;
				}
				if (!ready) die("boot", message.message);
				return;
			}
			case "delta": {
				const handler = deltaHandlers.get(message.id);
				if (handler) handler(message.update);
				return;
			}
			case "run-settled":
				settleRun(message.runId, message.result);
				return;
			case "tool-execute":
				forwardTool(message);
				return;
			default: {
				const unreachable: never = message;
				void unreachable;
			}
		}
	}

	function forwardTool(message: Extract<ChildToParent, { kind: "tool-execute" }>): void {
		const tool = activeTools[message.name];
		if (!tool) {
			post({
				kind: "tool-result",
				id: message.id,
				callId: message.callId,
				error: `Unknown tool ${message.name}.`,
			});
			return;
		}
		const context = message.toolCallId ? { toolCallId: message.toolCallId } : {};
		void tool.execute(message.args, context).then(
			(result) => {
				if (!death) post({ kind: "tool-result", id: message.id, callId: message.callId, result });
			},
			(error: unknown) => {
				if (!death)
					post({
						kind: "tool-result",
						id: message.id,
						callId: message.callId,
						error: errorText(error),
					});
			},
		);
	}

	const isolate: GrokBuildIsolate = {
		storeDir,
		exited,
		async send(message, options) {
			if (death) throw death;
			activeTools = options.customTools ?? {};
			const id = randomUUID();
			// Registered before the rpc posts: a run's first deltas can precede
			// the sent reply.
			deltaHandlers.set(id, options.onDelta);
			const reply = await rpc({
				kind: "send",
				id,
				message,
				model: options.model,
				tools: toolSpecs(options.customTools),
			});
			if (reply.kind !== "sent") {
				deltaHandlers.delete(id);
				throw new Error("Grok Build agent isolate send failed.");
			}
			return materialize(reply.runId, reply.canSteer);
		},
		async getUsage() {
			if (death) return undefined;
			try {
				const reply = await rpc({ kind: "get-usage", id: randomUUID() });
				return reply.kind === "usage" ? reply.usage : undefined;
			} catch (error) {
				if (death) return undefined;
				throw error;
			}
		},
		dispose() {
			if (disposePromise) return disposePromise;
			disposing = true;
			supervisor?.stop();
			disposePromise = (async () => {
				if (!death && !exitStatus && child.connected) {
					await new Promise<void>((resolve) => {
						let finished = false;
						const finish = () => {
							if (finished) return;
							finished = true;
							clearTimeout(timer);
							resolve();
						};
						const timer = setTimeout(() => {
							killGroup();
							finish();
						}, clocks.gracefulMs);
						disposeFinish = finish;
						const id = randomUUID();
						if (!post({ kind: "dispose", id })) {
							killGroup();
							finish();
						}
					});
				}
				if (!exitStatus) killGroup();
				await exited;
			})().catch(() => undefined);
			return disposePromise;
		},
		kill(reason) {
			die("wedged", reason.endsWith(".") ? reason : `${reason}.`);
		},
		onEvent(listener) {
			listeners.push(listener);
		},
	};

	function finishExit(status: ExitStatus): void {
		if (exitStatus) return;
		exitStatus = status;
		if (!death)
			die(
				ready ? "crashed" : "boot",
				`Grok Build agent isolate exited (${describeExit(status.code, status.signal)}).`,
			);
		disposeFinish?.();
		const settled = exitStatus;
		void rm(storeDir, { recursive: true, force: true }).finally(() => resolveExited(settled));
	}

	child.on("message", onMessage);
	child.on("error", (error) => {
		if (!death) die(ready ? "crashed" : "boot", error.message);
		// A failed spawn emits error and no exit, and pid stays unset. A live
		// child's error is followed by the exit event, which records the signal.
		if (child.pid === undefined) finishExit({ code: null, signal: null });
	});
	child.on("disconnect", () => {
		if (death || disposing || exitStatus) return;
		die(ready ? "crashed" : "boot", "Grok Build agent isolate disconnected.");
	});
	child.on("exit", (code, signal) => {
		finishExit({ code, signal });
	});

	const createId = randomUUID();
	const created = rpc({
		kind: "create",
		id: createId,
		apiKey: init.apiKey,
		model: init.model,
		mcp: init.mcp,
		cwd: init.cwd,
		storeDir,
	})
		.then((reply) => {
			if (reply.kind !== "ready")
				throw new IsolateUnavailableError("boot", "Grok Build agent isolate did not become ready.");
			return isolate;
		})
		.catch((error: unknown) => {
			if (!death) die("boot", errorText(error));
			return Promise.reject(death ?? error);
		});
	return created;
}

function toolSpecs(tools: Record<string, IsolateTool> | undefined): IsolateToolSpec[] {
	if (!tools) return [];
	const specs: IsolateToolSpec[] = [];
	for (const [name, tool] of Object.entries(tools)) {
		specs.push({
			name,
			description: tool.description,
			...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
		});
	}
	return specs;
}

function killDirect(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// The process is already gone.
	}
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
	if (signal) return `signal ${signal}`;
	return `code ${code ?? "none"}`;
}

// Nothing else records a frame the child sent that parseChildMessage rejects,
// so a protocol death leaves no evidence of its cause. Write the raw frame to
// the host temp directory before dying and name the file in the error.
function dumpUnrecognizedFrame(raw: unknown, apiKey: string): string {
	try {
		const dir = grokBuildTempDir("protocol-frame");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `${randomUUID()}.json`);
		let text: string;
		try {
			text = JSON.stringify(
				raw,
				(_key, value) =>
					value instanceof Uint8Array
						? { __bytes: Array.from(value), __encoding: value.constructor.name }
						: value,
				2,
			);
		} catch {
			text = inspect(raw, { depth: 8 });
		}
		writeFileSync(file, scrubGrokBuildText(text, apiKey));
		return ` The unrecognized frame is at ${file}.`;
	} catch {
		return "";
	}
}

function isErrno(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
