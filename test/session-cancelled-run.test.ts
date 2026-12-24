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

describe("a run the session cancelled on purpose", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildToolSource(() => []);
		await resetGrokBuildSession();
	});

	it("keeps its late deltas out of the turn that follows it", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		let calls = 0;
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			calls += 1;
			const execute = options.local?.customTools?.echo?.execute;
			if (!execute) throw new Error("expected an echo custom tool");
			if (calls === 1) {
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "I will run the tool." } });
				options.onDelta?.({ update: { type: "thinking-completed" } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				return {
					wait: () =>
						pending.then(
							() => ({ status: "finished" as const, result: "" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => {
						// The cancelled run's late text, one delta of debris, lands
						// after the turn that cancelled it opened its sink.
						setTimeout(
							() =>
								options.onDelta?.({
									update: { type: "text-delta", text: "Debris from the cancelled run." },
								}),
							0,
						);
					},
				};
			}
			// The follow-up send: the fresh run answers normally.
			await new Promise((resolve) => setTimeout(resolve, 10));
			options.onDelta?.({ update: { type: "thinking-delta", text: "Fresh thinking." } });
			options.onDelta?.({ update: { type: "thinking-completed" } });
			options.onDelta?.({ update: { type: "text-delta", text: "The real answer." } });
			return {
				wait: async () => ({ status: "finished" as const, result: "" }),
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

		const second = await streamGrokBuild(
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
				{ role: "user", content: "go on", timestamp: 4 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(second.stopReason).toBe("stop");
		expect(second.content).toEqual([
			{ type: "thinking", thinking: "Fresh thinking." },
			{ type: "text", text: "The real answer." },
		]);
	});

	// The measured failure's exact trigger: the cancelled run's late THINKING
	// lands while the follow-up answer is mid-sentence. Delivered through the
	// send that owns it, it must not read as a rewrite and cut the message.
	it("does not cut the follow-up answer on a cancelled run's late thinking", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		let calls = 0;
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			calls += 1;
			const execute = options.local?.customTools?.echo?.execute;
			if (!execute) throw new Error("expected an echo custom tool");
			if (calls === 1) {
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "I will run the tool." } });
				options.onDelta?.({ update: { type: "thinking-completed" } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				return {
					wait: () =>
						pending.then(
							() => ({ status: "finished" as const, result: "" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => {
						// The cancelled run's dying thinking, scheduled to land while
						// the follow-up answer is streaming mid-sentence.
						setTimeout(
							() =>
								options.onDelta?.({
									update: { type: "thinking-delta", text: "Debris from the cancelled run." },
								}),
							20,
						);
					},
				};
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
			options.onDelta?.({ update: { type: "thinking-delta", text: "Fresh thinking." } });
			options.onDelta?.({ update: { type: "thinking-completed" } });
			options.onDelta?.({ update: { type: "text-delta", text: "The real " } });
			await new Promise((resolve) => setTimeout(resolve, 40));
			options.onDelta?.({ update: { type: "text-delta", text: "answer." } });
			return {
				wait: async () => ({ status: "finished" as const, result: "" }),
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

		const second = await streamGrokBuild(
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
				{ role: "user", content: "go on", timestamp: 4 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(second.stopReason).toBe("stop");
		expect(second.content).toEqual([
			{ type: "thinking", thinking: "Fresh thinking." },
			{ type: "text", text: "The real answer." },
		]);
	});
});
