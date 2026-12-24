import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChildIsolateHost, type IsolateLaunch } from "../src/isolate/child-host.js";
import { setGrokBuildIsolateHost } from "../src/isolate/index.js";
import { resetGrokBuildSession, setGrokBuildToolSource, streamGrokBuild } from "../src/provider.js";
import { model, transcript } from "./stream-harness.js";

describe("a follow-up steer whose cancelled run keeps streaming", () => {
	const fixturePath = fileURLToPath(new URL("./isolate-fixtures/child.mjs", import.meta.url));
	const fast: IsolateLaunch["limits"] = {
		pingMs: 40,
		pongDeadlineMs: 60,
		confirmDeadlineMs: 30,
		bootMs: 4_000,
		gracefulMs: 80,
	};

	beforeEach(async () => {
		process.env.PI_GROK_BUILD_ISOLATE_FIXTURE = "steer-leak";
		setGrokBuildIsolateHost(createChildIsolateHost({ scriptPath: fixturePath, limits: fast }));
		setGrokBuildToolSource(() => [{ name: "echo", description: "Echo a label" }]);
		await resetGrokBuildSession();
	});

	afterEach(async () => {
		await resetGrokBuildSession();
		delete process.env.PI_GROK_BUILD_ISOLATE_FIXTURE;
		setGrokBuildIsolateHost(undefined);
	});

	function toolResultFor(called: AssistantMessage): AssistantMessage {
		return { ...called, stopReason: "toolUse", timestamp: 2 };
	}

	it("keeps the whole follow-up answer instead of cutting it as a rewrite", async () => {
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
					toolCallId: "tc-1",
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
		const thinking = second.content
			.filter((block) => block.type === "thinking")
			.map((block) => (block.type === "thinking" ? block.thinking : ""))
			.join("");
		const text = second.content
			.filter((block) => block.type === "text")
			.map((block) => (block.type === "text" ? block.text : ""))
			.join("");
		expect(thinking).toBe("Fresh thinking.");
		expect(text).toBe("The real answer.");
	});
});
