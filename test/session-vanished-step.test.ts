import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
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

type DeltaOptions = {
	onDelta?: (event: {
		update: {
			type: string;
			text?: string;
			callId?: string;
			callCount?: number;
			toolCall?: { type: string; args?: Record<string, unknown>; result?: unknown };
		};
	}) => void;
	local?: {
		customTools?: {
			echo?: {
				execute: (args: { label: string }, context: { toolCallId?: string }) => Promise<unknown>;
			};
		};
	};
};

// The SDK can start and complete a tool call without ever running it through
// this session's executor, which leaves the sink open with no delivery that
// can ever close it. Such a turn used to ride the ten-minute deadline.
describe("a tool call the SDK finishes without this session's executor", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildToolSource(() => []);
		setGrokBuildTurnDeadlineMs(1_500);
		await resetGrokBuildSession();
	});
	afterEach(() => {
		setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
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

	it("writes no dump while the trace is off", async () => {
		const dumpDir = join(tmpdir(), "pi-grok-build-vanished-call");
		const before = new Set(await readdir(dumpDir).catch(() => [] as string[]));
		delete process.env.PI_GROK_BUILD_TURN_TRACE;
		delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
		try {
			const send = vi.fn(async (_text: string, options: DeltaOptions) => {
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({
					update: {
						type: "tool-call-started",
						callId: "call-1",
						toolCall: { type: "read", args: { path: "/tmp/llms.txt" } },
					},
				});
				options.onDelta?.({
					update: {
						type: "tool-call-completed",
						callId: "call-1",
						toolCall: { type: "read", args: { path: "/tmp/llms.txt" } },
					},
				});
				options.onDelta?.({ update: { type: "step-completed" } });
				return {
					wait: () => new Promise<never>(() => undefined),
					cancel: async () => undefined,
				};
			});
			finishedAgent(send);

			const message = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result();

			// The turn still fails, but the dump stays away: with the trace off
			// no vanished-step line exists to name the file.
			expect(message.stopReason).toBe("error");
			const after = await readdir(dumpDir).catch(() => [] as string[]);
			expect(after.filter((name) => !before.has(name))).toEqual([]);
		} finally {
			delete process.env.PI_GROK_BUILD_TURN_TRACE;
			delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
		}
	});

	it("lets the run answer when a completed update with a result arrives for a call whose started frame never did", async () => {
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({
				update: {
					type: "tool-call-completed",
					callId: "call-1",
					toolCall: {
						type: "read",
						args: { path: "/tmp/llms.txt" },
						result: { status: "error", error: { message: "Tool execution error" } },
					},
				},
			});
			options.onDelta?.({ update: { type: "step-completed" } });
			// The backend already told the model the call failed, so the run
			// goes on and answers instead of retrying.
			options.onDelta?.({ update: { type: "text-delta", text: "The file is fine." } });
			options.onDelta?.({ update: { type: "turn-ended" } });
			return {
				wait: async () => ({ status: "finished" as const, result: "" }),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		// The backend finished the call itself, so the run continues without
		// Pi and its answer is kept instead of failing the turn.
		expect(Date.now() - startedAt).toBeLessThan(1_200);
		expect(message.stopReason).toBe("stop");
		expect(message.errorMessage).toBeUndefined();
		const text = (message.content ?? [])
			.filter((block) => block.type === "text")
			.map((block) => (block as { text: string }).text)
			.join("");
		expect(text).toContain("The file is fine.");
	});

	it("delivers the model's in-run retry after the backend finished a call itself", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			const execute = options.local?.customTools?.echo?.execute;
			if (!execute) throw new Error("expected an echo custom tool");
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
			options.onDelta?.({
				update: {
					type: "tool-call-completed",
					callId: "call-1",
					toolCall: {
						type: "mcp",
						args: { providerIdentifier: "custom-user-tools", toolName: "echo", args: {} },
						result: { status: "error", error: { message: "Tool execution error" } },
					},
				},
			});
			options.onDelta?.({ update: { type: "step-completed" } });
			// The model sees the server-side error and retries inside the run.
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			options.onDelta?.({ update: { type: "tool-call-started", callId: "call-2" } });
			const pending = execute({ label: "retry" }, { toolCallId: "call-2" });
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

		const startedAt = Date.now();
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(Date.now() - startedAt).toBeLessThan(1_200);
		expect(message.stopReason).toBe("toolUse");
		expect(message.errorMessage).toBeUndefined();
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-2",
			name: "echo",
			arguments: { label: "retry" },
		});
	});

	it("still fails the turn when one vanished call has no server-side result", async () => {
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
			options.onDelta?.({
				update: {
					type: "tool-call-completed",
					callId: "call-1",
					toolCall: {
						type: "mcp",
						args: { providerIdentifier: "custom-user-tools", toolName: "echo", args: {} },
						result: { status: "error", error: { message: "Tool execution error" } },
					},
				},
			});
			// A second call the backend started but never answered: the run can
			// be waiting on a delivery that never comes.
			options.onDelta?.({ update: { type: "tool-call-started", callId: "call-2" } });
			options.onDelta?.({ update: { type: "step-completed" } });
			return {
				wait: () => new Promise<never>(() => undefined),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(Date.now() - startedAt).toBeLessThan(1_200);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("Pi never received");
		expect(isRetryableAssistantError(message)).toBe(true);
	});
	it("fails the turn when a step completes over an unexecuted call, even after streaming text", async () => {
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			options.onDelta?.({ update: { type: "text-delta", text: "I will check the file." } });
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
			options.onDelta?.({ update: { type: "tool-call-completed", callId: "call-1" } });
			options.onDelta?.({ update: { type: "step-completed" } });
			return {
				wait: () => new Promise<never>(() => undefined),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(Date.now() - startedAt).toBeLessThan(1_200);
		// The streamed text is a preamble the vanished call never fulfilled, and
		// the rewrite that follows can concatenate a second generation onto it,
		// so the turn fails instead of keeping it as a finished answer.
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("Pi never received");
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it("fails a turn that streamed no live text when a step completes over an unexecuted call", async () => {
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "thinking-delta", text: "I will check the file." } });
			options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
			options.onDelta?.({ update: { type: "tool-call-completed", callId: "call-1" } });
			options.onDelta?.({ update: { type: "step-completed" } });
			return {
				wait: () => new Promise<never>(() => undefined),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const startedAt = Date.now();
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(Date.now() - startedAt).toBeLessThan(1_200);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("Pi never received");
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it("does not cut a call whose completion arrives before its execute", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			const execute = options.local?.customTools?.echo?.execute;
			if (!execute) throw new Error("expected an echo custom tool");
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
			options.onDelta?.({ update: { type: "tool-call-completed", callId: "call-1" } });
			const pending = execute({ label: "run" }, { toolCallId: "call-1" });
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

		const startedAt = Date.now();
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(Date.now() - startedAt).toBeLessThan(1_200);
		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-1",
			name: "echo",
			arguments: { label: "run" },
		});
	});

	it("stands the check down for a delivery without a call id", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			const execute = options.local?.customTools?.echo?.execute;
			if (!execute) throw new Error("expected an echo custom tool");
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
			options.onDelta?.({ update: { type: "tool-call-completed", callId: "call-1" } });
			const pending = execute({ label: "run" }, {});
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

		const startedAt = Date.now();
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(Date.now() - startedAt).toBeLessThan(1_200);
		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual(
			expect.objectContaining({ type: "toolCall", name: "echo" }),
		);
	});

	it("traces and dumps a call the backend finished itself, and keeps the run's answer", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cursor-vanished-dump-"));
		const file = join(dir, "trace.jsonl");
		process.env.PI_GROK_BUILD_TURN_TRACE = "1";
		process.env.PI_GROK_BUILD_TURN_TRACE_FILE = file;
		let dumpFile: string | undefined;
		try {
			const send = vi.fn(async (_text: string, options: DeltaOptions) => {
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({
					update: {
						type: "tool-call-started",
						callId: "call-1",
						toolCall: {
							type: "read",
							args: { path: "/tmp/llms.txt", note: "api key test-key inline" },
						},
					},
				});
				options.onDelta?.({
					update: {
						type: "tool-call-completed",
						callId: "call-1",
						toolCall: {
							type: "read",
							args: { path: "/tmp/llms.txt" },
							result: { content: [{ type: "text", text: "heading" }] },
						},
					},
				});
				options.onDelta?.({ update: { type: "step-completed" } });
				options.onDelta?.({ update: { type: "text-delta", text: "The file is fine." } });
				options.onDelta?.({ update: { type: "turn-ended" } });
				return {
					wait: async () => ({ status: "finished" as const, result: "" }),
					cancel: async () => undefined,
				};
			});
			finishedAgent(send);

			const message = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result();

			expect(message.stopReason).toBe("stop");
			const vanished = await vi.waitFor(async () => {
				const written = (await readFile(file, "utf8"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as Record<string, unknown>);
				const line = written.find((entry) => entry.event === "vanished-step");
				expect(line).toBeDefined();
				return line as {
					callId: string;
					tool: string;
					hasResult: boolean;
					recovered?: boolean;
					dump: string;
				};
			});
			expect(vanished.callId).toBe("call-1");
			expect(vanished.tool).toBe("read");
			expect(vanished.hasResult).toBe(true);
			expect(vanished.recovered).toBe(true);
			dumpFile = vanished.dump;
			const dump = JSON.parse(await readFile(vanished.dump, "utf8")) as {
				callId: string;
				startedToolCall: { type: string };
				completedToolCall: { type: string; result: unknown };
			};
			expect(dump.callId).toBe("call-1");
			expect(dump.startedToolCall.type).toBe("read");
			expect(dump.completedToolCall.type).toBe("read");
			expect(dump.completedToolCall.result).toBeDefined();
			// The dump is scrubbed: the API key never lands in the file.
			const dumpText = await readFile(vanished.dump, "utf8");
			expect(dumpText).toContain("[redacted]");
			expect(dumpText).not.toContain("test-key");
		} finally {
			delete process.env.PI_GROK_BUILD_TURN_TRACE;
			delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
			await rm(dir, { recursive: true, force: true });
			if (dumpFile) await rm(dumpFile, { force: true });
		}
	});
	it("does not re-report a recovered call at a later step-completed", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cursor-vanished-dump-"));
		const file = join(dir, "trace.jsonl");
		process.env.PI_GROK_BUILD_TURN_TRACE = "1";
		process.env.PI_GROK_BUILD_TURN_TRACE_FILE = file;
		const dumps: string[] = [];
		try {
			const send = vi.fn(async (_text: string, options: DeltaOptions) => {
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
				options.onDelta?.({
					update: {
						type: "tool-call-completed",
						callId: "call-1",
						toolCall: {
							type: "mcp",
							args: { providerIdentifier: "custom-user-tools", toolName: "echo", args: {} },
							result: { status: "error", error: { message: "Tool execution error" } },
						},
					},
				});
				options.onDelta?.({ update: { type: "step-completed" } });
				// A later step completes over the same call again.
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "step-completed" } });
				options.onDelta?.({ update: { type: "text-delta", text: "The file is fine." } });
				options.onDelta?.({ update: { type: "turn-ended" } });
				return {
					wait: async () => ({ status: "finished" as const, result: "" }),
					cancel: async () => undefined,
				};
			});
			finishedAgent(send);

			const message = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result();

			expect(message.stopReason).toBe("stop");
			const vanished = await vi.waitFor(async () => {
				const written = (await readFile(file, "utf8"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as Record<string, unknown>);
				const lines = written.filter((entry) => entry.event === "vanished-step");
				expect(lines.length).toBeGreaterThan(0);
				return lines as { recovered?: boolean; dump: string }[];
			});
			expect(vanished.length).toBe(1);
			expect(vanished[0]?.recovered).toBe(true);
			dumps.push(vanished[0]?.dump ?? "");
		} finally {
			delete process.env.PI_GROK_BUILD_TURN_TRACE;
			delete process.env.PI_GROK_BUILD_TURN_TRACE_FILE;
			await rm(dir, { recursive: true, force: true });
			for (const dump of dumps) await rm(dump, { force: true });
		}
	});
	it("delivers a parked set at step-completed without cutting", async () => {
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		const send = vi.fn(async (_text: string, options: DeltaOptions) => {
			const execute = options.local?.customTools?.echo?.execute;
			if (!execute) throw new Error("expected an echo custom tool");
			options.onDelta?.({ update: { type: "step-started" } });
			options.onDelta?.({ update: { type: "tool-requests-listed", callCount: 1 } });
			options.onDelta?.({ update: { type: "tool-call-started", callId: "call-1" } });
			const pending = execute({ label: "run" }, { toolCallId: "call-1" });
			options.onDelta?.({ update: { type: "step-completed" } });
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

		const startedAt = Date.now();
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "check the file", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(Date.now() - startedAt).toBeLessThan(1_200);
		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toContainEqual({
			type: "toolCall",
			id: "call-1",
			name: "echo",
			arguments: { label: "run" },
		});
	});
});
