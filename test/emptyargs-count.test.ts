import { beforeEach, describe, expect, it, vi } from "vitest";
import { assistant, model, transcript } from "./stream-harness.js";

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

import { resetGrokBuildSession, setGrokBuildToolSource, streamGrokBuild } from "../src/provider.js";
import { setGrokBuildIsolateHost } from "../src/isolate/index.js";
import { createInProcessIsolateHost } from "../src/isolate/inprocess.js";

setGrokBuildIsolateHost(createInProcessIsolateHost());

type ExecArgs = Record<string, unknown>;
type ExecContext = { toolCallId?: string };
type Exec = (args: ExecArgs, context: ExecContext) => Promise<unknown>;
type SendOptions = {
	onDelta?: (event: { update: { type: string; callCount?: number } }) => void;
	local?: { customTools?: { grep?: { execute: Exec } } };
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function grepSpec() {
	return [
		{
			name: "grep",
			description: "Search file contents",
			inputSchema: {
				type: "object",
				properties: { pattern: { type: "string" } },
				required: ["pattern"],
			},
		},
	];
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

async function deliverTurn() {
	return streamGrokBuild(
		model,
		transcript([{ role: "user", content: "search the notes", timestamp: 1 }]),
		{ apiKey: "test-key" },
	).result();
}

describe("empty-argument rejection count accounting", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildToolSource(() => []);
		await resetGrokBuildSession();
	});

	it("delivers a valid sibling on the quiet gap when its rejected sibling is redelivered with empty arguments", async () => {
		setGrokBuildToolSource(grepSpec);
		let first: Promise<unknown> | undefined;
		let second: Promise<unknown> | undefined;
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			execute({ pattern: "x" }, { toolCallId: "call-good" });
			// Grok Build redelivers the same tool call id (see 0.0.5: repeated delivery
			// of a tool call). The redelivery still carries empty arguments.
			first = execute({}, { toolCallId: "call-bad" });
			second = execute({}, { toolCallId: "call-bad" });
			return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
		});
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await deliverTurn();
		const elapsed = Date.now() - startedAt;

		await expect(second).resolves.toMatchObject({ isError: true });
		await expect(JSON.stringify(await second)).toContain("arrived with no arguments");
		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-good",
			name: "grep",
			arguments: { pattern: "x" },
		});
		expect(message.content).not.toContainEqual(expect.objectContaining({ id: "call-bad" }));
		expect(elapsed).toBeLessThan(2_000);
	});

	it("delivers a valid sibling on the quiet gap in a step with no step events", async () => {
		setGrokBuildToolSource(grepSpec);
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			execute({}, { toolCallId: "call-bad" });
			execute({ pattern: "x" }, { toolCallId: "call-good" });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
		});
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await deliverTurn();
		const elapsed = Date.now() - startedAt;

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-good",
			name: "grep",
			arguments: { pattern: "x" },
		});
		expect(elapsed).toBeLessThan(2_000);
	});

	it("does not count a rejection answered before a step's start toward that step's announced set", async () => {
		setGrokBuildToolSource(grepSpec);
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			// A quiet step with no events answers the malformed call; the model
			// corrects itself in a later step that announces two valid calls.
			execute({}, { toolCallId: "stale-bad" });
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			void execute({ pattern: "a" }, { toolCallId: "good-1" });
			void (async () => {
				await delay(250);
				void execute({ pattern: "b" }, { toolCallId: "good-2" });
			})();
			return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
		});
		finishedAgent(send);

		const message = await deliverTurn();
		await delay(400);

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "good-1",
			name: "grep",
			arguments: { pattern: "a" },
		});
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "good-2",
			name: "grep",
			arguments: { pattern: "b" },
		});
	});

	it("returns the stored rejection for an id redelivered after its step completed, without counting a slot", async () => {
		setGrokBuildToolSource(grepSpec);
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			// Step A: its only call is rejected, then the step completes.
			execute({}, { toolCallId: "bad-a" });
			options.onDelta?.({ update: { type: "step-completed" } });
			// Step B: two valid calls, with a redelivery of step A's rejected id between them.
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			void execute({ pattern: "a" }, { toolCallId: "good-1" });
			void (async () => {
				await delay(150);
				void execute({}, { toolCallId: "bad-a" });
				await delay(100);
				void execute({ pattern: "b" }, { toolCallId: "good-2" });
			})();
			return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
		});
		finishedAgent(send);

		const message = await deliverTurn();
		await delay(500);

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "good-1",
			name: "grep",
			arguments: { pattern: "a" },
		});
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "good-2",
			name: "grep",
			arguments: { pattern: "b" },
		});
	});

	it("delivers every valid sibling when a rejected call is redelivered before the list arrives", async () => {
		setGrokBuildToolSource(grepSpec);
		let good3: Promise<unknown> | undefined;
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			options.onDelta?.({ update: { type: "step-started" } });
			// The model nests parameters beside the tool name; Grok Build delivers {} and redelivers the call.
			execute({}, { toolCallId: "bad-1" });
			execute({}, { toolCallId: "bad-1" });
			execute({ pattern: "a" }, { toolCallId: "good-2" });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 3 } });
			void (async () => {
				await delay(250);
				good3 = execute({ pattern: "b" }, { toolCallId: "good-3" });
			})();
			return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
		});
		finishedAgent(send);

		const message = await deliverTurn();

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "good-2",
			name: "grep",
			arguments: { pattern: "a" },
		});
		await delay(400);
		const result3 = await Promise.race([good3, delay(600).then(() => "pending-parked")]);
		// The third announced call still parks and is delivered with its step.
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "good-3",
			name: "grep",
			arguments: { pattern: "b" },
		});
		expect(JSON.stringify(result3)).not.toContain("arrived after its step");
	});

	it("keeps a rejection from cutting the next turn's announced set", async () => {
		setGrokBuildToolSource(grepSpec);
		let good2: Promise<unknown> | undefined;
		const send = vi
			.fn()
			// Turn 1: a quiet step (no step events) announces 2 calls. The empty one is
			// rejected; the other never executes (the documented missing call).
			.mockImplementationOnce(async (_text: string, options: SendOptions) => {
				const execute = options.local?.customTools?.grep?.execute;
				if (!execute) throw new Error("expected a grep custom tool");
				void execute({}, { toolCallId: "bad-1" });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				return {
					wait: async () => ({ status: "finished" as const, result: "turn one done" }),
					cancel: async () => undefined,
				};
			})
			// Turn 2: a normal step with two good calls, delivered one quiet gap apart.
			.mockImplementationOnce(async (_text: string, options: SendOptions) => {
				const execute = options.local?.customTools?.grep?.execute;
				if (!execute) throw new Error("expected a grep custom tool");
				options.onDelta?.({ update: { type: "step-started" } });
				void execute({ pattern: "a" }, { toolCallId: "good-1" });
				void (async () => {
					await delay(250);
					good2 = execute({ pattern: "b" }, { toolCallId: "good-2" });
					await delay(50);
					options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				})();
				return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
			});
		finishedAgent(send);

		const first = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "first", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(first.stopReason).toBe("stop");

		const second = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "first", timestamp: 1 },
				assistant("turn one done"),
				{ role: "user", content: "second", timestamp: 2 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(second.stopReason).toBe("toolUse");
		expect(second.content).toContainEqual({
			type: "toolCall",
			id: "good-1",
			name: "grep",
			arguments: { pattern: "a" },
		});
		await delay(400);
		const result2 = await Promise.race([good2, delay(600).then(() => "pending-parked")]);
		expect(second.content).toContainEqual({
			type: "toolCall",
			id: "good-2",
			name: "grep",
			arguments: { pattern: "b" },
		});
		expect(JSON.stringify(result2)).not.toContain("arrived after its step");
	});

	it("does not drop a valid call in a later quiet step when an earlier rejection was never announced", async () => {
		setGrokBuildToolSource(grepSpec);
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			if (send.mock.calls.length === 1) {
				// Turn 1: an unannounced malformed call, then the run finishes with text.
				execute({}, { toolCallId: "call-stale" });
				return {
					wait: async () => ({ status: "finished" as const, result: "ok" }),
					cancel: async () => undefined,
				};
			}
			// Turn 2: a quiet step (no step events) that lists two valid calls.
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			execute({ pattern: "x" }, { toolCallId: "call-good-1" });
			execute({ pattern: "y" }, { toolCallId: "call-good-2" });
			return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
		});
		finishedAgent(send);

		const first = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "turn one", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(first.stopReason).toBe("stop");

		const second = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "turn one", timestamp: 1 },
				assistant("ok"),
				{ role: "user", content: "turn two", timestamp: 2 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(second.stopReason).toBe("toolUse");
		expect(second.content).toContainEqual({
			type: "toolCall",
			id: "call-good-1",
			name: "grep",
			arguments: { pattern: "x" },
		});
		expect(second.content).toContainEqual({
			type: "toolCall",
			id: "call-good-2",
			name: "grep",
			arguments: { pattern: "y" },
		});
	});

	it("names every required field of a multi-required schema in the rejection result", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "grep",
				description: "Search file contents",
				inputSchema: {
					type: "object",
					properties: { pattern: { type: "string" }, path: { type: "string" } },
					required: ["pattern", "path"],
				},
			},
		]);
		let rejected: Promise<unknown> | undefined;
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			rejected = execute({}, { toolCallId: "call-empty" });
			return {
				wait: () =>
					rejected?.then(
						(result) => ({ status: "finished" as const, result: `saw ${JSON.stringify(result)}` }),
						() => ({ status: "cancelled" as const }),
					),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const message = await deliverTurn();
		expect(message.stopReason).toBe("stop");
		const body = JSON.stringify(await rejected);
		expect(body).toContain("pattern");
		expect(body).toContain("path");
		expect(body).toContain("inside the arguments object");
	});

	it("answers a non-object argument delivery as an empty call instead of throwing", async () => {
		setGrokBuildToolSource(grepSpec);
		let rejected: Promise<unknown> | undefined;
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			// A degenerate delivery that is not an object carries no fields, the same as an empty map.
			rejected = execute(null as unknown as ExecArgs, { toolCallId: "call-null" });
			return {
				wait: () =>
					rejected?.then(
						(result) => ({ status: "finished" as const, result: `saw ${JSON.stringify(result)}` }),
						() => ({ status: "cancelled" as const }),
					),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const message = await deliverTurn();
		expect(message.stopReason).toBe("stop");
		const result = JSON.stringify(await rejected);
		expect(result).toContain("arrived with no arguments");
		expect(result).toContain("pattern");
	});

	it("delivers a sibling on the quiet gap when the rejected call has no tool call id", async () => {
		setGrokBuildToolSource(grepSpec);
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			execute({ pattern: "x" }, { toolCallId: "call-good" });
			// The SDK passes toolCallId || undefined, so a delivery without an id
			// reaches the provider and still occupies one slot of its step.
			execute({}, {});
			return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
		});
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await deliverTurn();
		const elapsed = Date.now() - startedAt;

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-good",
			name: "grep",
			arguments: { pattern: "x" },
		});
		expect(elapsed).toBeLessThan(2_000);
	});

	it("answers an empty call after its step delivered with the rejection error, not the late error", async () => {
		setGrokBuildToolSource(grepSpec);
		let execute: Exec | undefined;
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			execute({ pattern: "x" }, { toolCallId: "call-good" });
			return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
		});
		finishedAgent(send);

		const message = await deliverTurn();
		expect(message.stopReason).toBe("toolUse");
		if (!execute) throw new Error("execute was not captured");
		const late = await execute({}, { toolCallId: "call-bad" });
		const body = JSON.stringify(late);
		expect(body).toContain("arrived with no arguments");
		expect(body).toContain("pattern");
		expect(body).toContain("inside the arguments object");
		expect(body).not.toContain("arrived after its step");
	});

	it("keeps a rejected call's credit through a repeated start inside one open step", async () => {
		setGrokBuildToolSource(grepSpec);
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			execute({ pattern: "x" }, { toolCallId: "call-good" });
			execute({}, { toolCallId: "call-bad" });
			// A later start in the same open step, with no step-completed between them.
			options.onDelta?.({ update: { type: "step-started" } });
			return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
		});
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await deliverTurn();
		const elapsed = Date.now() - startedAt;

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-good",
			name: "grep",
			arguments: { pattern: "x" },
		});
		expect(elapsed).toBeLessThan(2_000);
	});

	it("keeps the credit when the calls park before the list and a start repeats inside the open step", async () => {
		setGrokBuildToolSource(grepSpec);
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.grep?.execute;
			if (!execute) throw new Error("expected a grep custom tool");
			options.onDelta?.({ update: { type: "step-started" } });
			execute({ pattern: "x" }, { toolCallId: "call-good" });
			execute({}, { toolCallId: "call-bad" });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
			options.onDelta?.({ update: { type: "step-started" } });
			return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
		});
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await deliverTurn();
		const elapsed = Date.now() - startedAt;

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-good",
			name: "grep",
			arguments: { pattern: "x" },
		});
		expect(elapsed).toBeLessThan(2_000);
	});
});
