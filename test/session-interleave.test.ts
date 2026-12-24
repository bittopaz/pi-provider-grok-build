import type { AssistantMessage } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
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

setGrokBuildIsolateHost(createInProcessIsolateHost());

type DeltaOptions = {
	onDelta?: (event: {
		update: { type: string; text?: string; callCount?: number; stepId?: number };
	}) => void;
	local?: {
		customTools?: {
			echo?: {
				execute: (args: { label: string }, context: { toolCallId: string }) => Promise<unknown>;
			};
		};
	};
};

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

function toolResultFor(called: AssistantMessage): AssistantMessage {
	return { ...called, stopReason: "toolUse", timestamp: 2 };
}

describe("a text interleave inside one message", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildToolSource(() => []);
		await resetGrokBuildSession();
	});

	it("keeps a thinking sentence whole across a text interleave", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			const execute = options.local?.customTools?.echo?.execute;
			if (!execute) throw new Error("expected an echo custom tool");
			options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
			options.onDelta?.({
				update: { type: "thinking-delta", text: "I need the file. Let me read the first" },
			});
			options.onDelta?.({ update: { type: "thinking-completed" } });
			options.onDelta?.({ update: { type: "text-delta", text: "I am reading the report now." } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			const pending = execute({ label: "run" }, { toolCallId: "call-1" });
			options.onDelta?.({ update: { type: "thinking-delta", text: " page of the report." } });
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

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toEqual([
			{ type: "thinking", thinking: "I need the file. Let me read the first page of the report." },
			{ type: "text", text: "I am reading the report now." },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);
	});

	it("ends a stop message with the whole thinking block it streamed", async () => {
		let calls = 0;
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			calls += 1;
			if (calls === 1) {
				options.onDelta?.({
					update: { type: "thinking-delta", text: "I need the file. Let me read the first" },
				});
				options.onDelta?.({ update: { type: "thinking-completed" } });
				options.onDelta?.({ update: { type: "text-delta", text: "I am reading the report now." } });
				return {
					wait: async () => ({ status: "finished" as const, result: "" }),
					cancel: async () => undefined,
				};
			}
			return {
				wait: async () => ({ status: "finished" as const, result: "ok" }),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const first = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(first.stopReason).toBe("stop");
		expect(first.content).toEqual([
			{ type: "thinking", thinking: "I need the file. Let me read the first" },
			{ type: "text", text: "I am reading the report now." },
		]);

		const second = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "collect the causes", timestamp: 1 },
				{
					role: "assistant",
					content: first.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: first.usage,
					stopReason: "stop",
					timestamp: 2,
				},
				{ role: "user", content: "go on", timestamp: 3 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(second.stopReason).toBe("stop");
		expect(second.content).toEqual([{ type: "text", text: "ok" }]);
	});

	it("rides a still-held thinking fragment to the next message at a tool close", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			const execute = options.local?.customTools?.echo?.execute;
			if (!execute) throw new Error("expected an echo custom tool");
			options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
			options.onDelta?.({
				update: { type: "thinking-delta", text: "I need the file. Let me read the first" },
			});
			options.onDelta?.({ update: { type: "thinking-completed" } });
			options.onDelta?.({ update: { type: "text-delta", text: "I am reading the report now." } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			const pending = execute({ label: "run" }, { toolCallId: "call-1" });
			return {
				wait: () =>
					pending.then(
						() => {
							options.onDelta?.({
								update: { type: "thinking-delta", text: " page of the report." },
							});
							return { status: "finished" as const, result: "" };
						},
						() => ({ status: "cancelled" as const }),
					),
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
		expect(called.content).toEqual([
			{ type: "thinking", thinking: "I need the file. " },
			{ type: "text", text: "I am reading the report now." },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);

		const continued = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "collect the causes", timestamp: 1 },
				toolResultFor(called),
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

		expect(continued.stopReason).toBe("stop");
		expect(continued.content).toEqual([
			{ type: "thinking", thinking: "Let me read the first page of the report." },
		]);
	});

	it("keeps interleaved thinking and text in one block each", async () => {
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			options.onDelta?.({ update: { type: "thinking-delta", text: "Planning the " } });
			options.onDelta?.({ update: { type: "text-delta", text: "The plan " } });
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "thinking-delta", text: "rest of it." } });
			options.onDelta?.({ update: { type: "text-delta", text: "is set." } });
			return {
				wait: async () => ({ status: "finished" as const, result: "" }),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "plan the work", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "Planning the rest of it." },
			{ type: "text", text: "The plan is set." },
		]);
	});
});
