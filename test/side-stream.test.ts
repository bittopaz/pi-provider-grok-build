import { beforeEach, describe, expect, it, vi } from "vitest";
import { assistant, model, transcript } from "./stream-harness.js";

const sdk = vi.hoisted(() => ({
	create: vi.fn(),
}));

vi.mock("@cursor/sdk", () => ({
	Agent: { create: sdk.create },
	Cursor: { models: { list: vi.fn() } },
	JsonlLocalAgentStore: class {
		constructor(public readonly rootDir: string) {}
	},
}));

import { setGrokBuildIsolateHost } from "../src/isolate/index.js";
import { createInProcessIsolateHost } from "../src/isolate/inprocess.js";
import {
	resetGrokBuildSession,
	setGrokBuildSessionId,
	setGrokBuildToolSource,
	streamGrokBuild,
} from "../src/provider.js";

setGrokBuildIsolateHost(createInProcessIsolateHost());

const SESSION = { apiKey: "test-key", sessionId: "session-1" } as const;

const pending = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// "settled" once the promise produces any outcome at all, "PENDING" if still hanging after ms.
const outcome = (result: Promise<unknown>, ms: number) =>
	Promise.race([
		result.then(
			() => "settled",
			() => "settled",
		),
		delay(ms).then(() => "PENDING"),
	]);

const textOf = (message: { content: unknown }) =>
	Array.isArray(message.content)
		? message.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join("")
		: "";

const usageOf = () => ({
	usage: {
		inputTokens: 1,
		outputTokens: 1,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 2,
	},
	runs: [],
});

const readSpec = {
	name: "read",
	description: "Read file contents",
	inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } } },
};

type SendOptions = {
	onDelta?: (event: {
		update: { type: string; text?: string; callCount?: number; usage?: Record<string, unknown> };
	}) => void;
	local?: { customTools?: Record<string, unknown> };
};

