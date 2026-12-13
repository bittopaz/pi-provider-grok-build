import { beforeEach, describe, expect, it, vi } from "vitest";
import { model, transcript } from "./grok-build-stream-harness.js";

const sdk = vi.hoisted(() => ({ create: vi.fn(), storeDirs: [] as string[] }));

vi.mock("@cursor/sdk", () => ({
	Agent: { create: sdk.create },
	Cursor: { models: { list: vi.fn() } },
	emptyFs: () => ({ kind: "empty-fs" }),
	JsonlLocalAgentStore: class {
		constructor(rootDir: string) {
			sdk.storeDirs.push(rootDir);
		}
	},
}));

import { resetGrokBuildSession, setGrokBuildToolSource, streamGrokBuild } from "../src/grok-build-provider.js";
import { setGrokBuildIsolateHost } from "../src/grok-build-isolate.js";
import { createInProcessIsolateHost } from "../src/grok-build-isolate-inprocess.js";

setGrokBuildIsolateHost(createInProcessIsolateHost());

// Regression tests for the empty-argument rejection and the step's announced tool count.
// Probes A, C through L come from an adversarial review of the rejected-call accounting.
// Probe A originally awaited a parked promise no single-call mock can resolve; the delivery
// assertions stand on their own. Probe B (a rejection before step-started counting toward the
// set) was dropped: its event prefix is identical to G's, which demands the opposite rule, and
// every measured Grok Build trace opens the step before any execute, while stepless segments are
// real, so G's rule is the one the code keeps.

type Execute = (args: Record<string, unknown>, context: { toolCallId: string }) => Promise<unknown>;
type Options = {
	onDelta?: (event: { update: { type: string; callCount?: number } }) => void;
	local?: { customTools?: { grep?: { execute: Execute } } };
};

const GREP = {
	name: "grep",
	description: "Search file contents",
	inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
};

const NEVER = { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };

function useGrep() {
	setGrokBuildToolSource(() => [GREP]);
}

function mockAgent(send: ReturnType<typeof vi.fn>) {
	sdk.create.mockResolvedValue({
		send,
		getUsage: async () => ({
			usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
			runs: [],
		}),
		[Symbol.asyncDispose]: async () => undefined,
	});
}

function turn() {
	return streamGrokBuild(model, transcript([{ role: "user", content: "search", timestamp: 1 }]), {
		apiKey: "test-key",
	}).result();
}

function grepExecute(options: Options): Execute {
	const execute = options.local?.customTools?.grep?.execute;
	if (!execute) throw new Error("no grep");
	return execute;
}

