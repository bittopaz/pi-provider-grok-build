import { beforeEach, describe, expect, it, vi } from "vitest";
import { model, transcript } from "../../../test/grok-build-stream-harness.js";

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

import { resetGrokBuildSession, setGrokBuildToolSource, streamGrokBuild } from "../../../src/grok-build-provider.js";

const grok = {
	...model,
	id: "grok-4.7",
	contextWindow: 500_000,
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
};

type Call = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
};

type CallUsage = {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
};

function fittingCalls(): Call[] {
	const calls: Call[] = [];
	for (const input of [0, 5]) {
		for (const output of [0, 2]) {
			for (const cacheRead of [0, 5]) {
				for (const cacheWrite of [0, 5]) {
					if (cacheRead + cacheWrite > input) continue;
					calls.push({ input, output, cacheRead, cacheWrite });
				}
			}
		}
	}
	return calls;
}

function dollars(call: Call): number {
	const pricedInput = call.input - call.cacheRead - call.cacheWrite;
	return (3 * pricedInput + 15 * call.output + 0.3 * call.cacheRead + 3.75 * call.cacheWrite) / 1_000_000;
}

function usage(call: Call): CallUsage {
	return {
		inputTokens: call.input,
		outputTokens: call.output,
		cacheReadTokens: call.cacheRead,
		cacheWriteTokens: call.cacheWrite,
	};
}

function label(call: Call): string {
	return `in ${String(call.input)} out ${String(call.output)} cache ${String(call.cacheRead)}/${String(call.cacheWrite)}`;
}

type Delta = (args: {
	update: { type: "text-delta"; text: string } | { type: "model-call-completed"; modelCallId: string; usage: CallUsage };
}) => void;

function installReply(call: Call): void {
	setGrokBuildToolSource(() => []);
	sdk.create.mockResolvedValue({
		send: vi.fn(async (_text: string, options: { onDelta: Delta }) => {
			options.onDelta({ update: { type: "model-call-completed", modelCallId: "call", usage: usage(call) } });
			options.onDelta({ update: { type: "text-delta", text: "done" } });
			return {
				wait: async () => ({ status: "finished" as const, result: "done" }),
				cancel: async () => undefined,
			};
		}),
		getUsage: async () => {
			throw new Error("billing unavailable");
		},
		[Symbol.asyncDispose]: async () => undefined,
	});
}

function installSplit(first: Call, second: Call): void {
	setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
	sdk.create.mockResolvedValue({
		send: vi.fn(async (_text: string, options: {
			onDelta: Delta;
			local?: { customTools?: { read?: { execute: (args: { path: string }, context: { toolCallId: string }) => Promise<unknown> } } };
		}) => {
			options.onDelta({ update: { type: "model-call-completed", modelCallId: "call-1", usage: usage(first) } });
			const execute = options.local?.customTools?.read?.execute;
			if (!execute) throw new Error("expected a read custom tool");
			const toolResult = execute({ path: "README.org" }, { toolCallId: "call-1" });
			return {
				wait: () => toolResult.then(() => {
					options.onDelta({ update: { type: "model-call-completed", modelCallId: "call-2", usage: usage(second) } });
					return { status: "finished" as const, result: "done" };
				}),
				cancel: async () => undefined,
			};
		}),
		getUsage: async () => {
			throw new Error("billing unavailable");
		},
		[Symbol.asyncDispose]: async () => undefined,
	});
}

async function oneReply(call: Call) {
	installReply(call);
	return streamGrokBuild(grok, transcript([
		{ role: "user", content: "ping", timestamp: 1 },
	]), { apiKey: "test-key" }).result();
}

function expectPriced(message: { usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } } }, call: Call, name: string): void {
	expect(message.usage.input, name).toBe(call.input - call.cacheRead - call.cacheWrite);
	expect(message.usage.output, name).toBe(call.output);
	expect(message.usage.cacheRead, name).toBe(call.cacheRead);
	expect(message.usage.cacheWrite, name).toBe(call.cacheWrite);
	expect(message.usage.totalTokens, name).toBe(call.input + call.output);
	expect(message.usage.cost.total, name).toBeCloseTo(dollars(call), 8);
}

describe("footer cost bound", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		setGrokBuildToolSource(() => []);
		await resetGrokBuildSession();
	});

	const calls = fittingCalls();

	it("prices one reply for every fitting call", async () => {
		for (const call of calls) {
			await resetGrokBuildSession();
			const message = await oneReply(call);
			expectPriced(message, call, `one reply ${label(call)}`);
		}
	});

	it("splits a tool round across the two messages", async () => {
		for (let index = 0; index < calls.length; index += 1) {
			const first = calls[index];
			const second = calls[(index + 1) % calls.length];
			if (!first || !second) continue;
			await resetGrokBuildSession();
			installSplit(first, second);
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
			const name = `tool split ${label(first)} then ${label(second)}`;
			expectPriced(step, first, name);
			expectPriced(reply, second, name);
			expect(step.usage.cost.total + reply.usage.cost.total, name).toBeCloseTo(dollars(first) + dollars(second), 8);
		}
	}, 20_000);

	it("prices a second turn on its own call", async () => {
		const first = calls[0];
		if (!first) throw new Error("bound produced no calls");
		for (const second of calls) {
			await resetGrokBuildSession();
			let sent = 0;
			setGrokBuildToolSource(() => []);
			sdk.create.mockResolvedValue({
				send: vi.fn(async (_text: string, options: { onDelta: Delta }) => {
					sent += 1;
					const call = sent === 1 ? first : second;
					options.onDelta({ update: { type: "model-call-completed", modelCallId: `call-${String(sent)}`, usage: usage(call) } });
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished" as const, result: "done" }),
						cancel: async () => undefined,
					};
				}),
				getUsage: async () => {
					throw new Error("billing unavailable");
				},
				[Symbol.asyncDispose]: async () => undefined,
			});
			const opening = await streamGrokBuild(grok, transcript([
				{ role: "user", content: "ping", timestamp: 1 },
			]), { apiKey: "test-key" }).result();
			const again = await streamGrokBuild(grok, transcript([
				{ role: "user", content: "ping", timestamp: 1 },
				{
					role: "assistant",
					content: opening.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: grok.id,
					usage: opening.usage,
					stopReason: "stop",
					timestamp: 2,
				},
				{ role: "user", content: "1", timestamp: 3 },
			]), { apiKey: "test-key" }).result();
			const name = `second turn ${label(second)}`;
			expectPriced(opening, first, name);
			expectPriced(again, second, name);
			expect(opening.usage.cost.total + again.usage.cost.total, name).toBeCloseTo(dollars(first) + dollars(second), 8);
		}
	});
});
