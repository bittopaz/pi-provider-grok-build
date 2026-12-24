import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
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

type Update = {
	type: string;
	text?: string;
	callId?: string;
	callCount?: number;
	toolCall?: { type: string; args?: Record<string, unknown>; result?: unknown };
};

type DeltaOptions = {
	onDelta?: (event: { update: Update }) => void;
	local?: {
		customTools?: {
			echo?: {
				execute: (args: { label: string }, context: { toolCallId?: string }) => Promise<unknown>;
			};
		};
	};
};

// A retried run replays recorded steps: the call ids an earlier turn of the
// same agent already executed stream again as tool-call frames that complete
// without this session's executor ever seeing them. One replay rides a
// normal resume, so the turn must survive it, while a genuinely new call the
// executor never sees must still fail the turn.
describe("a step the SDK replays from an earlier turn", () => {
	let dir: string | undefined;
	let file: string | undefined;

	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		setGrokBuildTurnDeadlineMs(1_500);
		await resetGrokBuildSession();
		dir = await mkdtemp(join(tmpdir(), "grok-build-replayed-"));
		file = join(dir, "trace.jsonl");
	});
	afterEach(async () => {
		setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
		delete process.env.PI_GROK_BUILD_TURN_TRACE;
		delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
		// The last trace append can still be in flight when the turn settles,
		// so the cleanup retries rather than racing it.
		if (dir)
			await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
				() => undefined,
			);
	});

	// Only the tests that read the trace turn it on: the vanished case would
	// otherwise write a dump into the shared vanished-call directory that
	// another suite's snapshot reads.
	function enableTrace(): void {
		process.env.PI_GROK_BUILD_TURN_TRACE = "1";
		process.env.PI_GROK_BUILD_TURN_TRACE_FILE = file ?? "";
	}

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

	// Turn 1 parks and delivers call-1. The run stays open, and once the
	// follow-up turn resumes it, wait() streams the replayed frames before
	// the run settles, the way a retried run re-emits a recorded step. The
	// step completes from wait(), after send() resolved: the real SDK returns
	// its run before the first update streams, and the turn's flush must not
	// resolve inside send() or the next turn races the run assignment.
	function replayingRun(replay: (emit: (update: Update) => void) => void) {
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
					replay((update) => options.onDelta?.({ update }));
					return { status: "finished" as const, result: "" };
				},
				cancel: async () => undefined,
			};
		});
		return { send };
	}

	function replayedStep(emit: (update: Update) => void, callId = "call-1"): void {
		emit({ type: "step-started" });
		emit({ type: "tool-requests-listed", callCount: 1 });
		emit({ type: "tool-call-started", callId, toolCall: { type: "echo" } });
		emit({
			type: "tool-call-completed",
			callId,
			toolCall: { type: "echo", result: { content: [{ type: "text", text: "log" }] } },
		});
		emit({ type: "model-call-completed" });
		emit({ type: "step-completed" });
	}

	function continued(called: AssistantMessage) {
		return transcript([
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
		]);
	}

	async function traceLines(): Promise<Array<Record<string, unknown>>> {
		const text = await readFile(file ?? "", "utf8");
		return text
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	it("survives a replayed step and counts the cycle in the trace", async () => {
		enableTrace();
		const { send } = replayingRun((emit) => {
			replayedStep(emit);
			emit({ type: "step-started" });
			emit({ type: "text-delta", text: "The report is ready." });
		});
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");

		const resumed = await streamGrokBuild(model, continued(called), {
			apiKey: "test-key",
		}).result();

		expect(resumed.stopReason).toBe("stop");
		expect(resumed.content).toContainEqual({ type: "text", text: "The report is ready." });
		const cycles = await vi.waitFor(async () => {
			const written = await traceLines();
			const lines = written.filter((line) => line.event === "replayed-step");
			expect(lines.length).toBeGreaterThan(0);
			return lines.map((line) => ({ calls: line.calls, cycle: line.cycle }));
		});
		expect(cycles).toEqual([{ calls: 1, cycle: 1 }]);
	});

	it("counts each replay cycle so a storm stands out in the trace", async () => {
		enableTrace();
		const { send } = replayingRun((emit) => {
			replayedStep(emit);
			replayedStep(emit);
			emit({ type: "step-started" });
			emit({ type: "text-delta", text: "The report is ready." });
		});
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");

		const resumed = await streamGrokBuild(model, continued(called), {
			apiKey: "test-key",
		}).result();

		expect(resumed.stopReason).toBe("stop");
		const cycles = await vi.waitFor(async () => {
			const written = await traceLines();
			const lines = written.filter((line) => line.event === "replayed-step");
			expect(lines.length).toBeGreaterThanOrEqual(2);
			return lines.map((line) => ({ calls: line.calls, cycle: line.cycle }));
		});
		expect(cycles).toEqual([
			{ calls: 1, cycle: 1 },
			{ calls: 1, cycle: 2 },
		]);
	});

	it("does not count a later quiet step as another cycle", async () => {
		enableTrace();
		const { send } = replayingRun((emit) => {
			replayedStep(emit);
			emit({ type: "step-started" });
			emit({ type: "text-delta", text: "Still working." });
			emit({ type: "step-completed" });
			emit({ type: "step-started" });
			emit({ type: "text-delta", text: "The report is ready." });
		});
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");

		const resumed = await streamGrokBuild(model, continued(called), {
			apiKey: "test-key",
		}).result();

		expect(resumed.stopReason).toBe("stop");
		const cycles = await vi.waitFor(async () => {
			const written = await traceLines();
			const lines = written.filter((line) => line.event === "replayed-step");
			expect(lines.length).toBeGreaterThan(0);
			return lines.map((line) => ({ calls: line.calls, cycle: line.cycle }));
		});
		expect(cycles).toEqual([{ calls: 1, cycle: 1 }]);
	});

	it("counts a replay that streams while a steer is in flight", async () => {
		enableTrace();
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
					return { status: "finished" as const, result: "" };
				},
				cancel: async () => undefined,
				steer: async () => {
					replayedStep((update) => options.onDelta?.({ update }));
					options.onDelta?.({ update: { type: "step-started" } });
					options.onDelta?.({ update: { type: "text-delta", text: "Resumed." } });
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
				{ role: "user", content: "also collect the effects", timestamp: 4 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(resumed.stopReason).toBe("stop");
		const cycles = await vi.waitFor(async () => {
			const written = await traceLines();
			const lines = written.filter((line) => line.event === "replayed-step");
			expect(lines.length).toBeGreaterThan(0);
			return lines.map((line) => ({ calls: line.calls, cycle: line.cycle }));
		});
		expect(cycles).toEqual([{ calls: 1, cycle: 1 }]);
	});

	it("still fails a genuinely vanished call after a replayed step", async () => {
		const { send } = replayingRun((emit) => {
			replayedStep(emit);
			emit({ type: "step-started" });
			emit({ type: "tool-call-started", callId: "call-2", toolCall: { type: "echo" } });
			emit({
				type: "tool-call-completed",
				callId: "call-2",
				toolCall: { type: "echo", result: { content: [{ type: "text", text: "log" }] } },
			});
			emit({ type: "step-completed" });
		});
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");

		const resumed = await streamGrokBuild(model, continued(called), {
			apiKey: "test-key",
		}).result();

		expect(resumed.stopReason).toBe("error");
		expect(resumed.errorMessage).toContain("Pi never received");
	});
});