describe("empty-args rejection and the announced tool count", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildToolSource(() => []);
		await resetGrokBuildSession();
	});

	it("delivers a valid sibling when the announced set of 1 holds a rejected call", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			execute({}, { toolCallId: "call-bad" });
			execute({ pattern: "x" }, { toolCallId: "call-good" });
			return NEVER;
		});
		mockAgent(send);

		const startedAt = Date.now();
		const message = await turn();
		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({ type: "toolCall", id: "call-good", name: "grep", arguments: { pattern: "x" } });
	});

	it("delivers fast when a good call parks first and a sibling is then rejected", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			execute({ pattern: "x" }, { toolCallId: "call-good" });
			execute({}, { toolCallId: "call-bad" });
			return NEVER;
		});
		mockAgent(send);

		const startedAt = Date.now();
		const message = await turn();
		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(message.stopReason).toBe("toolUse");
	});

	it("finishes the turn when every announced call is rejected and nothing parks", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			execute({}, { toolCallId: "call-bad" });
			return { wait: async () => ({ status: "finished" as const, result: "done" }), cancel: async () => undefined };
		});
		mockAgent(send);

		const startedAt = Date.now();
		const message = await turn();
		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(message.stopReason).toBe("stop");
	});

	it("delivers a later step in full when an earlier stepless segment held a rejection", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			execute({}, { toolCallId: "call-bad" });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			execute({ pattern: "a" }, { toolCallId: "call-a" });
			execute({ pattern: "b" }, { toolCallId: "call-b" });
			return NEVER;
		});
		mockAgent(send);

		const message = await turn();
		const ids = (message.content as { id?: string }[]).map((block) => block.id).filter(Boolean);
		expect(ids).toEqual(["call-a", "call-b"]);
	});

	it("counts a rejected call once when the same id executes twice", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			execute({}, { toolCallId: "call-bad" });
			execute({}, { toolCallId: "call-bad" });
			execute({ pattern: "a" }, { toolCallId: "call-a" });
			execute({ pattern: "b" }, { toolCallId: "call-b" });
			return NEVER;
		});
		mockAgent(send);

		const message = await turn();
		const ids = (message.content as { id?: string }[]).map((block) => block.id).filter(Boolean);
		expect(ids).toEqual(["call-a", "call-b"]);
	});

	it("does not strand a later valid call when a stepless rejection precedes a new step", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			execute({}, { toolCallId: "call-bad" });
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 3 } });
			execute({ pattern: "a" }, { toolCallId: "call-a" });
			execute({ pattern: "b" }, { toolCallId: "call-b" });
			await new Promise((resolve) => setTimeout(resolve, 5));
			execute({ pattern: "c" }, { toolCallId: "call-c" });
			return NEVER;
		});
		mockAgent(send);

		const message = await turn();
		const ids = (message.content as { id?: string }[]).map((block) => block.id).filter(Boolean);
		expect(ids).toEqual(["call-a", "call-b", "call-c"]);
	});

	it("flushes without the stall when a rejection completes the announced set", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			execute({}, { toolCallId: "call-bad" });
			execute({ pattern: "a" }, { toolCallId: "call-a" });
			return NEVER;
		});
		mockAgent(send);

		const startedAt = Date.now();
		const message = await turn();
		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(message.stopReason).toBe("toolUse");
	});

	it("delivers fast with two valid calls and one rejected call in an announced set of 2", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			execute({ pattern: "a" }, { toolCallId: "call-a" });
			execute({}, { toolCallId: "call-bad" });
			execute({ pattern: "b" }, { toolCallId: "call-b" });
			return NEVER;
		});
		mockAgent(send);

		const startedAt = Date.now();
		const message = await turn();
		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(message.stopReason).toBe("toolUse");
	});

	it("delivers fast when one valid call and one rejected call share an announced set of 1", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			execute({ pattern: "a" }, { toolCallId: "call-a" });
			execute({}, { toolCallId: "call-bad" });
			return NEVER;
		});
		mockAgent(send);

		const startedAt = Date.now();
		const message = await turn();
		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(message.stopReason).toBe("toolUse");
	});

	it("does not stall the valid sibling when a rejected call is redelivered", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			execute({ pattern: "a" }, { toolCallId: "call-a" });
			execute({}, { toolCallId: "call-bad" });
			execute({}, { toolCallId: "call-bad" });
			return NEVER;
		});
		mockAgent(send);

		const startedAt = Date.now();
		const message = await turn();
		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(message.stopReason).toBe("toolUse");
	});

	it("does not shorten the next step's announced set after a rejection outside any set", async () => {
		useGrep();
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 0 } });
			options.onDelta?.({ update: { type: "step-completed" } });
			execute({}, { toolCallId: "call-stray" });
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			execute({ pattern: "a" }, { toolCallId: "call-a" });
			execute({ pattern: "b" }, { toolCallId: "call-b" });
			return NEVER;
		});
		mockAgent(send);

		const message = await turn();
		const ids = (message.content as { id?: string; name?: string }[])
			.filter((block) => block.name === "grep")
			.map((block) => block.id);
		expect(ids).toEqual(["call-a", "call-b"]);
	});

	it("counts a rejected id once when the same id later parks with arguments", async () => {
		useGrep();
		let late: unknown;
		const send = vi.fn(async (_text: string, options: Options) => {
			const execute = grepExecute(options);
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 3 } });
			execute({}, { toolCallId: "call-bad" });
			execute({ pattern: "a" }, { toolCallId: "call-a" });
			execute({ pattern: "fixed" }, { toolCallId: "call-bad" });
			setTimeout(() => {
				void execute({ pattern: "c" }, { toolCallId: "call-c" }).then((result) => { late = result; });
			}, 300);
			return NEVER;
		});
		mockAgent(send);

		const message = await turn();
		await new Promise((resolve) => setTimeout(resolve, 600));
		const ids = (message.content as { id?: string }[]).map((block) => block.id).filter(Boolean);
		expect(ids).toEqual(["call-a", "call-bad", "call-c"]);
		expect(late).toBeUndefined();
	});
});
