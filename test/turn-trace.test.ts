import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		appendFile: async (
			path: Parameters<typeof actual.appendFile>[0],
			data: Parameters<typeof actual.appendFile>[1],
			options?: Parameters<typeof actual.appendFile>[2],
		) => {
			if (String(data).includes('"phase":"end"'))
				await new Promise((resolve) => setTimeout(resolve, 50));
			return actual.appendFile(path, data, options);
		},
	};
});

import {
	grokBuildTurnTraceEnabled,
	grokBuildTurnTraceFile,
	traceGrokBuildTurn,
} from "../src/turn-trace.js";

type Env = Record<string, string | undefined>;

let dir: string | undefined;

async function logFile(): Promise<string> {
	dir ??= await mkdtemp(join(tmpdir(), "grok-build-turn-trace-"));
	return join(dir, "trace.jsonl");
}

async function lines(file: string): Promise<Array<Record<string, unknown>>> {
	const text = await readFile(file, "utf8");
	return text
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(async () => {
	if (!dir) return;
	await rm(dir, { recursive: true, force: true });
	dir = undefined;
});

describe("grokBuildTurnTraceEnabled", () => {
	it("is off without the flag and rejects explicit falsy values", () => {
		const off: Env[] = [
			{},
			{ PI_GROK_BUILD_TURN_TRACE: "" },
			{ PI_GROK_BUILD_TURN_TRACE: "0" },
			{ PI_GROK_BUILD_TURN_TRACE: "false" },
			{ PI_GROK_BUILD_TURN_TRACE: " off " },
		];
		for (const env of off) expect(grokBuildTurnTraceEnabled(env)).toBe(false);
	});

	it("treats any other value as on", () => {
		expect(grokBuildTurnTraceEnabled({ PI_GROK_BUILD_TURN_TRACE: "1" })).toBe(true);
	});

	it("ignores the pre-rename PI_CURSOR names", () => {
		expect(grokBuildTurnTraceEnabled({ PI_CURSOR_TURN_TRACE: "1" })).toBe(false);
		expect(
			grokBuildTurnTraceFile({ PI_CURSOR_TURN_TRACE_FILE: " /legacy/trace.jsonl " }),
		).toContain("pi-grok-build-turn-trace.jsonl");
	});

	it("accepts the new PI_GROK_BUILD names and still honors the legacy PI_CURSOR ones", () => {
		expect(grokBuildTurnTraceEnabled({ PI_GROK_BUILD_TURN_TRACE: "1" })).toBe(true);
		expect(grokBuildTurnTraceEnabled({ PI_GROK_BUILD_TURN_TRACE: "off" })).toBe(false);
		expect(grokBuildTurnTraceFile({ PI_GROK_BUILD_TURN_TRACE_FILE: " /new/trace.jsonl " })).toBe(
			"/new/trace.jsonl",
		);
		expect(grokBuildTurnTraceFile({ PI_GROK_BUILD_TURN_TRACE_FILE: " /legacy/trace.jsonl " })).toBe(
			"/legacy/trace.jsonl",
		);
	});
});

describe("grokBuildTurnTraceFile", () => {
	it("defaults to the temp directory", () => {
		const temp = process.platform === "win32" ? tmpdir() : "/tmp";
		expect(grokBuildTurnTraceFile({})).toBe(join(temp, "pi-grok-build-turn-trace.jsonl"));
	});

	it("uses a set file path", () => {
		expect(grokBuildTurnTraceFile({ PI_GROK_BUILD_TURN_TRACE_FILE: " /custom/trace.jsonl " })).toBe(
			"/custom/trace.jsonl",
		);
	});
});

describe("traceGrokBuildTurn", () => {
	it("writes nothing while the trace is off", async () => {
		const file = await logFile();
		const env: Env = { PI_GROK_BUILD_TURN_TRACE: "0", PI_GROK_BUILD_TURN_TRACE_FILE: file };
		await traceGrokBuildTurn("open", {}, 0, env);
		await expect(readFile(file)).rejects.toThrow();
	});

	it("records the silent gap before the first delta and the short burst that follows", async () => {
		const file = await logFile();
		const env: Env = { PI_GROK_BUILD_TURN_TRACE: "1", PI_GROK_BUILD_TURN_TRACE_FILE: file };
		const opened = 1_700_000_000_000;
		await traceGrokBuildTurn("open", { model: "grok-4.7" }, opened, env);
		await traceGrokBuildTurn("send-start", {}, opened + 20, env);
		await traceGrokBuildTurn("send-end", {}, opened + 40, env);
		await traceGrokBuildTurn("delta", { type: "thinking-delta" }, opened + 316_000, env);
		await traceGrokBuildTurn("delta", { type: "thinking-delta" }, opened + 316_400, env);
		await traceGrokBuildTurn("close", { reason: "toolUse" }, opened + 316_800, env);
		const written = await lines(file);
		expect(written.map((line) => line.event)).toEqual([
			"open",
			"send-start",
			"send-end",
			"delta",
			"delta",
			"close",
		]);
		expect(written[3]).toMatchObject({
			event: "delta",
			type: "thinking-delta",
			phase: "start",
			elapsedMs: 316_000,
			sinceMs: 315_960,
		});
		expect(written[4]).toMatchObject({
			event: "delta",
			type: "thinking-delta",
			phase: "end",
			count: 2,
			spanMs: 400,
		});
		expect(written[5]).toMatchObject({ event: "close", reason: "toolUse", elapsedMs: 316_800 });
		expect(written.every((line) => !("text" in line))).toBe(true);
	});

	it("names its process and turn on every line", async () => {
		const file = await logFile();
		const env: Env = { PI_GROK_BUILD_TURN_TRACE: "1", PI_GROK_BUILD_TURN_TRACE_FILE: file };
		const opened = 1_700_000_000_000;
		await traceGrokBuildTurn("open", { model: "grok-4.7" }, opened, env);
		await traceGrokBuildTurn("send-start", {}, opened + 10, env);
		await traceGrokBuildTurn("open", { model: "grok-4.7" }, opened + 20, env);
		await traceGrokBuildTurn("send-start", {}, opened + 30, env);
		const written = await lines(file);
		// The turn counter is module state, so earlier tests in this file may
		// have advanced it: assert the grouping, not the absolute number.
		const first = written[0]?.turn;
		expect(typeof first).toBe("number");
		expect(written.map((line) => line.turn)).toEqual([
			first,
			first,
			(first as number) + 1,
			(first as number) + 1,
		]);
		expect(written.every((line) => line.pid === process.pid)).toBe(true);
	});
});
