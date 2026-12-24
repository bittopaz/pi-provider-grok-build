import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { setGrokBuildIsolateHost } from "../src/isolate/index.js";
import { createChildIsolateHost } from "../src/isolate/child-host.js";
import { resetGrokBuildSession, streamGrokBuild } from "../src/provider.js";
import { model, transcript } from "./stream-harness.js";

const fixturePath = fileURLToPath(new URL("./isolate-fixtures/child.mjs", import.meta.url));

function deadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function textOf(message: { content: readonly { type: string; text?: string }[] }): string {
	return message.content
		.flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
		.join("");
}

describe("isolate session", () => {
	let logDir: string | undefined;

	afterEach(async () => {
		delete process.env.PI_GROK_BUILD_ISOLATE_FIXTURE;
		delete process.env.PI_GROK_BUILD_ISOLATE_SPAWN_LOG;
		setGrokBuildIsolateHost(undefined);
		await resetGrokBuildSession();
		if (logDir) await rm(logDir, { recursive: true, force: true });
		logDir = undefined;
	});

	// Test fallback for the unforceable live wedge: a fixture child spins mid-turn,
	// the turn fails, and the next turn runs on a fresh isolate.
	it("fails a wedged turn and completes the next turn on a fresh isolate", async () => {
		logDir = await mkdtemp(join(tmpdir(), "pi-grok-build-spawn-log-"));
		const logPath = join(logDir, "pids");
		process.env.PI_GROK_BUILD_ISOLATE_SPAWN_LOG = logPath;
		setGrokBuildIsolateHost(
			createChildIsolateHost({
				scriptPath: fixturePath,
				limits: {
					pingMs: 40,
					pongDeadlineMs: 60,
					confirmDeadlineMs: 30,
					bootMs: 4_000,
					gracefulMs: 100,
				},
			}),
		);

		process.env.PI_GROK_BUILD_ISOLATE_FIXTURE = "session-wedge";
		const wedged = await deadline(
			streamGrokBuild(
				model,
				transcript([{ role: "user", content: "wedge this turn", timestamp: 1 }]),
				{ apiKey: "test-key" },
			).result(),
			8_000,
			"wedged turn",
		);
		expect(wedged.stopReason).toBe("error");
		expect(wedged.errorMessage).toMatch(/fresh agent/);

		process.env.PI_GROK_BUILD_ISOLATE_FIXTURE = "session-ok";
		const fresh = await deadline(
			streamGrokBuild(model, transcript([{ role: "user", content: "try again", timestamp: 2 }]), {
				apiKey: "test-key",
			}).result(),
			8_000,
			"fresh turn",
		);
		expect(fresh.stopReason).toBe("stop");
		expect(textOf(fresh)).toContain("fresh-ok");

		const pids = (await readFile(logPath, "utf8"))
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0);
		expect(new Set(pids).size).toBeGreaterThanOrEqual(2);
	});
});
