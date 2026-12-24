import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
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

import { grokBuildReplayBudgetChars } from "../src/prompt.js";
import {
	grokBuildPrefillAllowanceMs,
	PREFILL_MS_PER_TOKEN,
	TURN_DEADLINE_MS,
	setGrokBuildTurnDeadlineMs,
} from "../src/session.js";
import { resetGrokBuildSession, setGrokBuildToolSource, streamGrokBuild } from "../src/provider.js";
import { setGrokBuildIsolateHost } from "../src/isolate/index.js";
import { createInProcessIsolateHost } from "../src/isolate/inprocess.js";

setGrokBuildIsolateHost(createInProcessIsolateHost());

describe("streamGrokBuild", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildToolSource(() => []);
		// Pin the built-in bound, so an exported deadline override cannot
		// change what this file's tests assert.
		setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
		await resetGrokBuildSession();
	});

	// A timed-out fake-timer test never runs its finally block, and the fake
	// clock left behind fails every later test in this file.
	afterEach(() => {
		vi.useRealTimers();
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

	it("sends the earlier user turn with the current one", async () => {
		const send = vi.fn(async (text: string) => ({
			wait: async () => ({ status: "finished", result: "ok" }),
			cancel: async () => undefined,
		}));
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

		const message = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "first turn", timestamp: 1 },
				assistant("ack"),
				{ role: "user", content: "second turn", timestamp: 2 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		const text = send.mock.calls[0]?.[0];
		expect(text).toContain("first turn");
		expect(text).toContain("second turn");
		expect(String(text).indexOf("first turn")).toBeLessThan(String(text).indexOf("second turn"));
		expect(sdk.create.mock.calls[0]?.[0]).toMatchObject({
			tools: [],
			model: { id: "test-model" },
			local: {},
		});
	});

	it("keeps the latest user text when the replay is longer than the context window", async () => {
		const send = vi.fn(async (text: string) => ({
			wait: async () => ({ status: "finished", result: "ok" }),
			cancel: async () => undefined,
		}));
		finishedAgent(send);
		const tight = { ...model, contextWindow: 80, maxTokens: 20 };
		const question = "shadcn-4.24.1 adopt ui-sdk";
		const message = await streamGrokBuild(
			tight,
			transcript([
				{ role: "user", content: `OLD-getByLabel-failure ${"x".repeat(4000)}`, timestamp: 1 },
				assistant("still failing"),
				{ role: "user", content: question, timestamp: 2 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		const text = String(send.mock.calls[0]?.[0]);
		const budget = grokBuildReplayBudgetChars(tight.contextWindow, tight.maxTokens);
		expect(text).toContain(question);
		expect(text.length).toBeLessThanOrEqual(budget);
		expect(text).not.toContain("OLD-getByLabel-failure");
	});

	it("puts Pi's instructions in the user message", async () => {
		const send = vi.fn(async (text: string) => ({
			wait: async () => ({ status: "finished", result: "ok" }),
			cancel: async () => undefined,
		}));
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

		const message = await streamGrokBuild(
			model,
			transcript([
				{ role: "system", content: "Spawn a subagent for the fix.", timestamp: 0 },
				{ role: "user", content: "fix the prompt", timestamp: 1 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(sdk.create.mock.calls[0]?.[0]).toMatchObject({
			local: {
				settingSources: [],
			},
		});
		expect(sdk.create.mock.calls[0]?.[0].systemPrompt).toBeUndefined();
		const text = String(send.mock.calls[0]?.[0]);
		expect(text).toContain("Spawn a subagent for the fix.");
		expect(text.indexOf("Spawn a subagent for the fix.")).toBeLessThan(
			text.indexOf("fix the prompt"),
		);
	});

	it("sends tool-call arguments and attaches image bytes", async () => {
		const send = vi.fn(
			async (
				_message: string | { text: string; images?: { data: string; mimeType: string }[] },
			) => ({
				wait: async () => ({ status: "finished", result: "ok" }),
				cancel: async () => undefined,
			}),
		);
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

		const message = await streamGrokBuild(
			model,
			transcript([
				{
					...assistant(""),
					content: [
						{ type: "thinking", thinking: "hidden-reasoning-marker" },
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
					],
				},
				{
					role: "user",
					content: [
						{ type: "text", text: "see this" },
						{ type: "image", data: "image-bytes-marker", mimeType: "image/png" },
					],
					timestamp: 2,
				},
			]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		const payload = send.mock.calls[0]?.[0];
		if (typeof payload !== "object" || payload === null)
			throw new Error("expected an SDK image message");
		expect(payload.text).not.toContain("[tool read]");
		expect(payload.text).toContain('The read tool already ran with {"path":"README.md"}.');
		expect(payload.text).toContain("see this");
		expect(payload.text).not.toContain("image-bytes-marker");
		expect(payload.text).not.toContain("hidden-reasoning-marker");
		expect(payload.images).toEqual([{ data: "image-bytes-marker", mimeType: "image/png" }]);
	});

	it("removes the turn store and reports the response", async () => {
		let status: number | undefined;
		sdk.create.mockResolvedValue({
			send: vi.fn(async () => ({
				wait: async () => ({ status: "finished", result: "ok" }),
				cancel: async () => undefined,
			})),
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

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{
				apiKey: "test-key",
				onResponse: (response) => {
					status = response.status;
				},
			},
		).result();

		expect(message.stopReason).toBe("stop");
		expect(status).toBe(200);
		const storeDir = sdk.storeDirs[0];
		expect(storeDir).toEqual(expect.any(String));
		if (!storeDir) return;
		expect(existsSync(storeDir)).toBe(true);
		await resetGrokBuildSession();
		expect(existsSync(storeDir)).toBe(false);
	});

	it("sends only the new user text while the agent stays up", async () => {
		const send = vi.fn(async (_text: string) => ({
			wait: async () => ({ status: "finished" as const, result: "ok" }),
			cancel: async () => undefined,
		}));
		finishedAgent(send);

		const first = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "first turn", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		const second = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "first turn", timestamp: 1 },
				assistant("ok"),
				{ role: "user", content: "second turn", timestamp: 2 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(first.stopReason).toBe("stop");
		expect(second.stopReason).toBe("stop");
		expect(sdk.create).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[1]?.[0]).toBe("second turn");
		expect(String(send.mock.calls[1]?.[0])).not.toContain("first turn");
	});

	it("sends a shorter branch on a new agent", async () => {
		const send = vi.fn(async (_text: string) => ({
			wait: async () => ({ status: "finished" as const, result: "ok" }),
			cancel: async () => undefined,
		}));
		finishedAgent(send);

		const side = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "first turn", timestamp: 1 },
				assistant("ack"),
				{ role: "user", content: "side question", timestamp: 2 },
				assistant("side answer"),
			]),
			{ apiKey: "test-key" },
		).result();
		const branched = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "first turn", timestamp: 1 },
				assistant("ack"),
				{ role: "user", content: "the page is blank", timestamp: 3 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(side.stopReason).toBe("stop");
		expect(branched.stopReason).toBe("stop");
		expect(branched.errorMessage).toBeUndefined();
		expect(sdk.create).toHaveBeenCalledTimes(2);
		const resent = String(send.mock.calls[1]?.[0]);
		expect(resent).toContain("first turn");
		expect(resent).toContain("the page is blank");
		expect(resent).not.toContain("side question");
	});

	it("sends a changed earlier turn on a new agent", async () => {
		const send = vi.fn(async (_text: string) => ({
			wait: async () => ({ status: "finished" as const, result: "ok" }),
			cancel: async () => undefined,
		}));
		finishedAgent(send);

		const first = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "first turn", timestamp: 1 },
				assistant("ack"),
				{ role: "user", content: "side question", timestamp: 2 },
			]),
			{ apiKey: "test-key" },
		).result();
		const edited = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "first turn", timestamp: 1 },
				assistant("ack"),
				{ role: "user", content: "edited question", timestamp: 2 },
				assistant("edited answer"),
				{ role: "user", content: "follow up", timestamp: 4 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(first.stopReason).toBe("stop");
		expect(edited.stopReason).toBe("stop");
		expect(edited.errorMessage).toBeUndefined();
		expect(sdk.create).toHaveBeenCalledTimes(2);
		const resent = String(send.mock.calls[1]?.[0]);
		expect(resent).toContain("edited question");
		expect(resent).toContain("follow up");
		expect(resent).not.toContain("side question");
	});

	it("reports no new user text when a continuation adds none", async () => {
		const send = vi.fn(async (_text: string) => ({
			wait: async () => ({ status: "finished" as const, result: "ok" }),
			cancel: async () => undefined,
		}));
		finishedAgent(send);

		const first = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "first turn", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		const again = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "first turn", timestamp: 1 }, assistant("ack")]),
			{ apiKey: "test-key" },
		).result();

		expect(first.stopReason).toBe("stop");
		expect(again.stopReason).toBe("error");
		expect(again.errorMessage).toBe("Grok Build has no new user text.");
		expect(sdk.create).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("returns the Pi tool call and feeds the result back", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "read",
				description: "Read file contents",
				inputSchema: { type: "object", properties: { path: { type: "string" } } },
			},
		]);
		let toolResult: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				toolResult = execute({ path: "README.org" }, { toolCallId: "call-1" });
				return {
					wait: () =>
						toolResult?.then(
							(result) => ({ status: "finished" as const, result: `saw ${String(result)}` }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-1",
			name: "read",
			arguments: { path: "README.org" },
		});
		expect(sdk.create.mock.calls[0]?.[0]).toMatchObject({
			tools: ["mcp"],
			local: { settingSources: [] },
		});

		const answered = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "read the notes", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.org" } },
					],
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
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
			]),
			{ apiKey: "test-key" },
		).result();

		expect(answered.stopReason).toBe("stop");
		expect(answered.content).toEqual([{ type: "text", text: "saw notes body" }]);
		expect(sdk.create).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledTimes(1);
		await expect(toolResult).resolves.toBe("notes body");
	});

	it("passes a large tool result through unchanged", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "read",
				description: "Read file contents",
				inputSchema: { type: "object", properties: { path: { type: "string" } } },
			},
		]);
		const body = "x".repeat(20_000);
		let toolResult: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				toolResult = execute({ path: "big.txt" }, { toolCallId: "call-1" });
				return {
					wait: () =>
						toolResult?.then(
							() => ({ status: "finished" as const, result: "done" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read big.txt", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		const answered = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "read big.txt", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "big.txt" } },
					],
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: body }],
					isError: false,
					timestamp: 3,
				},
			]),
			{ apiKey: "test-key" },
		).result();

		expect(answered.stopReason).toBe("stop");
		await expect(toolResult).resolves.toBe(body);
	});

	it("fails a silent run at the turn deadline", async () => {
		setGrokBuildTurnDeadlineMs(250);
		try {
			setGrokBuildToolSource(() => [
				{
					name: "read",
					description: "Read file contents",
					inputSchema: { type: "object", properties: { path: { type: "string" } } },
				},
			]);
			let parked: Promise<unknown> | undefined;
			const send = vi.fn(
				async (
					_text: string,
					options: {
						local?: {
							customTools?: {
								read?: {
									execute: (
										args: { path: string },
										context: { toolCallId: string },
									) => Promise<unknown>;
								};
							};
						};
					},
				) => {
					const execute = options.local?.customTools?.read?.execute;
					if (!execute) throw new Error("expected a read custom tool");
					parked = execute({ path: "README.org" }, { toolCallId: "call-1" });
					return {
						// The run dies silently once the tool result resumes it: wait never
						// settles and no update ever arrives.
						wait: () => new Promise<never>(() => undefined),
						cancel: async () => undefined,
					};
				},
			);
			finishedAgent(send);

			const called = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result();
			expect(called.stopReason).toBe("toolUse");

			const resumed = streamGrokBuild(
				model,
				transcript([
					{ role: "user", content: "read the notes", timestamp: 1 },
					{
						role: "assistant",
						content: [
							{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.org" } },
						],
						api: "grok-build-sdk",
						provider: "grok-build",
						model: model.id,
						usage: called.usage,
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
				]),
				{ apiKey: "test-key" },
			);
			const settled = await Promise.race([
				resumed.result().then(() => "settled"),
				new Promise((resolve) => setTimeout(() => resolve("pending"), 1_000)),
			]);
			expect(settled).toBe("settled");
			const answered = await resumed.result();
			expect(answered.stopReason).toBe("error");
			expect(answered.errorMessage).toContain("turn timed out");
			expect(isRetryableAssistantError(answered)).toBe(true);
		} finally {
			setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
		}
	});

	it("keeps a run that stays quiet for two minutes and then answers", async () => {
		vi.useFakeTimers();
		try {
			let sendRan: (() => void) | undefined;
			const sendStarted = new Promise<void>((resolve) => {
				sendRan = resolve;
			});
			let speak: ((update: { type: string; text?: string }) => void) | undefined;
			let finish: ((result: { status: "finished"; result: string }) => void) | undefined;
			const send = vi.fn(
				async (
					_text: string,
					options: {
						onDelta?: (event: { update: { type: string; text?: string } }) => void;
					},
				) => {
					sendRan?.();
					speak = (update) => options.onDelta?.({ update });
					return {
						wait: () =>
							new Promise<{ status: "finished"; result: string }>((resolve) => {
								finish = resolve;
							}),
						cancel: async () => undefined,
					};
				},
			);
			finishedAgent(send);

			const asked = streamGrokBuild(
				model,
				transcript([{ role: "user", content: "answer slowly", timestamp: 1 }]),
				{ apiKey: "test-key" },
			);
			// The turn reaches send after the isolate's store directory is created,
			// which takes real event-loop turns the fake clock does not count, so
			// wait for the send itself instead of a fixed number of zero advances.
			await sendStarted;
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			// A live model call can spend minutes before its first update: a long
			// prefill or a long thinking pass streams nothing. Two minutes of
			// silence must not fail the turn.
			await vi.advanceTimersByTimeAsync(130_000);
			speak?.({ type: "text-delta", text: "better late than never" });
			finish?.({ status: "finished", result: "done" });
			const answered = await asked.result();
			expect(answered.stopReason).toBe("stop");
			expect(answered.content).toEqual([{ type: "text", text: "better late than never" }]);
		} finally {
			vi.useRealTimers();
		}
	}, 10_000);

	it("keeps a near-window first send quiet past the base deadline and then answers", async () => {
		vi.useFakeTimers();
		try {
			setGrokBuildTurnDeadlineMs(1_000);
			let sendRan: (() => void) | undefined;
			const sendStarted = new Promise<void>((resolve) => {
				sendRan = resolve;
			});
			let speak: ((update: { type: string; text?: string }) => void) | undefined;
			let finish: ((result: { status: "finished"; result: string }) => void) | undefined;
			const send = vi.fn(
				async (
					_text: string,
					options: {
						onDelta?: (event: { update: { type: string; text?: string } }) => void;
					},
				) => {
					sendRan?.();
					speak = (update) => options.onDelta?.({ update });
					return {
						wait: () =>
							new Promise<{ status: "finished"; result: string }>((resolve) => {
								finish = resolve;
							}),
						cancel: async () => undefined,
					};
				},
			);
			finishedAgent(send);

			const asked = streamGrokBuild(
				model,
				transcript([
					{
						role: "user",
						content: `count the errors\n${"log line\n".repeat(25_000)}`,
						timestamp: 1,
					},
				]),
				{ apiKey: "test-key" },
			);
			// The send setup awaits real work before the run exists, so wait for
			// the send itself rather than a fixed number of timer flushes.
			await sendStarted;
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			// A first send's prefill streams nothing, and this prompt sits near
			// the context window, so its prefill allowance carries the turn past
			// the base deadline while the run is alive.
			await vi.advanceTimersByTimeAsync(2_000);
			speak?.({ type: "text-delta", text: "finally answering" });
			finish?.({ status: "finished", result: "done" });
			const answered = await asked.result();
			expect(answered.stopReason).toBe("stop");
			expect(answered.content).toEqual([{ type: "text", text: "finally answering" }]);
		} finally {
			setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
			vi.useRealTimers();
		}
	}, 10_000);

	it("fails a near-window first send at the extended deadline", async () => {
		vi.useFakeTimers();
		try {
			setGrokBuildTurnDeadlineMs(1_000);
			let sendRan: (() => void) | undefined;
			const sendStarted = new Promise<void>((resolve) => {
				sendRan = resolve;
			});
			const send = vi.fn(async (_text: string, _options: unknown) => {
				sendRan?.();
				return {
					wait: () => new Promise<never>(() => undefined),
					cancel: async () => undefined,
				};
			});
			finishedAgent(send);

			const asked = streamGrokBuild(
				model,
				transcript([
					{
						role: "user",
						content: `count the errors\n${"log line\n".repeat(25_000)}`,
						timestamp: 1,
					},
				]),
				{ apiKey: "test-key" },
			);
			await sendStarted;
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			// Past the base deadline the run still rides its prefill allowance,
			// and past the allowance the turn fails inside the bound.
			await vi.advanceTimersByTimeAsync(2_000);
			await vi.advanceTimersByTimeAsync(600_000);
			const answered = await asked.result();
			expect(answered.stopReason).toBe("error");
			expect(answered.errorMessage).toContain("turn timed out");
			const seconds = Number(
				/no completion for (\d+)s/.exec(answered.errorMessage ?? "")?.[1] ?? 0,
			);
			expect(seconds).toBeGreaterThan(200);
			expect(isRetryableAssistantError(answered)).toBe(true);
		} finally {
			setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
			vi.useRealTimers();
		}
	}, 10_000);

	it("fails a turn at the deadline after the clock fired before its sink opened", async () => {
		vi.useFakeTimers();
		try {
			setGrokBuildTurnDeadlineMs(1_000);
			let releaseCreate: (() => void) | undefined;
			const created = new Promise<void>((resolve) => {
				releaseCreate = resolve;
			});
			sdk.create.mockImplementation(async () => {
				await created;
				return {
					send: async () => ({
						wait: () => new Promise<never>(() => undefined),
						cancel: async () => undefined,
					}),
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
				};
			});

			const asked = streamGrokBuild(
				model,
				transcript([{ role: "user", content: "slow to start", timestamp: 1 }]),
				{ apiKey: "test-key" },
			);
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			// The clock fires while the send setup still awaits its agent: no
			// sink is open yet, so the clock re-arms instead of disarming.
			await vi.advanceTimersByTimeAsync(1_500);
			releaseCreate?.();
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			// The run never completes, and the re-armed clock still bounds it.
			await vi.advanceTimersByTimeAsync(600_000);
			const answered = await asked.result();
			expect(answered.stopReason).toBe("error");
			expect(answered.errorMessage).toContain("turn timed out");
			expect(isRetryableAssistantError(answered)).toBe(true);
		} finally {
			setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
			vi.useRealTimers();
		}
	}, 10_000);

	it("caps the prefill allowance at the context window", () => {
		// A prompt past the window errors or hangs, so its allowance stops at the
		// window instead of growing with the prompt.
		expect(grokBuildPrefillAllowanceMs(400_000, 128_000)).toBe(128_000 * PREFILL_MS_PER_TOKEN);
		expect(grokBuildPrefillAllowanceMs(2_000, 128_000)).toBe(1_000 * PREFILL_MS_PER_TOKEN);
		expect(grokBuildPrefillAllowanceMs(0, 128_000)).toBe(0);
		expect(grokBuildPrefillAllowanceMs(1_000, 0)).toBe(0);
	});

	it("earns only the new user text's allowance on a continuation", async () => {
		vi.useFakeTimers();
		try {
			setGrokBuildTurnDeadlineMs(1_000);
			const waits: Array<() => void> = [];
			let sendRan: (() => void) | undefined;
			const sendStarted = new Promise<void>((resolve) => {
				sendRan = resolve;
			});
			let speak: ((update: { type: string; text?: string }) => void) | undefined;
			const send = vi.fn(
				async (
					_text: string,
					options: {
						onDelta?: (event: { update: { type: string; text?: string } }) => void;
					},
				) => {
					sendRan?.();
					speak = (update) => options.onDelta?.({ update });
					return {
						wait: () =>
							new Promise<{ status: "finished"; result: string }>((resolve) => {
								waits.push(() => resolve({ status: "finished", result: "done" }));
							}),
						cancel: async () => undefined,
					};
				},
			);
			finishedAgent(send);

			const first = streamGrokBuild(
				model,
				transcript([
					{
						role: "user",
						content: `count the errors\n${"log line\n".repeat(25_000)}`,
						timestamp: 1,
					},
				]),
				{ apiKey: "test-key" },
			);
			await sendStarted;
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			speak?.({ type: "text-delta", text: "counted" });
			waits[0]?.();
			const firstAnswer = await first.result();
			expect(firstAnswer.stopReason).toBe("stop");

			// The follow-up sends only its own text onto the cached prefix, so its
			// deadline stays at the base bound, not the transcript's allowance.
			const second = streamGrokBuild(
				model,
				transcript([
					{
						role: "user",
						content: `count the errors\n${"log line\n".repeat(25_000)}`,
						timestamp: 1,
					},
					assistant("counted"),
					{ role: "user", content: "follow up", timestamp: 2 },
				]),
				{ apiKey: "test-key" },
			);
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			expect(sdk.create).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(2_000);
			const answered = await second.result();
			expect(answered.stopReason).toBe("error");
			const seconds = Number(
				/no completion for (\d+)s/.exec(answered.errorMessage ?? "")?.[1] ?? 0,
			);
			expect(seconds).toBe(1);
			expect(isRetryableAssistantError(answered)).toBe(true);
		} finally {
			setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
			vi.useRealTimers();
		}
	}, 10_000);

	it("extends the deadline for a steered follow-up that prefills silently", async () => {
		vi.useFakeTimers();
		try {
			setGrokBuildTurnDeadlineMs(1_000);
			setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
			let steerRan: (() => void) | undefined;
			const steerStarted = new Promise<void>((resolve) => {
				steerRan = resolve;
			});
			const steer = vi.fn(async () => {
				steerRan?.();
				return "complete_delivered" as const;
			});
			let sendRan: (() => void) | undefined;
			const sendStarted = new Promise<void>((resolve) => {
				sendRan = resolve;
			});
			const send = vi.fn(
				async (
					_text: string,
					options: {
						local?: {
							customTools?: {
								read?: {
									execute: (
										args: { path: string },
										context: { toolCallId: string },
									) => Promise<unknown>;
								};
							};
						};
					},
				) => {
					sendRan?.();
					const execute = options.local?.customTools?.read?.execute;
					if (!execute) throw new Error("expected a read custom tool");
					execute({ path: "README.org" }, { toolCallId: "call-steer" });
					return {
						wait: () => new Promise<never>(() => undefined),
						cancel: async () => undefined,
						steer,
					};
				},
			);
			finishedAgent(send);

			const called = streamGrokBuild(
				model,
				transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			);
			await sendStarted;
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(200);
			const first = await called.result();
			expect(first.stopReason).toBe("toolUse");

			const steered = streamGrokBuild(
				model,
				transcript([
					{ role: "user", content: "read the notes", timestamp: 1 },
					{
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "call-steer",
								name: "read",
								arguments: { path: "README.org" },
							},
						],
						api: "grok-build-sdk",
						provider: "grok-build",
						model: model.id,
						usage: first.usage,
						stopReason: "toolUse",
						timestamp: 2,
					},
					{
						role: "toolResult",
						toolCallId: "call-steer",
						toolName: "read",
						content: [{ type: "text", text: "notes body" }],
						isError: false,
						timestamp: 3,
					},
					{ role: "user", content: `more logs\n${"log line\n".repeat(25_000)}`, timestamp: 4 },
				]),
				{ apiKey: "test-key" },
			);
			await steerStarted;
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			expect(steer).toHaveBeenCalledTimes(1);
			// The steered text prefills silently on the kept run, so it earns the
			// same allowance a send earns: past the base bound the turn lives...
			await vi.advanceTimersByTimeAsync(2_000);
			// ...and past the allowance it fails inside the bound.
			await vi.advanceTimersByTimeAsync(600_000);
			const answered = await steered.result();
			expect(answered.stopReason).toBe("error");
			expect(answered.errorMessage).toContain("turn timed out");
			const seconds = Number(
				/no completion for (\d+)s/.exec(answered.errorMessage ?? "")?.[1] ?? 0,
			);
			expect(seconds).toBeGreaterThan(200);
			expect(isRetryableAssistantError(answered)).toBe(true);
		} finally {
			setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
			vi.useRealTimers();
		}
	}, 10_000);

	it("replays on a fresh agent instead of resuming a disposed agent's parked call", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "read",
				description: "Read file contents",
				inputSchema: { type: "object", properties: { path: { type: "string" } } },
			},
		]);
		let parked: Promise<unknown> | undefined;
		let failRun: ((error: Error) => void) | undefined;
		const runFailed = new Promise<{ status: "error"; error: Error }>((resolve) => {
			failRun = (error) => resolve({ status: "error", error });
		});
		const firstSend = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				parked = execute({ path: "README.org" }, { toolCallId: "call-1" });
				return {
					wait: () => runFailed,
					cancel: async () => undefined,
				};
			},
		);
		const secondSend = vi.fn(async (_text: string) => ({
			wait: async () => ({ status: "finished" as const, result: "done" }),
			cancel: async () => undefined,
		}));
		const noUsage = async () => ({
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
			},
			runs: [],
		});
		const firstDispose = vi.fn(async () => undefined);
		const secondDispose = vi.fn(async () => undefined);
		sdk.create
			.mockResolvedValueOnce({
				send: firstSend,
				getUsage: noUsage,
				[Symbol.asyncDispose]: firstDispose,
			})
			.mockResolvedValueOnce({
				send: secondSend,
				getUsage: noUsage,
				[Symbol.asyncDispose]: secondDispose,
			});

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");

		// The run fails while Pi still holds the delivered tool call.
		failRun?.(new Error("Grok Build run failed."));
		await vi.waitFor(() => expect(firstDispose).toHaveBeenCalled());

		const answered = streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "read the notes", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.org" } },
					],
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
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
			]),
			{ apiKey: "test-key" },
		);
		const settled = await Promise.race([
			answered.result().then(() => "settled"),
			new Promise((resolve) => setTimeout(() => resolve("pending"), 1_000)),
		]);
		expect(settled).toBe("settled");
		const replayed = await answered.result();
		expect(replayed.stopReason).toBe("stop");
		expect(sdk.create).toHaveBeenCalledTimes(2);
		expect(String(secondSend.mock.calls[0]?.[0])).toContain("read the notes");
		await expect(parked).rejects.toThrow("Grok Build agent was disposed.");
	});

	it("answers an empty-argument call for a schema with required fields without delivering it", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "grep",
				description: "Search file contents",
				inputSchema: {
					type: "object",
					properties: { pattern: { type: "string" } },
					required: ["pattern"],
				},
			},
		]);
		let toolResult: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							grep?: {
								execute: (
									args: Record<string, unknown>,
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.grep?.execute;
				if (!execute) throw new Error("expected a grep custom tool");
				toolResult = execute({}, { toolCallId: "call-empty" });
				return {
					wait: () =>
						toolResult?.then(
							(result) => ({
								status: "finished" as const,
								result: `saw ${JSON.stringify(result)}`,
							}),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "search the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: expect.stringContaining("saw") }]);
		const result = await toolResult;
		expect(result).toMatchObject({ isError: true });
		const body = JSON.stringify(result);
		expect(body).toContain("pattern");
		expect(body).toContain("inside the arguments object");
	});

	it("parks an empty-argument call when the schema has no required fields", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "echo",
				description: "Echo a label",
				inputSchema: { type: "object", properties: { label: { type: "string" } } },
			},
		]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: Record<string, unknown>,
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				execute({}, { toolCallId: "call-free" });
				return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "echo", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-free",
			name: "echo",
			arguments: {},
		});
	});

	it("answers a call that carries fields but misses a required one without delivering it", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "grep",
				description: "Search file contents",
				inputSchema: {
					type: "object",
					properties: { pattern: { type: "string" }, path: { type: "string" } },
					required: ["pattern"],
				},
			},
		]);
		let toolResult: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							grep?: {
								execute: (
									args: Record<string, unknown>,
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.grep?.execute;
				if (!execute) throw new Error("expected a grep custom tool");
				toolResult = execute({ path: "." }, { toolCallId: "call-partial" });
				return {
					wait: () =>
						toolResult?.then(
							(result) => ({
								status: "finished" as const,
								result: `saw ${JSON.stringify(result)}`,
							}),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "search", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: expect.stringContaining("saw") }]);
		const result = await toolResult;
		expect(result).toMatchObject({ isError: true });
		expect(JSON.stringify(result)).toContain(
			"The grep tool call is missing required parameter: pattern. Call it again with every required parameter inside the arguments object.",
		);
	});

	it("keeps a parked call answering a redelivery that arrives with empty arguments", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "grep",
				description: "Search file contents",
				inputSchema: {
					type: "object",
					properties: { pattern: { type: "string" } },
					required: ["pattern"],
				},
			},
		]);
		let first: Promise<unknown> | undefined;
		let retried: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							grep?: {
								execute: (
									args: Record<string, unknown>,
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.grep?.execute;
				if (!execute) throw new Error("expected a grep custom tool");
				first = execute({ pattern: "x" }, { toolCallId: "call-1" });
				retried = execute({}, { toolCallId: "call-1" });
				return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "search", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-1",
			name: "grep",
			arguments: { pattern: "x" },
		});
		expect(retried).toBe(first);
	});

	it("delivers a valid sibling call without waiting out the stall when its sibling is rejected", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "grep",
				description: "Search file contents",
				inputSchema: {
					type: "object",
					properties: { pattern: { type: "string" } },
					required: ["pattern"],
				},
			},
		]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; callCount?: number } }) => void;
					local?: {
						customTools?: {
							grep?: {
								execute: (
									args: Record<string, unknown>,
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.grep?.execute;
				if (!execute) throw new Error("expected a grep custom tool");
				options.onDelta?.({ update: { type: "step-started" } });
				execute({ pattern: "x" }, { toolCallId: "call-good" });
				execute({}, { toolCallId: "call-bad" });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
			},
		);
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "search", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-good",
			name: "grep",
			arguments: { pattern: "x" },
		});
		expect(message.content).not.toContainEqual(expect.objectContaining({ id: "call-bad" }));
	});

	it("delivers a valid sibling when the announced count arrives before the calls start", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "grep",
				description: "Search file contents",
				inputSchema: {
					type: "object",
					properties: { pattern: { type: "string" } },
					required: ["pattern"],
				},
			},
		]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; callCount?: number } }) => void;
					local?: {
						customTools?: {
							grep?: {
								execute: (
									args: Record<string, unknown>,
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.grep?.execute;
				if (!execute) throw new Error("expected a grep custom tool");
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				execute({ pattern: "x" }, { toolCallId: "call-good" });
				execute({}, { toolCallId: "call-bad" });
				return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
			},
		);
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "search", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-good",
			name: "grep",
			arguments: { pattern: "x" },
		});
	});

	it("keeps a sentence whole when tool calls start before its text arrives", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				const first = execute({ label: "first" }, { toolCallId: "call-1" });
				const second = execute({ label: "second" }, { toolCallId: "call-2" });
				setTimeout(() => {
					options.onDelta?.({ update: { type: "text-delta", text: "The pin" } });
					options.onDelta?.({
						update: { type: "text-delta", text: " is updated. Next I will run checks." },
					});
					options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				}, 10);
				return {
					wait: () =>
						Promise.all([first, second]).then(
							() => ({ status: "finished" as const, result: "done" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "update the pin", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toEqual([
			{ type: "text", text: "The pin is updated. Next I will run checks." },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "first" } },
			{ type: "toolCall", id: "call-2", name: "echo", arguments: { label: "second" } },
		]);
	});

	it("keeps the rest of a sentence on its tool message when that text arrives on the next turn", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const steer = vi.fn(async () => "complete_delivered" as const);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				options.onDelta?.({ update: { type: "text-delta", text: "until a tool turn sticks" } });
				setTimeout(() => {
					options.onDelta?.({
						update: {
							type: "text-delta",
							text: ", then put the fix back and run the same turn again.",
						},
					});
				}, 0);
				return {
					wait: () =>
						pending.then(
							() => ({ status: "finished" as const, result: "kept the run" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
					steer,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "run the old provider", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toEqual([
			{
				type: "text",
				text: "until a tool turn sticks, then put the fix back and run the same turn again.",
			},
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);

		const steered = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "run the old provider", timestamp: 1 },
				{
					role: "assistant",
					content: called.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "echo",
					content: [{ type: "text", text: "log" }],
					isError: false,
					timestamp: 3,
				},
				{
					role: "user",
					content: "pls do this in a rex split right window in this tab",
					timestamp: 4,
				},
			]),
			{ apiKey: "test-key" },
		).result();

		expect(steered.stopReason).toBe("stop");
		expect(steered.content).toEqual([{ type: "text", text: "kept the run" }]);
		expect(steer).toHaveBeenCalledWith("pls do this in a rex split right window in this tab");
	});

	it("holds a torn text tail off the tool message and prepends it to the next one", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				options.onDelta?.({
					update: { type: "text-delta", text: "The pin is set. Next I collect" },
				});
				return {
					wait: () =>
						pending.then(() => {
							options.onDelta?.({ update: { type: "text-delta", text: " the first cause." } });
							return { status: "finished" as const, result: "" };
						}),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toEqual([
			{ type: "text", text: "The pin is set. " },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);

		const continued = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "collect the causes", timestamp: 1 },
				{
					role: "assistant",
					content: called.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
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
		expect(continued.content).toEqual([{ type: "text", text: "Next I collect the first cause." }]);
	});

	it("holds a torn thinking tail off the tool message and prepends it to the next one", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				options.onDelta?.({
					update: { type: "thinking-delta", text: "I need the file. Let me read the first" },
				});
				return {
					wait: () =>
						pending.then(() => {
							options.onDelta?.({
								update: { type: "thinking-delta", text: " page of the report." },
							});
							return { status: "finished" as const, result: "" };
						}),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toEqual([
			{ type: "thinking", thinking: "I need the file. " },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);

		const continued = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "collect the causes", timestamp: 1 },
				{
					role: "assistant",
					content: called.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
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

	it("holds a torn thinking tail that ends on a mid-word apostrophe", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				options.onDelta?.({
					update: {
						type: "thinking-delta",
						text: "Wait — is killDirect inside bindChild? killGroup is defined inside bindChild (it'",
					},
				});
				return {
					wait: () =>
						pending.then(() => {
							options.onDelta?.({
								update: {
									type: "thinking-delta",
									text: "s a closure over child and killed). So it goes module-level.",
								},
							});
							return { status: "finished" as const, result: "" };
						}),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "place the helper", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toEqual([
			{ type: "thinking", thinking: "Wait — is killDirect inside bindChild? " },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);

		const continued = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "place the helper", timestamp: 1 },
				{
					role: "assistant",
					content: called.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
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
			{
				type: "thinking",
				thinking:
					"killGroup is defined inside bindChild (it's a closure over child and killed). So it goes module-level.",
			},
		]);
	});

	it("leaves a text tail that closes a quoted sentence on the tool message", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				options.onDelta?.({ update: { type: "text-delta", text: 'He said "Go."' } });
				return {
					wait: () => pending.then(() => ({ status: "finished" as const, result: "" })),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toEqual([
			{ type: "text", text: 'He said "Go."' },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);
	});

	it("leaves a sentence-final text tail on the tool message", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				options.onDelta?.({ update: { type: "text-delta", text: "The pin is set." } });
				return {
					wait: () => pending.then(() => ({ status: "finished" as const, result: "" })),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toEqual([
			{ type: "text", text: "The pin is set." },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);
	});

	it("leaves an over-long torn tail on the tool message", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const fragment = `Next ${"x".repeat(2100)}`;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				options.onDelta?.({ update: { type: "text-delta", text: `The pin is set. ${fragment}` } });
				return {
					wait: () => pending.then(() => ({ status: "finished" as const, result: "" })),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toEqual([
			{ type: "text", text: `The pin is set. ${fragment}` },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);
	});

	it("delivers the parked tool call when the announced count is never met", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		let toolResult: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; callCount?: number } }) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				toolResult = execute({ path: "README.org" }, { toolCallId: "call-short" });
				return {
					wait: () =>
						toolResult?.then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const pending = streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key", timeoutMs: 30_000 },
		).result();
		const called = await Promise.race([
			pending.then((message) => message),
			new Promise<"still-working">((resolve) => setTimeout(() => resolve("still-working"), 400)),
		]);

		expect(called).toMatchObject({
			stopReason: "toolUse",
			content: expect.arrayContaining([
				{
					type: "toolCall",
					id: "call-short",
					name: "read",
					arguments: { path: "README.org" },
				},
			]),
		});
	});

	it("settles a tool call that arrives after its step was delivered", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		let late: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; callCount?: number } }) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				const first = execute({ path: "README.org" }, { toolCallId: "call-short" });
				setTimeout(() => {
					late = execute({ path: "later.org" }, { toolCallId: "call-late" });
				}, 250);
				return {
					wait: () =>
						first.then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-short",
			name: "read",
			arguments: { path: "README.org" },
		});

		const settled = await Promise.race([
			new Promise<unknown>((resolve) => setTimeout(() => late?.then(resolve, resolve), 300)),
			new Promise<"still-parked">((resolve) => setTimeout(() => resolve("still-parked"), 800)),
		]);
		expect(settled).toEqual({
			content: [
				{ type: "text", text: "Grok Build tool call arrived after its step was delivered." },
			],
			isError: true,
		});
	});

	it("delivers a tool call that arrives before the model step completes", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		let second: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; callCount?: number; stepId?: number; stepDurationMs?: number };
					}) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				const first = execute({ path: "README.org" }, { toolCallId: "call-first" });
				setTimeout(() => {
					second = execute({ path: "later.org" }, { toolCallId: "call-second" });
					options.onDelta?.({ update: { type: "step-completed", stepId: 1, stepDurationMs: 250 } });
				}, 250);
				return {
					wait: () =>
						first.then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-first",
			name: "read",
			arguments: { path: "README.org" },
		});
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-second",
			name: "read",
			arguments: { path: "later.org" },
		});

		const settled = await Promise.race([
			second?.then(
				(value) => value,
				(error: unknown) => error,
			),
			new Promise<"still-parked">((resolve) => setTimeout(() => resolve("still-parked"), 50)),
		]);
		expect(settled).toBe("still-parked");
	});

	it("delivers the announced tool calls while the model step stays open", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				const first = execute({ path: "README.org" }, { toolCallId: "call-first" });
				const second = execute({ path: "later.org" }, { toolCallId: "call-second" });
				return {
					wait: () =>
						Promise.all([first, second]).then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const outcome = await Promise.race([
			streamGrokBuild(
				model,
				transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			)
				.result()
				.then((message) => ({ kind: "done" as const, message })),
			new Promise<{ kind: "working" }>((resolve) =>
				setTimeout(() => resolve({ kind: "working" }), 500),
			),
		]);
		expect(outcome.kind).toBe("done");
		if (outcome.kind !== "done") return;
		expect(outcome.message.stopReason).toBe("toolUse");
		expect(outcome.message.content).toContainEqual({
			type: "toolCall",
			id: "call-first",
			name: "read",
			arguments: { path: "README.org" },
		});
		expect(outcome.message.content).toContainEqual({
			type: "toolCall",
			id: "call-second",
			name: "read",
			arguments: { path: "later.org" },
		});
	});

	it("delivers an announced set when the model step opens after the calls park", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ path: "README.org" }, { toolCallId: "call-first" });
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				return {
					wait: () =>
						pending.then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const outcome = await Promise.race([
			streamGrokBuild(
				model,
				transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			)
				.result()
				.then((message) => ({ kind: "done" as const, message })),
			new Promise<{ kind: "working" }>((resolve) =>
				setTimeout(() => resolve({ kind: "working" }), 500),
			),
		]);
		expect(outcome.kind).toBe("done");
		if (outcome.kind !== "done") return;
		expect(outcome.message.stopReason).toBe("toolUse");
		expect(outcome.message.content).toContainEqual({
			type: "toolCall",
			id: "call-first",
			name: "read",
			arguments: { path: "README.org" },
		});
	});

	it("keeps a short tool set parked while the model step stays open", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				const first = execute({ path: "README.org" }, { toolCallId: "call-first" });
				return {
					wait: () =>
						first.then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const outcome = await Promise.race([
			streamGrokBuild(
				model,
				transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			)
				.result()
				.then(() => ({ kind: "done" as const })),
			new Promise<{ kind: "working" }>((resolve) =>
				setTimeout(() => resolve({ kind: "working" }), 300),
			),
		]);
		expect(outcome.kind).toBe("working");
	});

	it("delivers the parked call when the open step's other listed call never starts", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				const first = execute({ path: "README.org" }, { toolCallId: "call-first" });
				return {
					wait: () =>
						first.then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		let giveUp: ReturnType<typeof setTimeout> | undefined;
		const outcome = await Promise.race([
			streamGrokBuild(
				model,
				transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			)
				.result()
				.then((message) => ({ kind: "done" as const, message })),
			new Promise<{ kind: "working" }>((resolve) => {
				giveUp = setTimeout(() => resolve({ kind: "working" }), 9_000);
			}),
		]);
		if (giveUp !== undefined) clearTimeout(giveUp);

		expect(outcome.kind).toBe("done");
		if (outcome.kind !== "done") return;
		expect(outcome.message.stopReason).toBe("toolUse");
		expect(outcome.message.content).toContainEqual({
			type: "toolCall",
			id: "call-first",
			name: "read",
			arguments: { path: "README.org" },
		});
	}, 12_000);

	it("keeps a call that starts a few seconds into the open step on that message", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; callCount?: number; stepId?: number };
					}) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 2 } });
				const first = execute({ path: "README.org" }, { toolCallId: "call-first" });
				setTimeout(() => {
					void execute({ path: "later.org" }, { toolCallId: "call-second" });
				}, 3_500);
				return {
					wait: () =>
						first.then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-first",
			name: "read",
			arguments: { path: "README.org" },
		});
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-second",
			name: "read",
			arguments: { path: "later.org" },
		});
	}, 10_000);

	it("rejects a tool call that arrives after the model step completed", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		let late: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; callCount?: number; stepId?: number; stepDurationMs?: number };
					}) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				options.onDelta?.({ update: { type: "step-started", stepId: 1 } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const first = execute({ path: "README.org" }, { toolCallId: "call-first" });
				setTimeout(() => {
					options.onDelta?.({ update: { type: "step-completed", stepId: 1, stepDurationMs: 40 } });
					late = execute({ path: "later.org" }, { toolCallId: "call-late" });
				}, 40);
				return {
					wait: () =>
						first.then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-first",
			name: "read",
			arguments: { path: "README.org" },
		});
		expect(called.content).not.toContainEqual(expect.objectContaining({ id: "call-late" }));

		const settled = await Promise.race([
			new Promise<unknown>((resolve) => {
				const look = () => {
					if (!late) {
						setTimeout(look, 10);
						return;
					}
					late.then(resolve, resolve);
				};
				look();
			}),
			new Promise<"still-parked">((resolve) => setTimeout(() => resolve("still-parked"), 400)),
		]);
		expect(settled).toEqual({
			content: [
				{ type: "text", text: "Grok Build tool call arrived after its step was delivered." },
			],
			isError: true,
		});
	});

	it("sends a user message that arrives with a parked tool result", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		let toolResult: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				if (send.mock.calls.length > 1) {
					return {
						wait: async () => ({ status: "finished" as const, result: "steered" }),
						cancel: async () => undefined,
					};
				}
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				toolResult = execute({ path: "README.org" }, { toolCallId: "call-steer" });
				return {
					wait: () =>
						toolResult?.then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");
		await new Promise((resolve) => setTimeout(resolve, 0));

		const steered = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "read the notes", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-steer", name: "read", arguments: { path: "README.org" } },
					],
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-steer",
					toolName: "read",
					content: [{ type: "text", text: "notes body" }],
					isError: false,
					timestamp: 3,
				},
				{ role: "user", content: "stop and answer briefly", timestamp: 4 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(steered.stopReason).toBe("stop");
		expect(steered.errorMessage).toBeUndefined();
		expect(steered.content).toEqual([{ type: "text", text: "steered" }]);
		expect(sdk.create).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledTimes(2);
		expect(send.mock.calls[1]?.[0]).toBe("stop and answer briefly");
	});

	it("steers a user message into the parked run", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		let toolResult: Promise<unknown> | undefined;
		const steer = vi.fn(async () => "complete_delivered" as const);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				toolResult = execute({ path: "README.org" }, { toolCallId: "call-steer" });
				return {
					wait: () =>
						toolResult?.then(
							() => ({ status: "finished" as const, result: "kept the run" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
					steer,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");
		await new Promise((resolve) => setTimeout(resolve, 0));

		const steered = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "read the notes", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-steer", name: "read", arguments: { path: "README.org" } },
					],
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-steer",
					toolName: "read",
					content: [{ type: "text", text: "notes body" }],
					isError: false,
					timestamp: 3,
				},
				{ role: "user", content: "stop and answer briefly", timestamp: 4 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(steered.stopReason).toBe("stop");
		expect(steered.errorMessage).toBeUndefined();
		expect(steered.content).toEqual([{ type: "text", text: "kept the run" }]);
		expect(sdk.create).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledTimes(1);
		expect(steer).toHaveBeenCalledWith("stop and answer briefly");
	});

	it("finishes a steered turn when steer waits for the parked tool", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		let toolResult: Promise<unknown> | undefined;
		const steer = vi.fn(async () => {
			await toolResult;
			return "complete_delivered" as const;
		});
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				toolResult = execute({ path: "README.org" }, { toolCallId: "call-steer" });
				return {
					wait: () =>
						toolResult?.then(
							() => ({ status: "finished" as const, result: "kept the run" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
					steer,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");
		await new Promise((resolve) => setTimeout(resolve, 0));

		const outcome = await Promise.race([
			streamGrokBuild(
				model,
				transcript([
					{ role: "user", content: "read the notes", timestamp: 1 },
					{
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "call-steer",
								name: "read",
								arguments: { path: "README.org" },
							},
						],
						api: "grok-build-sdk",
						provider: "grok-build",
						model: model.id,
						usage: called.usage,
						stopReason: "toolUse",
						timestamp: 2,
					},
					{
						role: "toolResult",
						toolCallId: "call-steer",
						toolName: "read",
						content: [{ type: "text", text: "notes body" }],
						isError: false,
						timestamp: 3,
					},
					{ role: "user", content: "stop and answer briefly", timestamp: 4 },
				]),
				{ apiKey: "test-key" },
			)
				.result()
				.then((message) => ({ kind: "done" as const, message })),
			new Promise<{ kind: "hung" }>((resolve) => setTimeout(() => resolve({ kind: "hung" }), 500)),
		]);

		expect(outcome.kind).toBe("done");
		if (outcome.kind !== "done") return;
		expect(outcome.message.stopReason).toBe("stop");
		expect(outcome.message.errorMessage).toBeUndefined();
		expect(outcome.message.content).toEqual([{ type: "text", text: "kept the run" }]);
		expect(steer).toHaveBeenCalledWith("stop and answer briefly");
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("continues from a tool result when that tool call is requested again", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		let execute:
			| ((args: { path: string }, context: { toolCallId: string }) => Promise<unknown>)
			| undefined;
		let first: Promise<unknown> | undefined;
		let rejected = false;
		let finish: ((result: string) => void) | undefined;
		const finished = new Promise<{ status: "finished"; result: string }>((resolve) => {
			finish = (result) => resolve({ status: "finished", result });
		});
		const arm = (pending: Promise<unknown>) => {
			pending.then(
				(result) => finish?.(`saw ${String(result)}`),
				() => {
					rejected = true;
				},
			);
		};
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				first = execute({ path: "README.org" }, { toolCallId: "call-1" });
				arm(first);
				return {
					wait: () => finished,
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");
		expect(called.content.filter((block) => block.type === "toolCall")).toEqual([
			{
				type: "toolCall",
				id: "call-1",
				name: "read",
				arguments: { path: "README.org" },
			},
		]);
		if (!execute || !first) throw new Error("expected the read tool to be registered");
		const second = execute({ path: "README.org" }, { toolCallId: "call-1" });
		expect(second).toBe(first);
		arm(second);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(rejected).toBe(false);

		const continued = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "read the notes", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.org" } },
					],
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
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
			]),
			{ apiKey: "test-key" },
		).result();

		expect(continued.stopReason).toBe("stop");
		expect(continued.errorMessage).toBeUndefined();
		expect(continued.content).toEqual([{ type: "text", text: "saw notes body" }]);
	});

	it("renames Grok Build file_path to Pi path", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { file_path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				void execute({ file_path: "/tmp/extensions.md" }, { toolCallId: "call-path" }).catch(
					() => undefined,
				);
				return {
					wait: async () => ({ status: "finished" as const, result: "ok" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the docs", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-path",
			name: "read",
			arguments: { path: "/tmp/extensions.md" },
		});
	});

	it("renames Grok Build write contents to Pi content", async () => {
		setGrokBuildToolSource(() => [{ name: "write", description: "Create or overwrite files" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							write?: {
								execute: (
									args: { path: string; contents: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.write?.execute;
				if (!execute) throw new Error("expected a write custom tool");
				void execute(
					{ path: "/tmp/notes.md", contents: "hello" },
					{ toolCallId: "call-write" },
				).catch(() => undefined);
				return {
					wait: async () => ({ status: "finished" as const, result: "ok" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "write the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-write",
			name: "write",
			arguments: { path: "/tmp/notes.md", content: "hello" },
		});
	});

	it("keeps Pi write content when Grok Build also sends contents", async () => {
		setGrokBuildToolSource(() => [{ name: "write", description: "Create or overwrite files" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							write?: {
								execute: (
									args: { path: string; content: string; contents: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.write?.execute;
				if (!execute) throw new Error("expected a write custom tool");
				void execute(
					{ path: "/tmp/notes.md", content: "kept", contents: "dropped" },
					{ toolCallId: "call-both" },
				).catch(() => undefined);
				return {
					wait: async () => ({ status: "finished" as const, result: "ok" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "write the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-both",
			name: "write",
			arguments: { path: "/tmp/notes.md", content: "kept" },
		});
	});

	it("lifts a per-hunk edit path to the top level", async () => {
		setGrokBuildToolSource(() => [{ name: "edit", description: "Edit files" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							edit?: {
								execute: (
									args: { edits: { path: string; oldText: string; newText: string }[] },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.edit?.execute;
				if (!execute) throw new Error("expected an edit custom tool");
				void execute(
					{
						edits: [{ path: "/tmp/session.ts", oldText: "before", newText: "after" }],
					},
					{ toolCallId: "call-edit" },
				).catch(() => undefined);
				return {
					wait: async () => ({ status: "finished" as const, result: "ok" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "edit the session", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toContainEqual({
			type: "toolCall",
			id: "call-edit",
			name: "edit",
			arguments: {
				path: "/tmp/session.ts",
				edits: [{ oldText: "before", newText: "after" }],
			},
		});
	});

	it("delivers one edit per file when hunks name different paths", async () => {
		setGrokBuildToolSource(() => [{ name: "edit", description: "Edit files" }]);
		let toolResult: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							edit?: {
								execute: (
									args: { edits: { path: string; oldText: string; newText: string }[] },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.edit?.execute;
				if (!execute) throw new Error("expected an edit custom tool");
				toolResult = execute(
					{
						edits: [
							{ path: "/tmp/session.ts", oldText: "one", newText: "two" },
							{ path: "/tmp/session.ts", oldText: "three", newText: "four" },
							{ path: "/tmp/provider.test.ts", oldText: "five", newText: "six" },
						],
					},
					{ toolCallId: "call-edit" },
				);
				return {
					wait: () =>
						toolResult?.then(
							(result) => ({ status: "finished" as const, result: `saw ${String(result)}` }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "edit both files", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		const calls = called.content.filter((block) => block.type === "toolCall");
		expect(calls).toEqual([
			{
				type: "toolCall",
				id: "call-edit",
				name: "edit",
				arguments: {
					path: "/tmp/session.ts",
					edits: [
						{ oldText: "one", newText: "two" },
						{ oldText: "three", newText: "four" },
					],
				},
			},
			{
				type: "toolCall",
				id: "call-edit:1",
				name: "edit",
				arguments: {
					path: "/tmp/provider.test.ts",
					edits: [{ oldText: "five", newText: "six" }],
				},
			},
		]);

		const answered = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "edit both files", timestamp: 1 },
				{
					role: "assistant",
					content: calls,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-edit",
					toolName: "edit",
					content: [{ type: "text", text: "edited session.ts" }],
					isError: false,
					timestamp: 3,
				},
				{
					role: "toolResult",
					toolCallId: "call-edit:1",
					toolName: "edit",
					content: [{ type: "text", text: "edited provider.test.ts" }],
					isError: false,
					timestamp: 4,
				},
			]),
			{ apiKey: "test-key" },
		).result();

		expect(answered.stopReason).toBe("stop");
		expect(answered.content).toEqual([
			{
				type: "text",
				text: "saw edited session.ts\nedited provider.test.ts",
			},
		]);
	});

	it("rejects the parked tool and stops the run when Pi aborts", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		const controller = new AbortController();
		let toolResult: Promise<unknown> | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				if (!execute) throw new Error("expected a read custom tool");
				toolResult = execute({ path: "big.log" }, { toolCallId: "call-9" });
				return {
					wait: () =>
						toolResult?.then(
							() => ({ status: "finished" as const, result: "should-not-continue" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the log", timestamp: 1 }]),
			{ apiKey: "test-key", signal: controller.signal },
		).result();
		expect(called.stopReason).toBe("toolUse");
		controller.abort();
		await expect(toolResult).rejects.toThrow("Operation aborted");

		const stopped = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "read the log", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-9", name: "read", arguments: { path: "big.log" } },
					],
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-9",
					toolName: "read",
					content: [{ type: "text", text: "Operation aborted" }],
					isError: true,
					timestamp: 3,
				},
			]),
			{ apiKey: "test-key", signal: controller.signal },
		).result();
		expect(stopped.stopReason).toBe("aborted");
		expect(JSON.stringify(stopped.content)).not.toContain("should-not-continue");
	});

	it("continues the same thinking block after a completed segment", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; thinkingDurationMs?: number };
					}) => void;
				},
			) => {
				options.onDelta?.({
					update: { type: "thinking-delta", text: "It did not mention Grok Build project rules." },
				});
				options.onDelta?.({ update: { type: "thinking-completed", thinkingDurationMs: 12 } });
				options.onDelta?.({
					update: { type: "thinking-delta", text: "The user wants to understand." },
				});
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "why that sentence", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{
				type: "thinking",
				thinking: "It did not mention Grok Build project rules.The user wants to understand.",
			},
			{ type: "text", text: "done" },
		]);
	});

	it("appends thinking deltas that arrive before the segment completes", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				options.onDelta?.({
					update: { type: "thinking-delta", text: "It did not mention Grok Build project rules." },
				});
				options.onDelta?.({
					update: { type: "thinking-delta", text: " The next clause stays in this segment." },
				});
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "why that sentence", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.content).toEqual([
			{
				type: "thinking",
				thinking:
					"It did not mention Grok Build project rules. The next clause stays in this segment.",
			},
			{ type: "text", text: "done" },
		]);
	});

	it("keeps a stalled step that resumes with thinking before its tool calls", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const cancel = vi.fn(async () => undefined);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "thinking-delta", text: "plan thinking." } });
				options.onDelta?.({ update: { type: "text-delta", text: "Here is the plan." } });
				// A stalled stream resumed with thinking while the step was still
				// working toward its tool calls.
				options.onDelta?.({ update: { type: "thinking-delta", text: " the exact edit." } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				return {
					wait: () =>
						pending.then(
							() => ({ status: "finished" as const, result: "done" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "fix it", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "plan thinking. the exact edit." },
			{ type: "text", text: "Here is the plan." },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);
		expect(cancel).toHaveBeenCalledTimes(0);
	});

	it("returns trailing thinking when the run finishes after the answer", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "thinking-delta", text: "first thinking." } });
				options.onDelta?.({ update: { type: "text-delta", text: "draft one" } });
				options.onDelta?.({ update: { type: "thinking-delta", text: " trailing thinking." } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "answer once", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "first thinking. trailing thinking." },
			{ type: "text", text: "draft one" },
		]);
	});

	it("keeps the thinking that follows the answer across a step boundary", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "thinking-delta", text: "plan thinking." } });
				options.onDelta?.({ update: { type: "text-delta", text: "Here is the plan." } });
				options.onDelta?.({ update: { type: "thinking-delta", text: " more thinking." } });
				options.onDelta?.({ update: { type: "step-completed" } });
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "text-delta", text: "The answer." } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "answer twice", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "plan thinking. more thinking." },
			{ type: "text", text: "Here is the plan. The answer." },
		]);
	});

	it("keeps the thinking that follows the answer when the turn ends", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "thinking-delta", text: "plan thinking." } });
				options.onDelta?.({ update: { type: "text-delta", text: "Here is the plan." } });
				options.onDelta?.({ update: { type: "thinking-delta", text: " more thinking." } });
				options.onDelta?.({ update: { type: "turn-ended" } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "answer once", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "plan thinking. more thinking." },
			{ type: "text", text: "Here is the plan." },
		]);
	});

	it("appends the text that follows an empty tool listing after the answer", async () => {
		const cancel = vi.fn(async () => undefined);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number };
					}) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "text-delta", text: "draft one" } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "rewrite" } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 0 } });
				options.onDelta?.({ update: { type: "text-delta", text: "draft two" } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "answer once", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "text", text: "draft onedraft two" },
			{ type: "thinking", thinking: "rewrite" },
		]);
		expect(cancel).toHaveBeenCalledTimes(0);
	});

	it("appends the text that follows a repeated step start after the answer", async () => {
		const cancel = vi.fn(async () => undefined);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "text-delta", text: "draft one" } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "rewrite" } });
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "text-delta", text: "draft two" } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "answer once", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "text", text: "draft onedraft two" },
			{ type: "thinking", thinking: "rewrite" },
		]);
		expect(cancel).toHaveBeenCalledTimes(0);
	});

	it("keeps same-step thinking and text after the answer as one message", async () => {
		const cancel = vi.fn(async () => undefined);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "thinking-delta", text: "first thinking" } });
				options.onDelta?.({ update: { type: "text-delta", text: "draft one" } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "second thinking" } });
				options.onDelta?.({ update: { type: "text-delta", text: "draft two" } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "answer once", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "first thinkingsecond thinking" },
			{ type: "text", text: "draft onedraft two" },
		]);
		expect(cancel).toHaveBeenCalledTimes(0);
	});

	it("keeps both same-step drafts on one message and the next turn clean", async () => {
		const cancel = vi.fn(async () => undefined);
		let sendCount = 0;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				sendCount += 1;
				if (sendCount === 1) {
					options.onDelta?.({ update: { type: "text-delta", text: "draft one" } });
					options.onDelta?.({ update: { type: "thinking-delta", text: "rewrite" } });
					options.onDelta?.({ update: { type: "text-delta", text: "draft two" } });
				} else {
					options.onDelta?.({ update: { type: "text-delta", text: "clean answer" } });
				}
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel,
				};
			},
		);
		finishedAgent(send);

		const first = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "answer once", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(first.stopReason).toBe("stop");
		expect(first.content).toEqual([
			{ type: "text", text: "draft onedraft two" },
			{ type: "thinking", thinking: "rewrite" },
		]);

		const second = await streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "answer once", timestamp: 1 },
				assistant("draft onedraft two"),
				{ role: "user", content: "next turn", timestamp: 2 },
			]),
			{ apiKey: "test-key" },
		).result();

		expect(second.stopReason).toBe("stop");
		expect(second.content).toEqual([{ type: "text", text: "clean answer" }]);
	});

	it("keeps thinking after text while a tool set is still announced", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "text-delta", text: "Checking." } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "mid thinking" } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				return {
					wait: () =>
						pending.then(
							() => ({ status: "finished" as const, result: "done" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "check it", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toEqual([
			{ type: "text", text: "Checking." },
			{ type: "thinking", thinking: "mid thinking" },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);
	});

	it("keeps one answer when Grok Build continues the run after the turn ended", async () => {
		const cancel = vi.fn(async () => undefined);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "text-delta", text: "draft one" } });
				options.onDelta?.({ update: { type: "turn-ended" } });
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "rewrite" } });
				options.onDelta?.({ update: { type: "text-delta", text: "draft two" } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "answer once", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "draft one" }]);
		expect(cancel).toHaveBeenCalledTimes(0);
		await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
	});

	it("fails a turn that Grok Build restarts after ending it without a reply", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "thinking-delta", text: "first thinking" } });
				options.onDelta?.({ update: { type: "thinking-completed" } });
				options.onDelta?.({ update: { type: "turn-ended" } });
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "rewrite" } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: vi.fn(async () => undefined),
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "answer once", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("ended its turn without a reply");
	});

	it("keeps a preamble and its continuation when the step never ended the turn", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number };
					}) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "text-delta", text: "I will read the files first." } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				options.onDelta?.({ update: { type: "step-completed" } });
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "now the answer" } });
				options.onDelta?.({ update: { type: "text-delta", text: "The real answer." } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "explain it", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "text", text: "I will read the files first. The real answer." },
			{ type: "thinking", thinking: "now the answer" },
		]);
	});

	it("separates the generations a host-finished step boundary tears apart", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				// Two steps whose announced call Grok Build finishes itself: nothing
				// parks, the sink stays open across the boundary, and each step
				// streams its own thinking and answer generation.
				for (const attempt of ["first", "second"]) {
					options.onDelta?.({ update: { type: "step-started" } });
					options.onDelta?.({
						update: { type: "thinking-delta", text: `Plan of the ${attempt} attempt.` },
					});
					options.onDelta?.({ update: { type: "text-delta", text: `The ${attempt} preamble.` } });
					options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
					options.onDelta?.({ update: { type: "step-completed" } });
				}
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({
					update: { type: "thinking-delta", text: "Plan of the third attempt." },
				});
				options.onDelta?.({ update: { type: "text-delta", text: "The third preamble." } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				return {
					wait: () =>
						pending.then(
							() => ({ status: "finished" as const, result: "" }),
							() => ({ status: "cancelled" as const }),
						),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "explain it", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(called.stopReason).toBe("toolUse");
		expect(called.content).toEqual([
			{
				type: "thinking",
				thinking:
					"Plan of the first attempt. Plan of the second attempt. Plan of the third attempt.",
			},
			{ type: "text", text: "The first preamble. The second preamble. The third preamble." },
			{ type: "toolCall", id: "call-1", name: "echo", arguments: { label: "run" } },
		]);
	});

	it("keeps CJK generations glued after an ideographic terminal", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "第一步完成。" } });
				options.onDelta?.({ update: { type: "text-delta", text: "看起来是这样。" } });
				options.onDelta?.({ update: { type: "step-completed" } });
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "第二步开始。" } });
				options.onDelta?.({ update: { type: "text-delta", text: "我会读文件。" } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "explain it", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "第一步完成。第二步开始。" },
			{ type: "text", text: "看起来是这样。我会读文件。" },
		]);
	});

	it("keeps a same-generation resume glued across a repeated step start", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "text-delta", text: "It costs 3." } });
				// The stream stalled and the SDK re-sent step-started inside the
				// same open step; the same generation resumes mid-number.
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "text-delta", text: "5 in total." } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "price it", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "It costs 3.5 in total." }]);
	});

	it("keeps a mid-stream first step start glued", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
				},
			) => {
				// Text streams before any step-started arrives, then the first
				// step-started lands mid-generation.
				options.onDelta?.({ update: { type: "text-delta", text: "The total is 3." } });
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "text-delta", text: "5 exactly." } });
				return {
					wait: async () => ({ status: "finished" as const, result: "done" }),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "price it", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "The total is 3.5 exactly." }]);
	});

	it("separates a new generation after a held fragment completed while held", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number };
					}) => void;
					local?: {
						customTools?: {
							echo?: {
								execute: (
									args: { label: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.echo?.execute;
				if (!execute) throw new Error("expected an echo custom tool");
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({
					update: { type: "text-delta", text: "The pin is set. Next I collect" },
				});
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				const pending = execute({ label: "run" }, { toolCallId: "call-1" });
				// The flush tears "Next I collect" into the held buffer; this late
				// delta completes the sentence while it is held.
				await new Promise((resolve) => setTimeout(resolve, 150));
				options.onDelta?.({ update: { type: "text-delta", text: " the first cause." } });
				return {
					wait: () =>
						pending.then(() => {
							// The SDK ends the tool-carrying model call, then the next
							// model call starts and streams a new sentence.
							options.onDelta?.({ update: { type: "step-completed" } });
							options.onDelta?.({ update: { type: "step-started" } });
							options.onDelta?.({ update: { type: "text-delta", text: "I'll inspect." } });
							return { status: "finished" as const, result: "" };
						}),
					cancel: async () => undefined,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		const continued = await streamGrokBuild(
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

		expect(called.stopReason).toBe("toolUse");
		expect(continued.stopReason).toBe("stop");
		expect(continued.content).toEqual([
			{ type: "text", text: "Next I collect the first cause. I'll inspect." },
		]);
	});

	it("fails a resumed turn when Grok Build rewrites without ever streaming a reply", async () => {
		setGrokBuildToolSource(() => [{ name: "read", description: "Read file contents" }]);
		const cancel = vi.fn(async () => undefined);
		let execute:
			| ((args: { path: string }, context: { toolCallId: string }) => Promise<unknown>)
			| undefined;
		let onDelta: ((event: { update: { type: string; text?: string } }) => void) | undefined;
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				execute = options.local?.customTools?.read?.execute;
				onDelta = options.onDelta;
				if (!execute) throw new Error("expected a read custom tool");
				void execute({ path: "README.org" }, { toolCallId: "call-1" });
				return {
					wait: () => new Promise<never>(() => undefined),
					cancel,
				};
			},
		);
		finishedAgent(send);

		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");
		expect(called.content.filter((block) => block.type === "toolCall")).toEqual([
			{
				type: "toolCall",
				id: "call-1",
				name: "read",
				arguments: { path: "README.org" },
			},
		]);

		const resumed = streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "read the notes", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.org" } },
					],
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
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
			]),
			{ apiKey: "test-key" },
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		if (!onDelta) throw new Error("expected delta delivery");
		onDelta({ update: { type: "thinking-delta", text: "I malformed the call. Let me retry." } });
		onDelta({ update: { type: "thinking-completed" } });
		onDelta({ update: { type: "turn-ended" } });
		onDelta({ update: { type: "step-started" } });
		onDelta({ update: { type: "thinking-delta", text: "Now let me consolidate." } });

		const settled = await Promise.race([
			resumed.result().then(
				() => "settled",
				() => "settled",
			),
			new Promise((resolve) => {
				setTimeout(() => resolve("pending"), 250);
			}),
		]);
		expect(settled).toBe("settled");
		const message = await resumed.result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe(
			"Grok Build server error: the model ended its turn without a reply and started rewriting it; the run was cancelled so the session can retry.",
		);
		expect(isRetryableAssistantError(message)).toBe(true);
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "I malformed the call. Let me retry." },
		]);
		await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
	});

	it("keeps the streamed answer when the turn ends with an unfulfilled tool set", async () => {
		const cancel = vi.fn(async () => undefined);
		const send = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: {
						update: { type: string; text?: string; callCount?: number };
					}) => void;
				},
			) => {
				options.onDelta?.({ update: { type: "text-delta", text: "I will read the files first." } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
				options.onDelta?.({ update: { type: "turn-ended" } });
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "thinking-delta", text: "rewrite" } });
				return {
					wait: () => new Promise<never>(() => undefined),
					cancel,
				};
			},
		);
		finishedAgent(send);

		const raced = streamGrokBuild(
			model,
			transcript([{ role: "user", content: "explain it", timestamp: 1 }]),
			{ apiKey: "test-key" },
		);
		const settled = await Promise.race([
			raced.result().then(
				() => "settled",
				() => "settled",
			),
			new Promise((resolve) => {
				setTimeout(() => resolve("pending"), 250);
			}),
		]);
		expect(settled).toBe("settled");
		const message = await raced.result();
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "I will read the files first." }]);
		await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
	});

	it("replays on a fresh run instead of resuming one that ended its turn mid-tool", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "read",
				description: "Read file contents",
				inputSchema: { type: "object", properties: { path: { type: "string" } } },
			},
		]);
		let parked: Promise<unknown> | undefined;
		let stormDelta: ((update: { type: string; text?: string }) => void) | undefined;
		const stormCancel = vi.fn(async () => undefined);
		const stormSend = vi.fn(
			async (
				_text: string,
				options: {
					onDelta?: (event: { update: { type: string; text?: string } }) => void;
					local?: {
						customTools?: {
							read?: {
								execute: (
									args: { path: string },
									context: { toolCallId: string },
								) => Promise<unknown>;
							};
						};
					};
				},
			) => {
				const execute = options.local?.customTools?.read?.execute;
				stormDelta = (update) => options.onDelta?.({ update });
				if (!execute) throw new Error("expected a read custom tool");
				parked = execute({ path: "README.org" }, { toolCallId: "call-1" });
				return {
					wait: () => new Promise<never>(() => undefined),
					cancel: stormCancel,
				};
			},
		);
		const freshSend = vi.fn(async (text: string) => ({
			wait: async () => ({ status: "finished" as const, result: "clean reply" }),
			cancel: async () => undefined,
		}));
		const noUsage = async () => ({
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
			},
			runs: [],
		});
		sdk.create
			.mockResolvedValueOnce({
				send: stormSend,
				getUsage: noUsage,
				[Symbol.asyncDispose]: async () => undefined,
			})
			.mockResolvedValueOnce({
				send: freshSend,
				getUsage: noUsage,
				[Symbol.asyncDispose]: async () => undefined,
			});
		const called = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "read the notes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(called.stopReason).toBe("toolUse");

		// The sink is closed while the tool runs. Grok Build ends the turn and
		// restarts it on its own, so two generations now stream together.
		stormDelta?.({ type: "turn-ended" });
		stormDelta?.({ type: "step-started" });

		const resumed = streamGrokBuild(
			model,
			transcript([
				{ role: "user", content: "read the notes", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.org" } },
					],
					api: "grok-build-sdk",
					provider: "grok-build",
					model: model.id,
					usage: called.usage,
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
			]),
			{ apiKey: "test-key" },
		);
		// Both generations of the restarted call stream through the same run.
		stormDelta?.({ type: "thinking-delta", text: "The held buffers" });
		stormDelta?.({ type: "thinking-delta", text: "atos frames need" });
		stormDelta?.({ type: "thinking-delta", text: " hold the mid-flight thinking." });
		stormDelta?.({ type: "thinking-delta", text: " the load address first." });
		await new Promise((resolve) => setTimeout(resolve, 20));
		// The storm restarts again, this time while the resumed sink is open.
		stormDelta?.({ type: "turn-ended" });
		stormDelta?.({ type: "thinking-delta", text: "rewrite" });

		const settled = await Promise.race([
			resumed.result().then(() => "settled"),
			new Promise((resolve) => setTimeout(() => resolve("pending"), 250)),
		]);
		expect(settled).toBe("settled");
		const message = await resumed.result();
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "clean reply" }]);
		expect(sdk.create).toHaveBeenCalledTimes(2);
		expect(String(freshSend.mock.calls[0]?.[0])).toContain("read the notes");
		await vi.waitFor(() => expect(stormCancel).toHaveBeenCalledTimes(1));
		await expect(parked).rejects.toThrow(
			"Grok Build server error: the model ended its turn while a tool was running and started rewriting it; the run was cancelled so the session can retry.",
		);
	});

	it("writes a turn trace while PI_GROK_BUILD_TURN_TRACE is set", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cursor-turn-trace-live-"));
		const file = join(dir, "trace.jsonl");
		process.env.PI_GROK_BUILD_TURN_TRACE = "1";
		process.env.PI_GROK_BUILD_TURN_TRACE_FILE = file;
		try {
			const send = vi.fn(
				async (
					_text: string,
					options: { onDelta?: (event: { update: { type: string; text?: string } }) => void },
				) => {
					options.onDelta?.({ update: { type: "step-started" } });
					options.onDelta?.({ update: { type: "thinking-delta", text: "a" } });
					options.onDelta?.({ update: { type: "thinking-delta", text: "b" } });
					options.onDelta?.({ update: { type: "text-delta", text: "answer." } });
					options.onDelta?.({ update: { type: "thinking-delta", text: "c" } });
					// A repeated start inside the open step must not disarm the marker.
					options.onDelta?.({ update: { type: "step-started" } });
					options.onDelta?.({ update: { type: "text-delta", text: " more." } });
					return {
						wait: async () => ({ status: "finished" as const, result: "ok" }),
						cancel: async () => undefined,
					};
				},
			);
			finishedAgent(send);
			const message = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "hello", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result();
			expect(message.stopReason).toBe("stop");
			await vi.waitFor(async () => {
				const written = (await readFile(file, "utf8"))
					.trim()
					.split("\n")
					.map(
						(line) =>
							JSON.parse(line) as {
								event: string;
								phase?: string;
								count?: number;
								prefix?: string;
							},
					);
				expect(written.map((line) => line.event)).toEqual(
					expect.arrayContaining([
						"open",
						"send-start",
						"send-end",
						"wait-start",
						"wait-end",
						"close",
					]),
				);
				expect(
					written.find((line) => line.event === "delta" && line.phase === "end"),
				).toMatchObject({ count: 2 });
				expect(written.filter((line) => line.event === "interleave")).toHaveLength(1);
				expect(written.find((line) => line.event === "interleave-text")).toMatchObject({
					prefix: " more.",
				});
			});
		} finally {
			delete process.env.PI_GROK_BUILD_TURN_TRACE;
			delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
			await rm(dir, { recursive: true, force: true });
		}
	});
});
