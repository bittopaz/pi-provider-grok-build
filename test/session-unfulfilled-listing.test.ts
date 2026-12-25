import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { model, transcript } from "./stream-harness.js";

const sdk = vi.hoisted(() => ({
	create: vi.fn(),
	storeDirs: [] as string[],
}));

vi.mock("@cursor/sdk", () => ({
	Agent: { create: sdk.create },
	Cursor: { models: { list: vi.fn() } },
	JsonlLocalAgentStore: class {
		rootDir: string;
		constructor(rootDir: string) {
			sdk.storeDirs.push(rootDir);
			this.rootDir = rootDir;
		}
	},
}));

import { setGrokBuildIsolateHost } from "../src/isolate/index.js";
import { createInProcessIsolateHost } from "../src/isolate/inprocess.js";
import { resetGrokBuildSession, setGrokBuildToolSource, streamGrokBuild } from "../src/provider.js";
import { setGrokBuildTurnDeadlineMs, TURN_DEADLINE_MS } from "../src/session.js";

setGrokBuildIsolateHost(createInProcessIsolateHost());

type DeltaOptions = {
	onDelta?: (event: {
		update: {
			type: string;
			text?: string;
			callId?: string;
			callCount?: number;
			toolCall?: { type: string; args?: Record<string, unknown>; result?: unknown };
		};
	}) => void;
	local?: {
		customTools?: {
			echo?: {
				execute: (args: { label: string }, context: { toolCallId?: string }) => Promise<unknown>;
			};
		};
	};
};

