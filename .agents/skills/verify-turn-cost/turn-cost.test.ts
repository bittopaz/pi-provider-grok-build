import { beforeEach, describe, expect, it, vi } from "vitest";
import { model, transcript } from "../../../test/stream-harness.js";

const sdk = vi.hoisted(() => ({
	create: vi.fn(),
}));

vi.mock("@cursor/sdk", () => ({
	Agent: { create: sdk.create },
	Cursor: { models: { list: vi.fn() } },
	emptyFs: () => ({ kind: "empty-fs" }),
	JsonlLocalAgentStore: class {
		rootDir: string;
		constructor(rootDir: string) {
			this.rootDir = rootDir;
		}
	},
}));

import {
	resetGrokBuildSession,
	setGrokBuildToolSource,
	setGrokBuildUsageRecorder,
	streamGrokBuild,
} from "../../../src/provider.js";
import type { GrokBuildUsageRecord } from "../../../src/session.js";

const grok = {
	...model,
	id: "grok-4.7",
	contextWindow: 500_000,
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
};

type CallUsage = {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
};

function callUsage(input: number, output: number, extra?: { cacheRead?: number; cacheWrite?: number }): CallUsage {
	return {
		inputTokens: input,
		outputTokens: output,
		cacheReadTokens: extra?.cacheRead ?? 0,
		cacheWriteTokens: extra?.cacheWrite ?? 0,
	};
}

type Delta = (args: {
	update: { type: "text-delta"; text: string } | { type: "model-call-completed"; modelCallId: string; usage: CallUsage };
}) => void;

function finishedRun(onDelta: Delta, usage: CallUsage) {
	onDelta({ update: { type: "model-call-completed", modelCallId: "call", usage } });
	onDelta({ update: { type: "text-delta", text: "done" } });
	return {
		wait: async () => ({ status: "finished" as const, result: "done" }),
		cancel: async () => undefined,
	};
}

function installBills(bills: readonly ("unavailable" | number)[], onSend: (sent: number, onDelta: Delta, execute?: (args: { path: string }, context: { toolCallId: string }) => Promise<unknown>) => {
	wait: () => Promise<{ status: "finished"; result: string }>;
	cancel: () => Promise<void>;
}) {
	let sent = 0;
	let billed = 0;
	sdk.create.mockResolvedValue({
		send: vi.fn(async (_text: string, options: {
			onDelta: Delta;
			local?: { customTools?: { read?: { execute: (args: { path: string }, context: { toolCallId: string }) => Promise<unknown> } } };
		}) => {
			sent += 1;
			return onSend(sent, options.onDelta, options.local?.customTools?.read?.execute);
		}),
		getUsage: async () => {
			const bill = bills[billed] ?? "unavailable";
			billed += 1;
			if (bill === "unavailable") throw new Error("billing unavailable");
			return {
				usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
				cost: { rawCostCents: bill, chargedCents: 0 },
				runs: [],
			};
		},
		[Symbol.asyncDispose]: async () => undefined,
	});
}

async function pingThenNotes() {
	const step = await streamGrokBuild(grok, transcript([
		{ role: "user", content: "ping", timestamp: 1 },
	]), { apiKey: "test-key" }).result();
	const reply = await streamGrokBuild(grok, transcript([
		{ role: "user", content: "ping", timestamp: 1 },
		{
			role: "assistant",
			content: step.content,
			api: "grok-build-sdk",
			provider: "grok-build",
			model: grok.id,
			usage: step.usage,
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "notes body" }],
			isError: false,
			timestamp: 3,
		},
	]), { apiKey: "test-key" }).result();
	return { step, reply };
}

