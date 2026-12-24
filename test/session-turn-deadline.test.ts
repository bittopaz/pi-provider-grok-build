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

import { resetGrokBuildSession, streamGrokBuild } from "../src/provider.js";
import { setGrokBuildIsolateHost } from "../src/isolate/index.js";
import { createInProcessIsolateHost } from "../src/isolate/inprocess.js";
import {
	GROK_BUILD_TURN_DEADLINE_SECONDS_ENV,
	TURN_DEADLINE_MS,
	grokBuildTurnDeadlineOverrideMs,
	setGrokBuildTurnDeadlineMs,
} from "../src/session.js";

setGrokBuildIsolateHost(createInProcessIsolateHost());

type DeltaOptions = {
	onDelta?: (event: { update: { type: string; text?: string } }) => void;
};

describe("the turn deadline", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildTurnDeadlineMs(20);
		await resetGrokBuildSession();
	});
	afterEach(() => {
		// The production default consults the env, so restore that, not a pin.
		setGrokBuildTurnDeadlineMs(undefined);
	});

	it("fails a turn whose run never completes", async () => {
		const send = vi.fn(async (_text: string, _options: DeltaOptions) => ({
			wait: () => new Promise<never>(() => undefined),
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

		const failed = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toContain("no completion");
	});

	it("keeps a thinking turn that streams past twenty minutes and then completes", async () => {
		vi.useFakeTimers();
		try {
			setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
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

			const asked = streamGrokBuild(
				model,
				transcript([{ role: "user", content: "classify every candidate", timestamp: 1 }]),
				{ apiKey: "test-key" },
			);
			await sendStarted;
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			// A glm-5p3 max-thinking classification turn streams thinking for its
			// whole bound with the run alive throughout: one streamed 245k characters
			// of thinking inside ten minutes and was cut mid-thought, and its retries
			// streamed 351k to 386k inside 1170s and were cut the same way. The
			// bound must therefore sit past the 1170s those retries died at, so a
			// live thinking turn that streams for twenty-five minutes completes.
			for (let round = 0; round < 15; round += 1) {
				await vi.advanceTimersByTimeAsync(100_000);
				speak?.({ type: "thinking-delta", text: "still working through the candidates" });
			}
			finish?.({ status: "finished", result: "done" });
			const answered = await asked.result();
			expect(answered.stopReason).toBe("stop");
		} finally {
			vi.useRealTimers();
		}
	}, 10_000);

	it("fails a silent run at the armed bound", async () => {
		vi.useFakeTimers();
		try {
			setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
			let sendRan: (() => void) | undefined;
			const sendStarted = new Promise<void>((resolve) => {
				sendRan = resolve;
			});
			const send = vi.fn(async (_text: string, _options: DeltaOptions) => {
				sendRan?.();
				return {
					wait: () => new Promise<never>(() => undefined),
					cancel: async () => undefined,
				};
			});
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

			const asked = streamGrokBuild(
				model,
				transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			);
			await sendStarted;
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(TURN_DEADLINE_MS + 5_000);
			const failed = await asked.result();
			expect(failed.stopReason).toBe("error");
			expect(failed.errorMessage).toContain(
				`no completion for ${Math.round(TURN_DEADLINE_MS / 1000)}s`,
			);
		} finally {
			vi.useRealTimers();
		}
	}, 10_000);

	it("reads the deadline override in seconds", () => {
		expect(grokBuildTurnDeadlineOverrideMs({ [GROK_BUILD_TURN_DEADLINE_SECONDS_ENV]: "2" })).toBe(
			2_000,
		);
		expect(grokBuildTurnDeadlineOverrideMs({ [GROK_BUILD_TURN_DEADLINE_SECONDS_ENV]: "0.5" })).toBe(
			500,
		);
		expect(grokBuildTurnDeadlineOverrideMs({ [GROK_BUILD_TURN_DEADLINE_SECONDS_ENV]: " 7 " })).toBe(
			7_000,
		);
		expect(grokBuildTurnDeadlineOverrideMs({})).toBeUndefined();
		expect(
			grokBuildTurnDeadlineOverrideMs({ [GROK_BUILD_TURN_DEADLINE_SECONDS_ENV]: "" }),
		).toBeUndefined();
		expect(
			grokBuildTurnDeadlineOverrideMs({ [GROK_BUILD_TURN_DEADLINE_SECONDS_ENV]: "off" }),
		).toBeUndefined();
		expect(
			grokBuildTurnDeadlineOverrideMs({ [GROK_BUILD_TURN_DEADLINE_SECONDS_ENV]: "0" }),
		).toBeUndefined();
		expect(
			grokBuildTurnDeadlineOverrideMs({ [GROK_BUILD_TURN_DEADLINE_SECONDS_ENV]: "-5" }),
		).toBeUndefined();
		// A sub-millisecond value rounds to a zero deadline, so it is rejected,
		// and a value past the timer ceiling stops at the ceiling instead of
		// collapsing onto an immediate fire.
		expect(
			grokBuildTurnDeadlineOverrideMs({ [GROK_BUILD_TURN_DEADLINE_SECONDS_ENV]: "0.0001" }),
		).toBeUndefined();
		expect(grokBuildTurnDeadlineOverrideMs({ [GROK_BUILD_TURN_DEADLINE_SECONDS_ENV]: "1e9" })).toBe(
			2_147_483_647,
		);
	});

	it("arms the env override when no deadline is pinned", async () => {
		vi.useFakeTimers();
		try {
			setGrokBuildTurnDeadlineMs(undefined);
			process.env[GROK_BUILD_TURN_DEADLINE_SECONDS_ENV] = "90";
			let sendRan: (() => void) | undefined;
			const sendStarted = new Promise<void>((resolve) => {
				sendRan = resolve;
			});
			const send = vi.fn(async (_text: string, _options: DeltaOptions) => {
				sendRan?.();
				return {
					wait: () => new Promise<never>(() => undefined),
					cancel: async () => undefined,
				};
			});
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

			const asked = streamGrokBuild(
				model,
				transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			);
			await sendStarted;
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(95_000);
			const failed = await asked.result();
			expect(failed.stopReason).toBe("error");
			expect(failed.errorMessage).toContain("no completion for 90s");
		} finally {
			delete process.env[GROK_BUILD_TURN_DEADLINE_SECONDS_ENV];
			vi.useRealTimers();
		}
	}, 10_000);

	it("lets a pinned deadline win over the env override", async () => {
		vi.useFakeTimers();
		try {
			setGrokBuildTurnDeadlineMs(20);
			process.env[GROK_BUILD_TURN_DEADLINE_SECONDS_ENV] = "90";
			let sendRan: (() => void) | undefined;
			const sendStarted = new Promise<void>((resolve) => {
				sendRan = resolve;
			});
			const send = vi.fn(async (_text: string, _options: DeltaOptions) => {
				sendRan?.();
				return {
					wait: () => new Promise<never>(() => undefined),
					cancel: async () => undefined,
				};
			});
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

			const asked = streamGrokBuild(
				model,
				transcript([{ role: "user", content: "collect the causes", timestamp: 1 }]),
				{ apiKey: "test-key" },
			);
			await sendStarted;
			for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0);
			// The pinned 20ms bound fires inside this second. Had the env won,
			// the turn would still be waiting at 90s and this await would hang.
			await vi.advanceTimersByTimeAsync(1_000);
			const failed = await asked.result();
			expect(failed.stopReason).toBe("error");
			expect(failed.errorMessage).toContain("no completion");
		} finally {
			delete process.env[GROK_BUILD_TURN_DEADLINE_SECONDS_ENV];
			vi.useRealTimers();
		}
	}, 10_000);
});