// Grok Build can refuse a tool call before invoking it, when the model emits
// the arguments as a JSON string rather than an object. The step then
// completes having announced calls that never started or executed, the model
// sees the refusal inside its run and retries, and the turn stays alive. The
// unfulfilled-listing trace line is the only pi-side record of the loss.
describe("a tool listing the step completes without delivering", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildToolSource(() => []);
		setGrokBuildTurnDeadlineMs(1_500);
		await resetGrokBuildSession();
	});
	afterEach(() => {
		setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
	});

	function finishedAgent(send: ReturnType<typeof vi.fn>) {
		sdk.create.mockResolvedValue({
			send,
			getUsage: async () => ({
				usage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
				},
				runs: [],
			}),
			[Symbol.asyncDispose]: async () => undefined,
		});
	}

	async function traceLines(file: string): Promise<Array<Record<string, unknown>>> {
		const text = await readFile(file, "utf8");
		return text
			.split("\n")
			.filter((line) => line.trim().length > 0)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	async function unfulfilledLine(file: string): Promise<{ listed: number; delivered: number }> {
		return vi.waitFor(async () => {
			const entry = (await traceLines(file)).find((row) => row.event === "unfulfilled-listing");
			expect(entry).toBeDefined();
			return entry as { listed: number; delivered: number };
		});
	}

	it("traces the shortfall when no announced call reaches the executor", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const dir = await mkdtemp(join(tmpdir(), "grok-build-unfulfilled-"));
		const file = join(dir, "trace.jsonl");
		process.env.PI_GROK_BUILD_TURN_TRACE = "1";
		process.env.PI_GROK_BUILD_TURN_TRACE_FILE = file;
		try {
			const send = vi.fn(async (_text: string, options: DeltaOptions) => {
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				options.onDelta?.({ update: { type: "step-completed" } });
				options.onDelta?.({ update: { type: "text-delta", text: "Retrying the call." } });
				options.onDelta?.({ update: { type: "turn-ended" } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: async () => undefined,
				};
			});
			finishedAgent(send);

			const message = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result();

			// The refusal never reaches this session, so the run continues and
			// the turn still finishes.
			expect(message.stopReason).toBe("stop");
			const line = await unfulfilledLine(file);
			expect(line.listed).toBe(1);
			expect(line.delivered).toBe(0);
		} finally {
			delete process.env.PI_GROK_BUILD_TURN_TRACE;
			delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("traces a partial shortfall when only some announced calls arrive", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const dir = await mkdtemp(join(tmpdir(), "grok-build-unfulfilled-"));
		const file = join(dir, "trace.jsonl");
		process.env.PI_GROK_BUILD_TURN_TRACE = "1";
		process.env.PI_GROK_BUILD_TURN_TRACE_FILE = file;
		try {
			const send = vi.fn(async (_text: string, options: DeltaOptions) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				options.onDelta?.({ update: { type: "step-completed" } });
				return {
					wait: () =>
						pending.then(
							() => ({ status: "finished" as const, result: "" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			});
			finishedAgent(send);

			const message = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result();

			// The call that arrived is delivered and closes the turn.
			expect(message.stopReason).toBe("toolUse");
			expect(message.content).toContainEqual({
				type: "toolCall",
				id: "call-1",
				name: "echo",
				arguments: { label: "run" },
			});
			const line = await unfulfilledLine(file);
			expect(line.listed).toBe(2);
			expect(line.delivered).toBe(1);
		} finally {
			delete process.env.PI_GROK_BUILD_TURN_TRACE;
			delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("traces nothing when every announced call reaches the executor", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const dir = await mkdtemp(join(tmpdir(), "grok-build-unfulfilled-"));
		const file = join(dir, "trace.jsonl");
		process.env.PI_GROK_BUILD_TURN_TRACE = "1";
		process.env.PI_GROK_BUILD_TURN_TRACE_FILE = file;
		try {
			const send = vi.fn(async (_text: string, options: DeltaOptions) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				options.onDelta?.({ update: { type: "step-completed" } });
				return {
					wait: () =>
						pending.then(
							() => ({ status: "finished" as const, result: "" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			});
			finishedAgent(send);

			const message = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result();

			expect(message.stopReason).toBe("toolUse");
			// The close line lands after the step-completed that would have
			// carried the event, so its presence settles the absence.
			await vi.waitFor(async () => {
				const written = await traceLines(file);
				expect(written.some((row) => row.event === "close" && row.reason === "toolUse")).toBe(true);
			});
			const written = await traceLines(file);
			expect(written.some((row) => row.event === "unfulfilled-listing")).toBe(false);
		} finally {
			delete process.env.PI_GROK_BUILD_TURN_TRACE;
			delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("traces no shortfall for a step the SDK replays from an earlier turn", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const dir = await mkdtemp(join(tmpdir(), "grok-build-unfulfilled-"));
		const file = join(dir, "trace.jsonl");
		process.env.PI_GROK_BUILD_TURN_TRACE = "1";
		process.env.PI_GROK_BUILD_TURN_TRACE_FILE = file;
		try {
			let toolResult: Promise<unknown> | undefined;
			const send = vi.fn(async (_text: string, options: DeltaOptions) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
				toolResult = execute({ label: "run" }, { toolCallId: "call-1" });
				return {
					wait: async () => {
						options.onDelta?.({ update: { type: "step-completed" } });
						await toolResult;
						// The replay re-announces the listing of a call this
						// executor ran in the earlier turn.
						options.onDelta?.({ update: { type: "step-started" } });
						options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
						options.onDelta?.({
							update: { type: "tool-call-started", callId: "call-1", toolCall: { type: "echo" } },
						});
						options.onDelta?.({
							update: {
								type: "tool-call-completed",
								callId: "call-1",
								toolCall: { type: "echo", result: { content: [{ type: "text", text: "log" }] } },
							},
						});
						options.onDelta?.({ update: { type: "model-call-completed" } });
						options.onDelta?.({ update: { type: "step-completed" } });
						options.onDelta?.({ update: { type: "step-started" } });
						options.onDelta?.({ update: { type: "text-delta", text: "The report is ready." } });
						return { status: "finished" as const, result: "" };
					},
					cancel: async () => undefined,
				};
			});
			finishedAgent(send);

			const called = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result();
			expect(called.stopReason).toBe("toolUse");

			const resumed = await streamGrokBuild(
				model,
				transcript([
					{ role: "user", content: "collect the causes", timestamp: 1 },
					{ ...called, stopReason: "toolUse", timestamp: 2 },
					{
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "echo",
						content: [{ type: "text", text: "log" }],
						isError: false,
						timestamp: 3,
					},
				]),
				{ apiKey: "test-key" },
			).result();

			expect(resumed.stopReason).toBe("stop");
			// The replayed-step line proves the replay's frames streamed, and the
			// settled close proves no trace line is still in flight, so the
			// absence below is settled.
			await vi.waitFor(async () => {
				const written = await traceLines(file);
				expect(written.some((row) => row.event === "replayed-step")).toBe(true);
				expect(written.some((row) => row.event === "close" && row.reason === "stop")).toBe(true);
			});
			const written = await traceLines(file);
			expect(written.filter((row) => row.event === "unfulfilled-listing")).toEqual([]);
		} finally {
			delete process.env.PI_GROK_BUILD_TURN_TRACE;
			delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("traces the shortfall for a refusal that streams while the sink is closed", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const dir = await mkdtemp(join(tmpdir(), "grok-build-unfulfilled-"));
		const file = join(dir, "trace.jsonl");
		process.env.PI_GROK_BUILD_TURN_TRACE = "1";
		process.env.PI_GROK_BUILD_TURN_TRACE_FILE = file;
		try {
			let toolResult: Promise<unknown> | undefined;
			let sendReturned!: () => void;
			const sendDone = new Promise<void>((resolve) => {
				sendReturned = resolve;
			});
			const send = vi.fn(async (_text: string, options: DeltaOptions) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
				toolResult = execute({ label: "run" }, { toolCallId: "call-1" });
				options.onDelta?.({ update: { type: "step-completed" } });
				sendReturned();
				return {
					wait: () =>
						toolResult?.then(
							() => ({ status: "finished" as const, result: "" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
					// planSteer awaits this while the sink is still closed, and the
					// refused call's listing and step-completed stream inside it.
					steer: async () => {
						options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
						options.onDelta?.({ update: { type: "step-completed" } });
						options.onDelta?.({ update: { type: "step-started" } });
						options.onDelta?.({ update: { type: "text-delta", text: "I'll inspect." } });
						return "complete_delivered" as const;
					},
				};
			});
			finishedAgent(send);

			const called = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result();
			await sendDone;
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(called.stopReason).toBe("toolUse");

			const steered = await streamGrokBuild(
				model,
				transcript([
					{ role: "user", content: "collect the causes", timestamp: 1 },
					{ ...called, stopReason: "toolUse", timestamp: 2 },
					{
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "echo",
						content: [{ type: "text", text: "log" }],
						isError: false,
						timestamp: 3,
					},
					{ role: "user", content: "also note the second cause", timestamp: 4 },
				]),
				{ apiKey: "test-key" },
			).result();

			expect(steered.stopReason).toBe("stop");
			const line = await unfulfilledLine(file);
			expect(line.listed).toBe(1);
			expect(line.delivered).toBe(0);
		} finally {
			delete process.env.PI_GROK_BUILD_TURN_TRACE;
			delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
			await rm(dir, { recursive: true, force: true });
		}
	});
});
