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

type Delta = { type: string; text?: string; callCount?: number };
type DeltaOptions = {
	onDelta?: (event: { update: Delta }) => void;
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

function textOf(message: AssistantMessage): string {
	return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function thinkingOf(message: AssistantMessage): string {
	return message.content
		.flatMap((block) => (block.type === "thinking" ? [block.thinking] : []))
		.join("");
}

// A parked tool, a torn tail, then a late delta that finishes the sentence
// while the sink is closed. send() resolves only after that, so the run is
// assigned before the follow-up turn.
function parkTornSentence(kind: "text" | "thinking"): {
	send: ReturnType<typeof vi.fn>;
	sendDone: Promise<void>;
} {
	let toolResult: Promise<unknown> | undefined;
	let sendReturned!: () => void;
	const sendDone = new Promise<void>((resolve) => {
		sendReturned = resolve;
	});
	const send = vi.fn(async (_text: string, options: DeltaOptions) => {
		const execute = options.local?.customTools?.echo?.execute;
		if (!execute) throw new Error("expected an echo custom tool");
		const emit = (text: string) =>
			options.onDelta?.({
				update: { type: kind === "text" ? "text-delta" : "thinking-delta", text },
			});
		options.onDelta?.({ update: { type: "step-started" } });
		emit("The pin is set. Next I collect");
		options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
		toolResult = execute({ label: "run" }, { toolCallId: "call-1" });
		await new Promise((resolve) => setTimeout(resolve, 150));
		emit(" the first cause.");
		if (kind === "thinking") options.onDelta?.({ update: { type: "thinking-completed" } });
		sendReturned();
		return {
			wait: () =>
				toolResult?.then(
					() => ({ status: "finished" as const, result: "" }),
					() => ({ status: "cancelled" as const }),
				),
			cancel: async () => undefined,
			// The tool promise is already resolved here. These deltas are the next
			// generation, and planSteer awaits this before resumeParked opens the sink.
			steer: async () => {
				options.onDelta?.({ update: { type: "step-completed" } });
				options.onDelta?.({ update: { type: "step-started" } });
				emit("I'll inspect.");
				return "complete_delivered" as const;
			},
		};
	});
	return { send, sendDone };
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
		{ role: "user", content: "also note the second cause", timestamp: 4 },
	]);
}

describe("a generation boundary inside the held buffers", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildToolSource(() => []);
		await resetGrokBuildSession();
	});

	it("separates a completed held sentence from the generation that streams while steer is in flight", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const { send, sendDone } = parkTornSentence("text");
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		await sendDone;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(called.stopReason).toBe("toolUse");
		expect(textOf(called)).toBe("The pin is set. ");

		const steered = await streamGrokBuild(model, continued(called), {
			apiKey: "test-key",
		}).result();
		expect(steered.stopReason).toBe("stop");
		expect(textOf(steered)).toBe("Next I collect the first cause. I'll inspect.");
	});

	it("separates thinking generations that stream while steer is in flight", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const { send, sendDone } = parkTornSentence("thinking");
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		await sendDone;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(called.stopReason).toBe("toolUse");

		const steered = await streamGrokBuild(model, continued(called), {
			apiKey: "test-key",
		}).result();
		expect(steered.stopReason).toBe("stop");
		expect(thinkingOf(steered)).toBe("Next I collect the first cause. I'll inspect.");
	});
});
