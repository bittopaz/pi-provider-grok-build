import type { Model } from "@earendil-works/pi-ai";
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
import { grokBuildModelFromListItem } from "../src/models.js";
import { withMutedSdkOutput } from "../src/output.js";
import {
	resetGrokBuildSession,
	setGrokBuildToolSource,
	setGrokBuildUsageRecorder,
	streamGrokBuild,
} from "../src/provider.js";
import type { GrokBuildUsageRecord } from "../src/session.js";
import { appendEarlierGrokBuildCalls } from "../src/usage.js";

setGrokBuildIsolateHost(createInProcessIsolateHost());

describe("streamGrokBuild", () => {
	let billRecords: GrokBuildUsageRecord[] = [];

	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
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

	function listedModel(
		item: Parameters<typeof grokBuildModelFromListItem>[0],
	): Model<"grok-build-sdk"> {
		const listed = grokBuildModelFromListItem(item);
		if (listed.type === "image" || listed.type === "classifier")
			throw new Error("expected a chat model");
		return {
			...model,
			id: listed.id,
			name: listed.name,
			reasoning: listed.reasoning,
			thinkingLevelMap: listed.thinkingLevelMap,
			samplingParams: listed.samplingParams,
		};
	}

	it("reports a missing API key and does not create an agent", async () => {
		const previous = process.env.GROK_BUILD_API_KEY;
		delete process.env.GROK_BUILD_API_KEY;
		try {
			const message = await streamGrokBuild(
				model,
				transcript([{ role: "user", content: "hello", timestamp: 1 }]),
			).result();
			expect(message.stopReason).toBe("error");
			expect(message.errorMessage).toContain("API key");
			expect(sdk.create).not.toHaveBeenCalled();
		} finally {
			if (previous === undefined) delete process.env.GROK_BUILD_API_KEY;
			else process.env.GROK_BUILD_API_KEY = previous;
		}
	});

	it("sends the selected thinking level as the catalog parameter", async () => {
		const send = vi.fn(
			async (
				_text: string,
				options?: { model?: unknown; onDelta?: (update: unknown) => void },
			) => ({
				wait: async () => ({ status: "finished", result: "ok" }),
				cancel: async () => undefined,
				options,
			}),
		);
		finishedAgent(send);
		const thinkingModel = listedModel({
			id: "grok-4.7",
			displayName: "Grok 4.7",
			parameters: [
				{
					id: "reasoning_effort",
					values: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
				},
			],
		});

		const selected = await streamGrokBuild(
			thinkingModel,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key", reasoning: "high" },
		).result();
		expect(selected.stopReason).toBe("stop");
		const selection = { id: "grok-4.7", params: [{ id: "reasoning_effort", value: "high" }] };
		expect(sdk.create.mock.calls[0]?.[0].model).toEqual(selection);
		expect(send.mock.calls[0]?.[1]).toEqual({ model: selection, onDelta: expect.any(Function) });

		sdk.create.mockClear();
		finishedAgent(send);
		const omitted = await streamGrokBuild(
			thinkingModel,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(omitted.stopReason).toBe("stop");
		expect(sdk.create.mock.calls[0]?.[0].model).toEqual({ id: "grok-4.7" });

		const grok46 = listedModel({
			id: "grok-4.6",
			displayName: "Grok 4.6",
			parameters: [
				{
					id: "effort",
					values: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
				},
			],
		});
		sdk.create.mockClear();
		finishedAgent(send);
		const effort = await streamGrokBuild(
			grok46,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key", reasoning: "xhigh" },
		).result();
		expect(effort.stopReason).toBe("stop");
		expect(sdk.create.mock.calls[0]?.[0].model).toEqual({
			id: "grok-4.6",
			params: [{ id: "effort", value: "xhigh" }],
		});

		const deepseek = listedModel({
			id: "deepseek-v41-flash-1017",
			displayName: "DeepSeek",
			parameters: [
				{
					id: "reasoning_effort",
					values: [{ value: "none" }, { value: "low" }, { value: "high" }, { value: "max" }],
				},
			],
		});
		sdk.create.mockClear();
		finishedAgent(send);
		const off = await streamGrokBuild(
			deepseek,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(off.stopReason).toBe("stop");
		expect(sdk.create.mock.calls[0]?.[0].model).toEqual({
			id: "deepseek-v41-flash-1017",
			params: [{ id: "reasoning_effort", value: "none" }],
		});
	});

	it("sends fast=false on the Grok Build agent when the catalog lists it", async () => {
		const send = vi.fn(
			async (
				_text: string,
				_options?: { model?: unknown; onDelta?: (update: unknown) => void },
			) => ({
				wait: async () => ({ status: "finished", result: "ok" }),
				cancel: async () => undefined,
			}),
		);
		finishedAgent(send);
		const fastModel = listedModel({
			id: "grok-4.7",
			displayName: "Grok 4.7",
			parameters: [
				{ id: "reasoning_effort", values: [{ value: "high" }] },
				{ id: "fast", values: [{ value: "false" }, { value: "true" }] },
			],
		});

		const selected = await streamGrokBuild(
			fastModel,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key", reasoning: "high" },
		).result();

		expect(selected.stopReason).toBe("stop");
		const selection = {
			id: "grok-4.7",
			params: [
				{ id: "reasoning_effort", value: "high" },
				{ id: "fast", value: "false" },
			],
		};
		expect(sdk.create.mock.calls[0]?.[0].model).toEqual(selection);
		expect(send.mock.calls[0]?.[1]).toEqual({ model: selection, onDelta: expect.any(Function) });
	});

	it("maps a text delta onto the assistant message", async () => {
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| {
										type: "model-call-completed";
										modelCallId: string;
										usage: {
											inputTokens: number;
											outputTokens: number;
											cacheReadTokens: number;
											cacheWriteTokens: number;
										};
								  };
						}) => void;
					},
				) => {
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-1",
							usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "pong" } });
					return {
						wait: async () => ({ status: "finished", result: "pong" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => ({
				usage: {
					inputTokens: 1,
					outputTokens: 1,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 2,
				},
				runs: [],
			}),
			[Symbol.asyncDispose]: async () => undefined,
		});

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "pong" }]);
		expect(message.usage.output).toBe(1);
		expect(message.usage.totalTokens).toBe(2);
	});

	it("sums every model call for spend and keeps the last call as context size", async () => {
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| {
										type: "model-call-completed";
										modelCallId: string;
										usage: {
											inputTokens: number;
											outputTokens: number;
											cacheReadTokens: number;
											cacheWriteTokens: number;
										};
								  };
						}) => void;
					},
				) => {
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-1",
							usage: {
								inputTokens: 1000,
								outputTokens: 10,
								cacheReadTokens: 400,
								cacheWriteTokens: 0,
							},
						},
					});
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-2",
							usage: {
								inputTokens: 1200,
								outputTokens: 20,
								cacheReadTokens: 500,
								cacheWriteTokens: 0,
							},
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({
							status: "finished",
							result: "done",
							usage: {
								inputTokens: 908596,
								outputTokens: 16228,
								cacheReadTokens: 837248,
								cacheWriteTokens: 0,
								totalTokens: 924824,
							},
						}),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => ({
				usage: {
					inputTokens: 908596,
					outputTokens: 16228,
					cacheReadTokens: 837248,
					cacheWriteTokens: 0,
					totalTokens: 924824,
				},
				cost: { rawCostCents: 50, chargedCents: 0 },
				runs: [],
			}),
			[Symbol.asyncDispose]: async () => undefined,
		});

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.usage.totalTokens).toBe(1220);
		expect(message.usage.input).toBe(1300);
		expect(message.usage.output).toBe(30);
		expect(message.usage.cacheRead).toBe(900);
		await flushBills();
		expect(billRecords.length).toBe(1);
		expect(message.usage.cost.total).toBe(0);
		expect(billRecords.at(0)?.kind).toBe("grok-build-bill");
		expect(billRecords.at(0)?.usage.cost.total).toBe(0.5);
		expect(billRecords.at(0)?.usage.cost.totalFromProvider).toBe(true);
	});

	it("estimates catalog cost when Grok Build billing is unavailable", async () => {
		const grok = {
			...model,
			id: "grok-4.6",
			cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
		};
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| {
										type: "model-call-completed";
										modelCallId: string;
										usage: {
											inputTokens: number;
											outputTokens: number;
											cacheReadTokens: number;
											cacheWriteTokens: number;
											reasoningTokens?: number;
										};
								  };
						}) => void;
					},
				) => {
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-1",
							usage: {
								inputTokens: 3347,
								outputTokens: 17,
								cacheReadTokens: 1280,
								cacheWriteTokens: 0,
								reasoningTokens: 16,
							},
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "pong" } });
					return {
						wait: async () => ({ status: "finished", result: "pong" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				throw new Error("[feature_unavailable] This feature is not available for your account");
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const message = await streamGrokBuild(
			grok,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		const total = (2 * 2067 + 6 * 17 + 0.5 * 1280) / 1_000_000;
		expect(message.stopReason).toBe("stop");
		expect(message.usage.input).toBe(2067);
		expect(message.usage.cacheRead).toBe(1280);
		expect(message.usage.output).toBe(17);
		expect(message.usage.cost.total).toBeCloseTo(total, 10);
		expect(message.usage.cost.totalFromProvider).not.toBe(true);
	});

	it("prices every model call from the catalog when Grok Build billing is unavailable", async () => {
		const grok = {
			...model,
			id: "grok-4.6",
			cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
		};
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| {
										type: "model-call-completed";
										modelCallId: string;
										usage: {
											inputTokens: number;
											outputTokens: number;
											cacheReadTokens: number;
											cacheWriteTokens: number;
											reasoningTokens?: number;
										};
								  };
						}) => void;
					},
				) => {
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-1",
							usage: {
								inputTokens: 1000,
								outputTokens: 10,
								cacheReadTokens: 400,
								cacheWriteTokens: 0,
								reasoningTokens: 4,
							},
						},
					});
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-2",
							usage: {
								inputTokens: 1200,
								outputTokens: 20,
								cacheReadTokens: 500,
								cacheWriteTokens: 0,
								reasoningTokens: 6,
							},
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished", result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				throw new Error("[feature_unavailable] This feature is not available for your account");
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const message = await streamGrokBuild(
			grok,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		const total = (2 * 1300 + 6 * 30 + 0.5 * 900) / 1_000_000;
		expect(message.usage.input).toBe(1300);
		expect(message.usage.output).toBe(30);
		expect(message.usage.cacheRead).toBe(900);
		expect(message.usage.reasoning).toBe(10);
		expect(message.usage.totalTokens).toBe(1220);
		expect(message.usage.cost.total).toBeCloseTo(total, 10);
		expect(message.usage.cost.totalFromProvider).not.toBe(true);
	});

	it("keeps the latest prompt when earlier calls would cross the window", async () => {
		const grok = {
			...model,
			id: "grok-4.7",
			contextWindow: 500_000,
			cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
		};
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| {
										type: "model-call-completed";
										modelCallId: string;
										usage: {
											inputTokens: number;
											outputTokens: number;
											cacheReadTokens: number;
											cacheWriteTokens: number;
										};
								  };
						}) => void;
					},
				) => {
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-1",
							usage: {
								inputTokens: 400_000,
								outputTokens: 10,
								cacheReadTokens: 350_000,
								cacheWriteTokens: 0,
							},
						},
					});
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-2",
							usage: {
								inputTokens: 400_000,
								outputTokens: 20,
								cacheReadTokens: 350_000,
								cacheWriteTokens: 0,
							},
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished", result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				throw new Error("billing unavailable");
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const message = await streamGrokBuild(
			grok,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		const spend = (2 * 100_000 + 6 * 30 + 0.5 * 700_000) / 1_000_000;
		expect(message.usage.cost.total).toBeCloseTo(spend, 10);
		const appended: {
			input: number;
			output: number;
			cacheRead: number;
			cost: { total: number };
		}[] = [];
		appendEarlierGrokBuildCalls(message, (_kind, _provider, _model, usage) => {
			appended.push(usage);
		});
		expect(message.usage.input + message.usage.cacheRead).toBe(400_000);
		expect(message.usage.output).toBe(20);
		expect(message.usage.totalTokens).toBe(400_020);
		expect(message.usage.cost.total).toBeCloseTo(spend, 10);
		expect(appended).toHaveLength(1);
		expect(appended[0]?.input + appended[0]?.cacheRead).toBe(400_000);
		expect(appended[0]?.output).toBe(10);
		expect(appended[0]?.cost.total).toBe(0);
	});

	it("reports a prompt past the window when the last call does not fit", async () => {
		const grok = { ...model, contextWindow: 500_000 };
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| {
										type: "model-call-completed";
										modelCallId: string;
										usage: {
											inputTokens: number;
											outputTokens: number;
											cacheReadTokens: number;
											cacheWriteTokens: number;
										};
								  };
						}) => void;
					},
				) => {
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-1",
							usage: {
								inputTokens: 600_000,
								outputTokens: 10,
								cacheReadTokens: 100_000,
								cacheWriteTokens: 0,
							},
						},
					});
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-2",
							usage: {
								inputTokens: 600_000,
								outputTokens: 10,
								cacheReadTokens: 100_000,
								cacheWriteTokens: 0,
							},
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished", result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				throw new Error("billing unavailable");
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const message = await streamGrokBuild(
			grok,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		const appended: { input: number; cacheRead: number }[] = [];
		appendEarlierGrokBuildCalls(message, (_kind, _provider, _model, usage) => {
			appended.push(usage);
		});
		expect(message.usage.input + message.usage.cacheRead).toBeGreaterThan(500_000);
		expect(appended[0]?.input + appended[0]?.cacheRead).toBeGreaterThan(500_000);
	});

	it("keeps going when abort cancellation fails", async () => {
		const controller = new AbortController();
		let releaseWait: (() => void) | undefined;
		const waitStarted = new Promise<void>((resolve) => {
			releaseWait = resolve;
		});
		sdk.create.mockResolvedValue({
			send: vi.fn(async () => ({
				wait: async () => {
					releaseWait?.();
					await new Promise((resolve) => setTimeout(resolve, 20));
					return { status: "cancelled" };
				},
				cancel: () => Promise.reject(new Error("store failed")),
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

		const pending = streamGrokBuild(
			model,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key", signal: controller.signal },
		).result();
		await waitStarted;
		controller.abort();
		const message = await pending;
		expect(message.stopReason).toBe("aborted");
	});

	it("forwards terminal redraws and drops plain sdk logs", async () => {
		const chunks: string[] = [];
		const saved = process.stdout.write;
		function recordWrite(this: unknown, chunk: string | Uint8Array): boolean {
			if (this === undefined) throw new TypeError("kWriteMonkeyPatchDefense");
			chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		}
		process.stdout.write = recordWrite as typeof process.stdout.write;
		try {
			await withMutedSdkOutput(async () => {
				process.stdout.write("sdk log\n");
				process.stdout.write("\u001b[1Aredraw");
				console.log("hidden");
			});
		} finally {
			process.stdout.write = saved;
		}
		expect(chunks).toEqual(["\u001b[1Aredraw"]);
	});

	it("removes the API key from a failed run", async () => {
		const apiKey = "sk-test-secret";
		sdk.create.mockRejectedValue(new Error(`rejected ${apiKey}`));
		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey },
		).result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("[redacted]");
		expect(message.errorMessage).not.toContain(apiKey);
	});

	const grok47 = {
		...model,
		id: "grok-4.7",
		contextWindow: 500_000,
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	};

	const readTool = {
		name: "read",
		description: "Read file contents",
		inputSchema: { type: "object", properties: { path: { type: "string" } } },
	};

	type CallUsage = {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
	};

	function callUsage(
		input: number,
		output: number,
		extra?: { cacheRead?: number; cacheWrite?: number },
	): CallUsage {
		return {
			inputTokens: input,
			outputTokens: output,
			cacheReadTokens: extra?.cacheRead ?? 0,
			cacheWriteTokens: extra?.cacheWrite ?? 0,
		};
	}

	function installReadAgent(script: {
		first: CallUsage;
		afterTool: CallUsage;
		later?: CallUsage;
		bills: readonly ("unavailable" | number)[];
	}): void {
		setGrokBuildToolSource(() => [readTool]);
		let sent = 0;
		let billed = 0;
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| { type: "model-call-completed"; modelCallId: string; usage: CallUsage };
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
					sent += 1;
					if (sent === 1) {
						options.onDelta({
							update: { type: "model-call-completed", modelCallId: "call-1", usage: script.first },
						});
						const execute = options.local?.customTools?.read?.execute;
						if (!execute) throw new Error("expected a read custom tool");
						const toolResult = execute({ path: "README.org" }, { toolCallId: "call-1" });
						return {
							wait: () =>
								toolResult.then(() => {
									options.onDelta({
										update: {
											type: "model-call-completed",
											modelCallId: "call-2",
											usage: script.afterTool,
										},
									});
									return { status: "finished" as const, result: "done" };
								}),
							cancel: async () => undefined,
						};
					}
					const later = script.later ?? callUsage(0, 0);
					options.onDelta({
						update: { type: "model-call-completed", modelCallId: "call-3", usage: later },
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished" as const, result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				const bill = script.bills[billed] ?? "unavailable";
				billed += 1;
				if (bill === "unavailable") throw new Error("billing unavailable");
				return {
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 0,
					},
					cost: { rawCostCents: bill, chargedCents: 0 },
					runs: [],
				};
			},
			[Symbol.asyncDispose]: async () => undefined,
		});
	}

	async function pingThenNotes() {
		const step = await streamGrokBuild(
			grok47,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		const reply = await streamGrokBuild(
			grok47,
			transcript([
				{ role: "user", content: "ping", timestamp: 1 },
				{
					role: "assistant",
					content: step.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: grok47.id,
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
			]),
			{ apiKey: "test-key" },
		).result();
		return { step, reply };
	}

	it("prices the first tool step of a new agent when the turn has no bill", async () => {
		installReadAgent({
			first: callUsage(10, 0),
			afterTool: callUsage(4, 2),
			bills: ["unavailable"],
		});
		const { step } = await pingThenNotes();
		expect(step.stopReason).toBe("toolUse");
		expect(step.usage.cost.total, "step 0 cost").toBeCloseTo(0.00003, 8);
	});

	it("keeps each model call on the assistant message that was open", async () => {
		installReadAgent({
			first: callUsage(8, 1),
			afterTool: callUsage(3, 4),
			bills: ["unavailable"],
		});
		const { step, reply } = await pingThenNotes();
		expect(step.usage.input).toBe(8);
		expect(step.usage.output).toBe(1);
		expect(step.usage.totalTokens).toBe(9);
		expect(reply.usage.input).toBe(3);
		expect(reply.usage.output).toBe(4);
		expect(reply.usage.totalTokens).toBe(7);
		expect(reply.content).toEqual([{ type: "text", text: "done" }]);
	});

	it("a later bill replaces a catalog estimate from a turn that could not read one", async () => {
		installReadAgent({
			first: callUsage(1_000_000, 0),
			afterTool: callUsage(10, 1),
			later: callUsage(1000, 10),
			bills: ["unavailable", 150],
		});
		const { step, reply } = await pingThenNotes();
		const again = await streamGrokBuild(
			grok47,
			transcript([
				{ role: "user", content: "ping", timestamp: 1 },
				{
					role: "assistant",
					content: step.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: grok47.id,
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
					model: grok47.id,
					usage: reply.usage,
					stopReason: "stop",
					timestamp: 4,
				},
				{ role: "user", content: "1", timestamp: 5 },
			]),
			{ apiKey: "test-key" },
		).result();

		await flushBills();
		const session =
			step.usage.cost.total + reply.usage.cost.total + again.usage.cost.total + recordedTotal();
		expect(session, "session footer").toBeCloseTo(1.5, 8);
		expect(step.usage.input).toBe(1_000_000);
		expect(step.usage.totalTokens).toBe(1_000_000);
		expect(reply.usage.input).toBe(10);
		expect(reply.usage.output).toBe(1);
		expect(reply.usage.totalTokens).toBe(11);
		expect(billRecords.length).toBe(1);
		expect(billRecords.at(0)?.usage.cost.totalFromProvider).toBe(true);
	});

	it("prices cache tokens that are not inside the input count", async () => {
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| {
										type: "model-call-completed";
										modelCallId: string;
										usage: CallUsage;
								  };
						}) => void;
					},
				) => {
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-1",
							usage: callUsage(0, 2, { cacheRead: 5, cacheWrite: 5 }),
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished" as const, result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				throw new Error("billing unavailable");
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const message = await streamGrokBuild(
			grok47,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		const cost = (15 * 2 + 0.3 * 5 + 3.75 * 5) / 1_000_000;
		expect(message.usage.cost.total, "cache above input").toBeCloseTo(cost, 8);
		expect(message.usage.input).toBe(0);
		expect(message.usage.cacheRead).toBe(5);
		expect(message.usage.cacheWrite).toBe(5);
		expect(message.usage.output).toBe(2);
	});

	it("keeps a lower bill from lowering the raw cents already applied", async () => {
		const bills = [150, 100, 180];
		let sent = 0;
		let billed = 0;
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| { type: "model-call-completed"; modelCallId: string; usage: CallUsage };
						}) => void;
					},
				) => {
					sent += 1;
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: `call-${String(sent)}`,
							usage: callUsage(10, 0),
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished" as const, result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				const rawCents = bills[billed] ?? 180;
				billed += 1;
				return {
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 0,
					},
					cost: { rawCostCents: rawCents, chargedCents: 0 },
					runs: [],
				};
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const turns: Array<
			| { role: "user"; content: string; timestamp: number }
			| {
					role: "assistant";
					content: Awaited<ReturnType<ReturnType<typeof streamGrokBuild>["result"]>>["content"];
					api: "grok-build-sdk";
					provider: "grok-build";
					model: string;
					usage: Awaited<ReturnType<ReturnType<typeof streamGrokBuild>["result"]>>["usage"];
					stopReason: "stop";
					timestamp: number;
			  }
		> = [{ role: "user", content: "ping", timestamp: 1 }];
		const totals: number[] = [];
		for (const text of ["", "1", "2"]) {
			if (text) turns.push({ role: "user", content: text, timestamp: turns.length + 1 });
			const message = await streamGrokBuild(grok47, transcript(turns), {
				apiKey: "test-key",
			}).result();
			totals.push(message.usage.cost.total);
			turns.push({
				role: "assistant",
				content: message.content,
				api: "grok-build-sdk",
				provider: "grok-build",
				model: grok47.id,
				usage: message.usage,
				stopReason: "stop",
				timestamp: turns.length + 1,
			});
		}
		await flushBills();
		const session = totals.reduce((sum, value) => sum + value, 0) + recordedTotal();
		expect(session, "session footer").toBeCloseTo(1.8, 8);
	});

	it("replaces the catalog estimate when the provider cost is zero", async () => {
		let sent = 0;
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| { type: "model-call-completed"; modelCallId: string; usage: CallUsage };
						}) => void;
					},
				) => {
					sent += 1;
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: `call-${String(sent)}`,
							usage: callUsage(1_000_000, 0),
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished" as const, result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => ({
				usage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
				},
				cost: { rawCostCents: 0, chargedCents: 0 },
				runs: [],
			}),
			[Symbol.asyncDispose]: async () => undefined,
		});

		const turns: Array<
			| { role: "user"; content: string; timestamp: number }
			| {
					role: "assistant";
					content: Awaited<ReturnType<ReturnType<typeof streamGrokBuild>["result"]>>["content"];
					api: "grok-build-sdk";
					provider: "grok-build";
					model: string;
					usage: Awaited<ReturnType<ReturnType<typeof streamGrokBuild>["result"]>>["usage"];
					stopReason: "stop";
					timestamp: number;
			  }
		> = [{ role: "user", content: "ping", timestamp: 1 }];
		const totals: number[] = [];
		for (const text of ["", "again"]) {
			if (text) turns.push({ role: "user", content: text, timestamp: turns.length + 1 });
			const message = await streamGrokBuild(grok47, transcript(turns), {
				apiKey: "test-key",
			}).result();
			totals.push(message.usage.cost.total);
			turns.push({
				role: "assistant",
				content: message.content,
				api: "grok-build-sdk",
				provider: "grok-build",
				model: grok47.id,
				usage: message.usage,
				stopReason: "stop",
				timestamp: turns.length + 1,
			});
		}
		await flushBills();
		expect(billRecords.length).toBe(2);
		for (const bill of billRecords) {
			expect(bill.usage.cost.totalFromProvider).toBe(true);
		}
		expect(
			totals.reduce((sum, value) => sum + value, 0) + recordedTotal(),
			"session footer",
		).toBeCloseTo(0, 8);
	});

	it("does not subtract a disposed agent's catalog dollars from the next agent's bill", async () => {
		const grokB = { ...grok47, id: "grok-4.6" };
		let sent = 0;
		let billed = 0;
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| { type: "model-call-completed"; modelCallId: string; usage: CallUsage };
						}) => void;
					},
				) => {
					sent += 1;
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: `call-${String(sent)}`,
							usage: sent === 1 ? callUsage(1_000_000, 0) : callUsage(10, 0),
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished" as const, result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				billed += 1;
				if (billed === 1) throw new Error("billing unavailable");
				return {
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 0,
					},
					cost: { rawCostCents: 20, chargedCents: 0 },
					runs: [],
				};
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const first = await streamGrokBuild(
			grok47,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(first.usage.cost.total, "first agent's catalog estimate").toBeCloseTo(3, 8);

		const second = await streamGrokBuild(
			grokB,
			transcript([
				{ role: "user", content: "ping", timestamp: 1 },
				{
					role: "assistant",
					content: first.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: grok47.id,
					usage: first.usage,
					stopReason: "stop",
					timestamp: 2,
				},
				{ role: "user", content: "two", timestamp: 3 },
			]),
			{ apiKey: "test-key" },
		).result();
		await flushBills();
		expect(second.usage.cost.total + recordedTotal(), "next agent's bill").toBeCloseTo(0.2, 8);
		expect(
			first.usage.cost.total + second.usage.cost.total + recordedTotal(),
			"session footer",
		).toBeCloseTo(3.2, 8);
	});

	it("cancels an agent replacement's stranded catalog when the next raw cost is zero", async () => {
		const grokB = { ...grok47, id: "grok-4.6" };
		let sent = 0;
		let billed = 0;
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| { type: "model-call-completed"; modelCallId: string; usage: CallUsage };
						}) => void;
					},
				) => {
					sent += 1;
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: `call-${String(sent)}`,
							usage: sent === 1 ? callUsage(1_000_000, 0) : callUsage(10, 0),
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished" as const, result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				billed += 1;
				if (billed === 1) throw new Error("billing unavailable");
				return {
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 0,
					},
					cost: { rawCostCents: 0, chargedCents: 0 },
					runs: [],
				};
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const first = await streamGrokBuild(
			grok47,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(first.usage.cost.total, "first agent's catalog estimate").toBeCloseTo(3, 8);

		const second = await streamGrokBuild(
			grokB,
			transcript([
				{ role: "user", content: "ping", timestamp: 1 },
				{
					role: "assistant",
					content: first.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: grok47.id,
					usage: first.usage,
					stopReason: "stop",
					timestamp: 2,
				},
				{ role: "user", content: "two", timestamp: 3 },
			]),
			{ apiKey: "test-key" },
		).result();
		await flushBills();
		expect(billRecords.at(0)?.usage.cost.totalFromProvider).toBe(true);
		expect(
			first.usage.cost.total + second.usage.cost.total + recordedTotal(),
			"session footer",
		).toBeCloseTo(0, 8);
	});

	it("drops a disposed agent's late bill and keeps its catalog estimate", async () => {
		const grokB = { ...grok47, id: "grok-4.6" };
		let sent = 0;
		let billed = 0;
		let releaseFirstBill: (value: unknown) => void = () => undefined;
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| { type: "model-call-completed"; modelCallId: string; usage: CallUsage };
						}) => void;
					},
				) => {
					sent += 1;
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: `call-${String(sent)}`,
							usage: sent === 1 ? callUsage(1_000_000, 0) : callUsage(10, 0),
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished" as const, result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				billed += 1;
				if (billed === 1) {
					return new Promise((resolve) => {
						releaseFirstBill = resolve;
					});
				}
				return {
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 0,
					},
					cost: { rawCostCents: 25, chargedCents: 0 },
					runs: [],
				};
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const first = await streamGrokBuild(
			grok47,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(first.stopReason).toBe("stop");
		expect(first.usage.cost.total, "first agent's catalog estimate").toBeCloseTo(3, 8);

		const second = await streamGrokBuild(
			grokB,
			transcript([
				{ role: "user", content: "ping", timestamp: 1 },
				{
					role: "assistant",
					content: first.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: grok47.id,
					usage: first.usage,
					stopReason: "stop",
					timestamp: 2,
				},
				{ role: "user", content: "two", timestamp: 3 },
			]),
			{ apiKey: "test-key" },
		).result();
		await flushBills();
		expect(billRecords.length, "the replaced agent's bill is still pending").toBe(1);
		releaseFirstBill({
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
			},
			cost: { rawCostCents: 200, chargedCents: 0 },
			runs: [],
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(billRecords.length, "the disposed agent's late bill is dropped").toBe(1);
		expect(
			first.usage.cost.total + second.usage.cost.total + recordedTotal(),
			"session footer",
		).toBeCloseTo(3.25, 8);
	});

	it("waits for an in-flight bill when the session shuts down", async () => {
		let releaseBill: (value: unknown) => void = () => undefined;
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| {
										type: "model-call-completed";
										modelCallId: string;
										usage: CallUsage;
								  };
						}) => void;
					},
				) => {
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: "call-1",
							usage: callUsage(10, 0),
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished" as const, result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				await new Promise((resolve) => {
					releaseBill = resolve;
				});
				return {
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 0,
					},
					cost: { rawCostCents: 40, chargedCents: 0 },
					runs: [],
				};
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const message = await streamGrokBuild(
			grok47,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		expect(message.stopReason).toBe("stop");
		const shutdown = resetGrokBuildSession();
		releaseBill(undefined);
		await shutdown;
		expect(billRecords.length, "the shutdown recorded the in-flight bill").toBe(1);
		expect(billRecords.at(0)?.usage.cost.total).toBeCloseTo(0.39997, 8);
	});

	it("absorbs a bill that resolves after the next turn closed", async () => {
		let sent = 0;
		let billed = 0;
		const releaseBill: Array<(value: unknown) => void> = [];
		sdk.create.mockResolvedValue({
			send: vi.fn(
				async (
					_text: string,
					options: {
						onDelta: (args: {
							update:
								| { type: "text-delta"; text: string }
								| {
										type: "model-call-completed";
										modelCallId: string;
										usage: CallUsage;
								  };
						}) => void;
					},
				) => {
					sent += 1;
					options.onDelta({
						update: {
							type: "model-call-completed",
							modelCallId: `call-${String(sent)}`,
							usage: sent === 1 ? callUsage(10, 0) : callUsage(20, 0),
						},
					});
					options.onDelta({ update: { type: "text-delta", text: "done" } });
					return {
						wait: async () => ({ status: "finished" as const, result: "done" }),
						cancel: async () => undefined,
					};
				},
			),
			getUsage: async () => {
				billed += 1;
				const reading = billed;
				await new Promise((resolve) => {
					releaseBill[reading - 1] = resolve;
				});
				return {
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 0,
					},
					cost: { rawCostCents: reading === 1 ? 25 : 60, chargedCents: 0 },
					runs: [],
				};
			},
			[Symbol.asyncDispose]: async () => undefined,
		});

		const first = await streamGrokBuild(
			grok47,
			transcript([{ role: "user", content: "ping", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();
		const second = await streamGrokBuild(
			grok47,
			transcript([
				{ role: "user", content: "ping", timestamp: 1 },
				{
					role: "assistant",
					content: first.content,
					api: "grok-build-sdk",
					provider: "grok-build",
					model: grok47.id,
					usage: first.usage,
					stopReason: "stop",
					timestamp: 2,
				},
				{ role: "user", content: "two", timestamp: 3 },
			]),
			{ apiKey: "test-key" },
		).result();
		expect(billRecords.length).toBe(0);

		releaseBill[0]?.(undefined);
		await flushBills();
		releaseBill[1]?.(undefined);
		await flushBills();

		expect(billRecords.length).toBe(2);
		// The first bill replaces both turns' catalog estimates, because the
		// second turn closed before the first reading resolved.
		expect(billRecords.at(0)?.usage.cost.total).toBeCloseTo(0.25 - 0.00003 - 0.00006, 8);
		expect(billRecords.at(1)?.usage.cost.total).toBeCloseTo(0.35, 8);
		expect(
			first.usage.cost.total + second.usage.cost.total + recordedTotal(),
			"session footer",
		).toBeCloseTo(0.6, 8);
	});
});