describe("streamGrokBuild turn cost", () => {
	let billRecords: GrokBuildUsageRecord[] = [];

	beforeEach(async () => {
		sdk.create.mockReset();
		setGrokBuildToolSource(() => []);
		billRecords = [];
		setGrokBuildUsageRecorder((record) => {
			billRecords.push(record);
		});
		await resetGrokBuildSession();
	});

	// A finished run closes the sink before it reads its bill, so a test that
	// asserts the bill lets the deferred reconciliation run first.
	async function flushBills() {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}

	function recordedTotal() {
		return billRecords.reduce((sum, record) => sum + record.usage.cost.total, 0);
	}

	it("prices cache tokens that are not inside the input count", async () => {
		installBills(["unavailable"], (_sent, onDelta) => finishedRun(onDelta, callUsage(0, 2, { cacheRead: 5, cacheWrite: 5 })));
		const message = await streamGrokBuild(grok, transcript([
			{ role: "user", content: "ping", timestamp: 1 },
		]), { apiKey: "test-key" }).result();
		const cost = (15 * 2 + 0.3 * 5 + 3.75 * 5) / 1_000_000;
		expect(message.usage.cost.total, "cache above input").toBeCloseTo(cost, 8);
		expect(message.usage.input).toBe(0);
		expect(message.usage.cacheRead).toBe(5);
		expect(message.usage.cacheWrite).toBe(5);
	});

	it("prices the first tool step and keeps the next call on the reply", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		installBills(["unavailable"], (sent, onDelta, execute) => {
			if (sent > 1) return finishedRun(onDelta, callUsage(0, 0));
			onDelta({ update: { type: "model-call-completed", modelCallId: "call-1", usage: callUsage(10, 0) } });
			if (!execute) throw new Error("expected a read custom tool");
			const toolResult = execute({ path: "README.org" }, { toolCallId: "call-1" });
			return {
				wait: () => toolResult.then(() => {
					onDelta({ update: { type: "model-call-completed", modelCallId: "call-2", usage: callUsage(4, 2) } });
					return { status: "finished" as const, result: "done" };
				}),
				cancel: async () => undefined,
			};
		});
		const { step, reply } = await pingThenNotes();
		expect(step.usage.cost.total, "step 0 cost").toBeCloseTo(0.00003, 8);
		expect(step.usage.input).toBe(10);
		expect(step.usage.totalTokens).toBe(10);
		expect(reply.usage.input).toBe(4);
		expect(reply.usage.output).toBe(2);
		expect(reply.usage.totalTokens).toBe(6);
	});

	it("a later bill replaces a catalog estimate from a turn that could not read one", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		installBills(["unavailable", 150], (sent, onDelta, execute) => {
			if (sent > 1) return finishedRun(onDelta, callUsage(1000, 10));
			onDelta({ update: { type: "model-call-completed", modelCallId: "call-1", usage: callUsage(1_000_000, 0) } });
			if (!execute) throw new Error("expected a read custom tool");
			const toolResult = execute({ path: "README.org" }, { toolCallId: "call-1" });
			return {
				wait: () => toolResult.then(() => {
					onDelta({ update: { type: "model-call-completed", modelCallId: "call-2", usage: callUsage(10, 1) } });
					return { status: "finished" as const, result: "done" };
				}),
				cancel: async () => undefined,
			};
		});
		const { step, reply } = await pingThenNotes();
		const again = await streamGrokBuild(grok, transcript([
			{ role: "user", content: "ping", timestamp: 1 },
			{
				role: "assistant",
				content: step.content,
				api: "grok-build-sdk",
				provider: "grok-build",
				model: grok.id,
				usage: step.usage,
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "notes body" }],
			isError: false,
			timestamp: 3,
			},
			{
				role: "assistant",
				content: reply.content,
				api: "grok-build-sdk",
				provider: "grok-build",
				model: grok.id,
				usage: reply.usage,
				stopReason: "stop",
				timestamp: 4,
			},
			{ role: "user", content: "1", timestamp: 5 },
		]), { apiKey: "test-key" }).result();
		await flushBills();
		const session =
			step.usage.cost.total + reply.usage.cost.total + again.usage.cost.total + recordedTotal();
		expect(session, "session footer").toBeCloseTo(1.5, 8);
	});

	it("keeps a lower bill from lowering the raw cents already applied", async () => {
		const bills = [150, 100, 180];
		installBills(bills, (_sent, onDelta) => finishedRun(onDelta, callUsage(10, 0)));
		const totals: number[] = [];
		const turns: Array<{ role: "user"; content: string; timestamp: number } | {
			role: "assistant";
			content: Awaited<ReturnType<ReturnType<typeof streamGrokBuild>["result"]>>["content"];
			api: "grok-build-sdk";
			provider: "grok-build";
			model: string;
			usage: Awaited<ReturnType<ReturnType<typeof streamGrokBuild>["result"]>>["usage"];
			stopReason: "stop";
			timestamp: number;
		}> = [{ role: "user", content: "ping", timestamp: 1 }];
		for (const text of ["", "1", "2"]) {
			if (text) turns.push({ role: "user", content: text, timestamp: turns.length + 1 });
			const message = await streamGrokBuild(grok, transcript(turns), { apiKey: "test-key" }).result();
			totals.push(message.usage.cost.total);
			turns.push({
				role: "assistant",
				content: message.content,
				api: "grok-build-sdk",
				provider: "grok-build",
				model: grok.id,
				usage: message.usage,
				stopReason: "stop",
				timestamp: turns.length + 1,
			});
		}
		await flushBills();
		expect(
			totals.reduce((sum, value) => sum + value, 0) + recordedTotal(),
			"session footer",
		).toBeCloseTo(1.8, 8);
	});

	it("replaces the catalog estimate when the provider cost is zero", async () => {
		installBills([0, 0], (_sent, onDelta) => finishedRun(onDelta, callUsage(1_000_000, 0)));
		const totals: number[] = [];
		const turns: Array<{ role: "user"; content: string; timestamp: number } | {
			role: "assistant";
			content: Awaited<ReturnType<ReturnType<typeof streamGrokBuild>["result"]>>["content"];
			api: "grok-build-sdk";
			provider: "grok-build";
			model: string;
			usage: Awaited<ReturnType<ReturnType<typeof streamGrokBuild>["result"]>>["usage"];
			stopReason: "stop";
			timestamp: number;
		}> = [{ role: "user", content: "ping", timestamp: 1 }];
		for (const text of ["", "again"]) {
			if (text) turns.push({ role: "user", content: text, timestamp: turns.length + 1 });
			const message = await streamGrokBuild(grok, transcript(turns), { apiKey: "test-key" }).result();
			totals.push(message.usage.cost.total);
			turns.push({
				role: "assistant",
				content: message.content,
				api: "grok-build-sdk",
				provider: "grok-build",
				model: grok.id,
				usage: message.usage,
				stopReason: "stop",
				timestamp: turns.length + 1,
			});
		}
		await flushBills();
		expect(
			totals.reduce((sum, value) => sum + value, 0) + recordedTotal(),
			"session footer",
		).toBeCloseTo(0, 8);
	});

	it("cancels the catalog an agent replacement strands when the next raw cost is zero", async () => {
		const grokB = { ...grok, id: "grok-4.6" };
		installBills(["unavailable", 0], (sent, onDelta) => finishedRun(onDelta, sent === 1 ? callUsage(1_000_000, 0) : callUsage(10, 0)));
		const first = await streamGrokBuild(grok, transcript([
			{ role: "user", content: "ping", timestamp: 1 },
		]), { apiKey: "test-key" }).result();
		expect(first.usage.cost.total, "first agent's catalog estimate").toBeCloseTo(3, 8);
		const second = await streamGrokBuild(grokB, transcript([
			{ role: "user", content: "ping", timestamp: 1 },
			{
				role: "assistant",
				content: first.content,
				api: "grok-build-sdk",
				provider: "grok-build",
				model: grok.id,
				usage: first.usage,
				stopReason: "stop",
				timestamp: 2,
			},
			{ role: "user", content: "two", timestamp: 3 },
		]), { apiKey: "test-key" }).result();
		await flushBills();
		expect(billRecords.at(0)?.usage.cost.totalFromProvider).toBe(true);
		expect(
			first.usage.cost.total + second.usage.cost.total + recordedTotal(),
			"session footer",
		).toBeCloseTo(0, 8);
	});
});