describe("one-off streams outside the session", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		setGrokBuildToolSource(() => []);
		await resetGrokBuildSession();
		setGrokBuildSessionId("session-1");
	});

	it("runs on its own agent with no tools", async () => {
		setGrokBuildToolSource(() => [readSpec]);
		const send = vi.fn(async (_text: string, _options?: SendOptions) => ({
			wait: async () => ({ status: "finished" as const, result: "A Name" }),
			cancel: async () => undefined,
		}));
		sdk.create.mockResolvedValueOnce({
			send,
			getUsage: usageOf,
			[Symbol.asyncDispose]: async () => undefined,
		});

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "Name this session", timestamp: 1 }]),
			{ apiKey: "test-key", reasoning: "minimal" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(textOf(message)).toBe("A Name");
		expect(sdk.create.mock.calls[0]?.[0]).toMatchObject({ tools: [] });
		expect(send.mock.calls[0]?.[1]?.local?.customTools).toBeUndefined();
	});

	it("prices its usage onto its own result and disposes its agent", async () => {
		let disposed = 0;
		const send = vi.fn(async (_text: string, options?: SendOptions) => {
			options?.onDelta?.({ update: { type: "text-delta", text: "A " } });
			options?.onDelta?.({ update: { type: "text-delta", text: "Name" } });
			options?.onDelta?.({
				update: {
					type: "model-call-completed",
					usage: {
						inputTokens: 9,
						outputTokens: 3,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 12,
					},
				},
			});
			return {
				wait: async () => ({ status: "finished" as const, result: "A Name" }),
				cancel: async () => undefined,
			};
		});
		sdk.create.mockResolvedValueOnce({
			send,
			getUsage: usageOf,
			[Symbol.asyncDispose]: async () => {
				disposed += 1;
			},
		});

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "Name this session", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(textOf(message)).toBe("A Name");
		expect(message.usage.totalTokens).toBe(12);
		await vi.waitFor(() => expect(disposed).toBe(1));
	});

	it("keeps the session's warm agent across a one-off call", async () => {
		const texts: string[] = [];
		const sessionSend = vi.fn(async (text: string, _options?: SendOptions) => {
			texts.push(String(text));
			return {
				wait: async () => ({ status: "finished" as const, result: "ok" }),
				cancel: async () => undefined,
			};
		});
		const sideSend = vi.fn(async (_text: string, _options?: SendOptions) => ({
			wait: async () => ({ status: "finished" as const, result: "A Name" }),
			cancel: async () => undefined,
		}));
		sdk.create.mockResolvedValueOnce({
			send: sessionSend,
			getUsage: usageOf,
			[Symbol.asyncDispose]: async () => undefined,
		});
		sdk.create.mockResolvedValueOnce({
			send: sideSend,
			getUsage: usageOf,
			[Symbol.asyncDispose]: async () => undefined,
		});

		await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "first turn", timestamp: 1 }]),
			SESSION,
		).result();
		await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "Name this session", timestamp: 2 }]),
			{ apiKey: "test-key", reasoning: "minimal" },
		).result();
		const second = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "first turn", timestamp: 1 },
				assistant("ok"),
				{ role: "user", content: "second turn", timestamp: 3 },
			]),
			SESSION,
		).result();

		expect(second.stopReason).toBe("stop");
		expect(sdk.create).toHaveBeenCalledTimes(2);
		expect(texts).toHaveLength(2);
		expect(texts[1]).toBe("second turn");
	});

	it("settles on its own while the next session turn runs", async () => {
		const texts: string[] = [];
		const sessionSend = vi.fn(async (text: string, _options?: SendOptions) => {
			texts.push(String(text));
			return {
				wait: async () => ({ status: "finished" as const, result: "ok" }),
				cancel: async () => undefined,
			};
		});
		sdk.create.mockResolvedValueOnce({
			send: sessionSend,
			getUsage: usageOf,
			[Symbol.asyncDispose]: async () => undefined,
		});
		await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "first turn", timestamp: 1 }]),
			SESSION,
		).result();

		const namingWait = pending<{ status: string }>();
		const namingSend = vi.fn(async (_text: string, _options?: SendOptions) => ({
			wait: () => namingWait.promise,
			cancel: async () => {
				namingWait.resolve({ status: "cancelled" });
			},
		}));
		sdk.create.mockResolvedValueOnce({
			send: namingSend,
			getUsage: usageOf,
			[Symbol.asyncDispose]: async () => undefined,
		});
		const controller = new AbortController();
		const namingResult = streamGrokBuild(
			model,
			transcript([{ role: "user", content: "Name this session", timestamp: 2 }]),
			{ apiKey: "test-key", reasoning: "minimal", signal: controller.signal },
		).result();
		await vi.waitFor(() => expect(namingSend).toHaveBeenCalled());

		const second = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "first turn", timestamp: 1 },
				assistant("ok"),
				{ role: "user", content: "second turn", timestamp: 3 },
			]),
			SESSION,
		).result();
		expect(second.stopReason).toBe("stop");
		expect(texts[1]).toBe("second turn");

		controller.abort();
		const naming = await namingResult;
		expect(naming.stopReason).toBe("aborted");
		expect(sdk.create).toHaveBeenCalledTimes(2);
	});

	it("leaves the session's parked tool call for the session to resolve", async () => {
		setGrokBuildToolSource(() => [readSpec]);
		let execPromise: Promise<unknown> | undefined;
		const sessionSend = vi.fn(async (_text: string, options?: SendOptions) => {
			const tools = options?.local?.customTools as
				| Record<
						string,
						{
							execute: (
								args: Record<string, unknown>,
								context: { toolCallId: string },
							) => Promise<unknown>;
						}
				  >
				| undefined;
			const execute = tools?.read?.execute;
			if (execute) execPromise = execute({ path: "/tmp/x" }, { toolCallId: "call-1" });
			options?.onDelta?.({ update: { type: "step-started" } });
			options?.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			return { wait: () => new Promise<never>(() => {}), cancel: async () => undefined };
		});
		sdk.create.mockResolvedValueOnce({
			send: sessionSend,
			getUsage: usageOf,
			[Symbol.asyncDispose]: async () => undefined,
		});

		const first = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			SESSION,
		).result();
		expect(first.stopReason).toBe("toolUse");

		const sideSend = vi.fn(async (_text: string, _options?: SendOptions) => ({
			wait: async () => ({ status: "finished" as const, result: "A Name" }),
			cancel: async () => undefined,
		}));
		sdk.create.mockResolvedValueOnce({
			send: sideSend,
			getUsage: usageOf,
			[Symbol.asyncDispose]: async () => undefined,
		});
		const naming = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "Name this session", timestamp: 2 }]),
			{ apiKey: "test-key", reasoning: "minimal" },
		).result();
		expect(naming.stopReason).toBe("stop");

		// The parked call belongs to the session: the one-off call neither resolves
		// nor rejects it.
		expect(execPromise).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by the toBeDefined assertion above
		expect(await outcome(execPromise!, 150)).toBe("PENDING");

		// The session's next turn, carrying the tool result, resolves the park on
		// the same warm agent without rebuilding it.
		void streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "read the notes", timestamp: 1 },
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "notes body" }],
					isError: false,
					timestamp: 3,
				},
			]),
			SESSION,
		);
		await vi.waitFor(() => expect(execPromise).toBeDefined());
		await delay(100);
		// biome-ignore lint/style/noNonNullAssertion: guarded by the waitFor assertion above
		expect(await outcome(execPromise!, 300)).toBe("settled");
		expect(sdk.create).toHaveBeenCalledTimes(2);
	});

	it("keeps the session path for a stream that names the session", async () => {
		setGrokBuildToolSource(() => [readSpec]);
		const send = vi.fn(async (_text: string, _options?: SendOptions) => ({
			wait: async () => ({ status: "finished" as const, result: "ok" }),
			cancel: async () => undefined,
		}));
		sdk.create.mockResolvedValueOnce({
			send,
			getUsage: usageOf,
			[Symbol.asyncDispose]: async () => undefined,
		});

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "first turn", timestamp: 1 }]),
			SESSION,
		).result();

		expect(message.stopReason).toBe("stop");
		expect(sdk.create.mock.calls[0]?.[0]).toMatchObject({ tools: ["mcp"] });
		expect(send.mock.calls[0]?.[1]?.local?.customTools).toBeDefined();
	});
});
