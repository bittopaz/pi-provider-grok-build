import { beforeEach, describe, expect, it, vi } from "vitest";
import { model, transcript } from "./stream-harness.js";

const sdk = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@cursor/sdk", () => ({
	Agent: { create: sdk.create },
	Cursor: { models: { list: vi.fn() } },
	JsonlLocalAgentStore: class {
		// biome-ignore lint/complexity/noUselessConstructor: types the mock's construction signature
		constructor(_r: string) {}
	},
}));

import { setGrokBuildIsolateHost } from "../src/isolate/index.js";
import { createInProcessIsolateHost } from "../src/isolate/inprocess.js";
import { resetGrokBuildSession, setGrokBuildToolSource, streamGrokBuild } from "../src/provider.js";

setGrokBuildIsolateHost(createInProcessIsolateHost());

type Execute = (args: Record<string, unknown>, context: { toolCallId: string }) => Promise<unknown>;
type Options = {
	onDelta?: (e: { update: { type: string; callCount?: number } }) => void;
	local?: { customTools?: { grep?: { execute: Execute } } };
};
const GREP = {
	name: "grep",
	description: "g",
	inputSchema: {
		type: "object",
		properties: { pattern: { type: "string" } },
		required: ["pattern"],
	},
};

describe("empty-args rejection and the announced count matrix", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		setGrokBuildToolSource(() => []);
		await resetGrokBuildSession();
	});
	function agent(send: ReturnType<typeof vi.fn>) {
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
	function turn() {
		return streamGrokBuild(model, transcript([{ role: "user", content: "x", timestamp: 1 }]), {
			apiKey: "k",
		}).result();
	}

	const cases: Array<[string, number, number, number]> = [
		// label, callCount, rejections, valid parks
		["listed2 rej1 park1 (intended)", 2, 1, 1],
		["listed1 rej1 park1 (count->0)", 1, 1, 1],
		["listed2 rej2 park1 (count->0)", 2, 2, 1],
		["listed3 rej1 park2", 3, 1, 2],
		["listed3 rej2 park1 (count->0)", 3, 2, 1],
		["listed2 rej0 park2 (control)", 2, 0, 2],
	];

	for (const [label, callCount, rejections, parks] of cases) {
		it(label, async () => {
			setGrokBuildToolSource(() => [GREP]);
			const send = vi.fn(async (_t: string, options: Options) => {
				const ex = options.local?.customTools?.grep?.execute;
				if (!ex) throw new Error("no grep");
				options.onDelta?.({ update: { type: "step-started" } });
				options.onDelta?.({ update: { type: "tool-requests-listed", callCount } });
				for (let i = 0; i < parks; i++) ex({ pattern: `p${i}` }, { toolCallId: `good-${i}` });
				for (let i = 0; i < rejections; i++) ex({}, { toolCallId: `bad-${i}` });
				return { wait: () => new Promise<never>(() => undefined), cancel: async () => undefined };
			});
			agent(send);
			const t0 = Date.now();
			const message = await turn();
			const elapsed = Date.now() - t0;
			console.log(
				`${label}: elapsed=${elapsed}ms stop=${message.stopReason} calls=${(message.content as { id?: string }[]).filter((b) => b.id).length}`,
			);
			expect(message.stopReason).toBe("toolUse");
			expect(elapsed, label).toBeLessThan(2_000);
		});
	}
});
