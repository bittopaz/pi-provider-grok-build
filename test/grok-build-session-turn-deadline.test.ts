import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { model, transcript } from "./grok-build-stream-harness.js";

const sdk = vi.hoisted(() => ({
	create: vi.fn(),
	storeDirs: [] as string[],
}));

vi.mock("@cursor/sdk", () => ({
	Agent: { create: sdk.create },
	Cursor: { models: { list: vi.fn() } },
	emptyFs: () => ({ kind: "empty-fs" }),
	JsonlLocalAgentStore: class {
		rootDir: string;
		constructor(rootDir: string) {
			sdk.storeDirs.push(rootDir);
			this.rootDir = rootDir;
		}
	},
}));

import { resetGrokBuildSession, streamGrokBuild } from "../src/grok-build-provider.js";
import { setGrokBuildIsolateHost } from "../src/grok-build-isolate.js";
import { createInProcessIsolateHost } from "../src/grok-build-isolate-inprocess.js";
import { TURN_DEADLINE_MS, setGrokBuildTurnDeadlineMs } from "../src/grok-build-session.js";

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
		setGrokBuildTurnDeadlineMs(TURN_DEADLINE_MS);
	});

	it("fails a turn whose run never completes", async () => {
		const send = vi.fn(async (_text: string, _options: DeltaOptions) => ({
			wait: () => new Promise<never>(() => undefined),
			cancel: async () => undefined,
		}));
		sdk.create.mockResolvedValue({
			send,
			getUsage: async () => ({ usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 }, runs: [] }),
			[Symbol.asyncDispose]: async () => undefined,
		});

		const failed = await streamGrokBuild(model, transcript([
			{ role: "user", content: "collect the causes", timestamp: 1 },
		]), { apiKey: "test-key" }).result();

		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toContain("no completion");
	});
});
