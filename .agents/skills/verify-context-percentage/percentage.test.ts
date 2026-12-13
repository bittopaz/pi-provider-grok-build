import { readFileSync } from "node:fs";
import type { Model } from "@earendil-works/pi-ai";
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

import { grokBuildModelFromListItem } from "../../../src/grok-build-models.js";
import { resetGrokBuildSession, setGrokBuildToolSource, streamGrokBuild } from "../../../src/grok-build-provider.js";

type Call = {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens?: number;
};

const SEED = 20261201;
const RANDOM_TURNS = 40;

function publishedWindows(source: string): { windows: Map<string, number>; fallback: number } {
	const table = source.match(/const CONTEXT_WINDOWS[\s\S]*?= \{([\s\S]*?)\n\};/);
	const fallback = source.match(/const FALLBACK_CONTEXT_WINDOW = ([\d_]+);/);
	if (!table?.[1] || !fallback?.[1]) throw new Error("src/grok-build-models.ts no longer has CONTEXT_WINDOWS and FALLBACK_CONTEXT_WINDOW.");
	const windows = new Map<string, number>();
	for (const match of table[1].matchAll(/"([^"]+)"\s*:\s*([\d_]+)/g)) {
		const id = match[1];
		const tokens = match[2];
		if (!id || !tokens) continue;
		windows.set(id, Number(tokens.replaceAll("_", "")));
	}
	if (windows.size === 0) throw new Error("CONTEXT_WINDOWS has no published window.");
	return { windows, fallback: Number(fallback[1].replaceAll("_", "")) };
}

function listedWindow(id: string): number {
	const listed = grokBuildModelFromListItem({ id, displayName: id });
	if (listed.type === "image" || listed.type === "classifier") throw new Error(`${id} is not a chat model`);
	return listed.contextWindow;
}

function call(inputTokens: number, outputTokens: number, extra?: { cacheRead?: number; cacheWrite?: number; reasoning?: number }): Call {
	return {
		inputTokens,
		outputTokens,
		cacheReadTokens: extra?.cacheRead ?? 0,
		cacheWriteTokens: extra?.cacheWrite ?? 0,
		...(extra?.reasoning !== undefined ? { reasoningTokens: extra.reasoning } : {}),
	};
}

function boundaries(window: number): Call[][] {
	const under = Math.max(1, Math.floor(window * 0.6));
	const quarter = Math.max(1, Math.floor(window / 4));
	return [
		[call(under, 1)],
		[call(window, 1)],
		[call(under, 1), call(under, 1)],
		Array.from({ length: 5 }, () => call(quarter, 1)),
		[call(100, 1, { cacheRead: 10_000 }), call(under, 2, { cacheRead: under + 10 })],
		[call(under, 3, { reasoning: 50 }), call(Math.min(under, window - 1), 4, { reasoning: window })],
	];
}

function randomTurns(window: number, count: number, random: () => number): Call[][] {
	const turns: Call[][] = [];
	for (let index = 0; index < count; index += 1) {
		const length = 1 + Math.floor(random() * 6);
		const calls: Call[] = [];
		for (let nth = 0; nth < length; nth += 1) {
			const inputTokens = Math.floor(random() * (window + 1));
			const outputTokens = Math.floor(random() * 1_000);
			const cacheRead = Math.floor(random() * (inputTokens * 2 + 1));
			const reasoning = random() < 0.5 ? Math.floor(random() * window) : undefined;
			calls.push(call(inputTokens, outputTokens, { cacheRead, reasoning }));
		}
		turns.push(calls);
	}
	return turns;
}

function latestTokens(calls: readonly Call[]): number {
	const last = calls.at(-1);
	if (!last) return 0;
	return last.inputTokens + last.outputTokens;
}

function sumTokens(calls: readonly Call[]): number {
	return calls.reduce((sum, entry) => sum + entry.inputTokens + entry.outputTokens, 0);
}

function earlyCompact(window: number, calls: readonly Call[], totalTokens: number): string | undefined {
	const latest = latestTokens(calls);
	const reported = totalTokens / window;
	const latestFill = latest / window;
	if (totalTokens === latest) {
		if (latest < window && totalTokens >= window) {
			return `Pi reads ${totalTokens} / ${window} (${reported}) while the latest call is ${latest} (${latestFill}), still short of the window. The turn's calls add up to ${sumTokens(calls)}.`;
		}
		return undefined;
	}
	if (latest < window && totalTokens >= window) {
		return `Pi reads ${totalTokens} / ${window} and would compact, while the latest call is ${latest}, still short of the ${window} window. The turn's calls add up to ${sumTokens(calls)}.`;
	}
	return `The context percentage is ${totalTokens} / ${window}, and the latest call is ${latest} / ${window}. Those are not the same figure.`;
}

async function finishTurn(windowId: string, window: number, calls: readonly Call[]): Promise<number> {
	sdk.create.mockResolvedValue({
		send: vi.fn(async (_text: string, options: { onDelta?: (event: { update: unknown }) => void }) => {
			calls.forEach((usage, index) => {
				options.onDelta?.({
					update: { type: "model-call-completed", modelCallId: `call-${index}`, usage },
				});
			});
			options.onDelta?.({ update: { type: "text-delta", text: "done" } });
			return { wait: async () => ({ status: "finished", result: "done" }), cancel: async () => undefined };
		}),
		getUsage: async () => {
			throw new Error("billing unavailable");
		},
		[Symbol.asyncDispose]: async () => undefined,
	});
	const chat = {
		...model,
		id: windowId,
		contextWindow: window,
	} satisfies Model<"grok-build-sdk">;
	const message = await streamGrokBuild(chat, transcript([
		{ role: "user", content: `ping ${windowId} ${calls.length}`, timestamp: 1 },
	]), { apiKey: "test-key" }).result();
	expect(message.stopReason).toBe("stop");
	return message.usage.totalTokens;
}

describe("context percentage", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		setGrokBuildToolSource(() => []);
		await resetGrokBuildSession();
	});

	it("stays the latest call divided by the published window", async () => {
		const source = readFileSync(new URL("../../../src/grok-build-models.ts", import.meta.url), "utf8");
		const { windows, fallback } = publishedWindows(source);
		for (const [id, tokens] of windows) {
			expect(listedWindow(id), `${id} lists a window other than the one CONTEXT_WINDOWS publishes`).toBe(tokens);
		}
		expect(listedWindow("not-in-the-table")).toBe(fallback);

		let random = SEED;
		const next = () => {
			random = Math.imul(random ^ (random >>> 15), random | 1);
			random ^= random + Math.imul(random ^ (random >>> 7), 61 | random);
			return ((random ^ (random >>> 14)) >>> 0) / 4294967296;
		};
		const turns: { id: string; window: number; calls: Call[] }[] = [];
		for (const [id, window] of windows) {
			for (const calls of boundaries(window)) turns.push({ id, window, calls });
			for (const calls of randomTurns(window, RANDOM_TURNS, next)) turns.push({ id, window, calls });
		}
		for (const calls of boundaries(fallback)) turns.push({ id: "not-in-the-table", window: fallback, calls });

		const earlyShapes = turns.filter((turn) => latestTokens(turn.calls) < turn.window && sumTokens(turn.calls) >= turn.window);
		expect(earlyShapes.length).toBeGreaterThan(0);

		for (const turn of turns) {
			await resetGrokBuildSession();
			const totalTokens = await finishTurn(turn.id, turn.window, turn.calls);
			const failure = earlyCompact(turn.window, turn.calls, totalTokens);
			if (failure) {
				throw new Error(`${turn.id}: ${failure}`);
			}
		}
	});
});
