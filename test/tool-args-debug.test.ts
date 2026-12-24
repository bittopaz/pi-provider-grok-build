import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	grokBuildToolArgsDebugEnabled,
	grokBuildToolArgsDebugFile,
	logGrokBuildToolArgs,
} from "../src/tool-args-debug.js";

type Env = Record<string, string | undefined>;

let dir: string | undefined;

async function logFile(): Promise<string> {
	dir ??= await mkdtemp(join(tmpdir(), "grok-build-tool-args-debug-"));
	return join(dir, "debug.jsonl");
}

afterEach(async () => {
	if (!dir) return;
	await rm(dir, { recursive: true, force: true });
	dir = undefined;
});

describe("grokBuildToolArgsDebugEnabled", () => {
	it("is off without the flag and rejects explicit falsy values", () => {
		const off: Env[] = [
			{},
			{ PI_GROK_BUILD_TOOL_ARGS_DEBUG: "" },
			{ PI_GROK_BUILD_TOOL_ARGS_DEBUG: "0" },
			{ PI_GROK_BUILD_TOOL_ARGS_DEBUG: "FALSE" },
			{ PI_GROK_BUILD_TOOL_ARGS_DEBUG: " off " },
		];
		for (const env of off) expect(grokBuildToolArgsDebugEnabled(env)).toBe(false);
	});

	it("treats any other value as on", () => {
		expect(grokBuildToolArgsDebugEnabled({ PI_GROK_BUILD_TOOL_ARGS_DEBUG: "1" })).toBe(true);
		expect(grokBuildToolArgsDebugEnabled({ PI_GROK_BUILD_TOOL_ARGS_DEBUG: "yes" })).toBe(true);
	});

	it("ignores the pre-rename PI_CURSOR names", () => {
		expect(grokBuildToolArgsDebugEnabled({ PI_CURSOR_TOOL_ARGS_DEBUG: "1" })).toBe(false);
		expect(
			grokBuildToolArgsDebugFile({ PI_CURSOR_TOOL_ARGS_DEBUG_FILE: " /legacy/log.jsonl " }),
		).toContain("grok-build-tool-args-debug.jsonl");
	});

	it("accepts the new PI_GROK_BUILD names and still honors the legacy PI_CURSOR ones", () => {
		expect(grokBuildToolArgsDebugEnabled({ PI_GROK_BUILD_TOOL_ARGS_DEBUG: "1" })).toBe(true);
		expect(grokBuildToolArgsDebugEnabled({ PI_GROK_BUILD_TOOL_ARGS_DEBUG: "off" })).toBe(false);
		expect(
			grokBuildToolArgsDebugFile({ PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE: " /new/log.jsonl " }),
		).toBe("/new/log.jsonl");
		expect(
			grokBuildToolArgsDebugFile({ PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE: " /legacy/log.jsonl " }),
		).toBe("/legacy/log.jsonl");
		expect(grokBuildToolArgsDebugFile({})).toContain("grok-build-tool-args-debug.jsonl");
	});
});

describe("grokBuildToolArgsDebugFile", () => {
	it("defaults to the temp directory", () => {
		const dir = process.platform === "win32" ? tmpdir() : "/tmp";
		expect(grokBuildToolArgsDebugFile({})).toBe(join(dir, "grok-build-tool-args-debug.jsonl"));
	});

	it("uses a set file path", () => {
		expect(
			grokBuildToolArgsDebugFile({ PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE: " /custom/log.jsonl " }),
		).toBe("/custom/log.jsonl");
	});
});

describe("logGrokBuildToolArgs", () => {
	it("writes nothing while debugging is off, whatever the target file says", async () => {
		const file = await logFile();
		const env: Env = {
			PI_GROK_BUILD_TOOL_ARGS_DEBUG: "0",
			PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE: file,
		};
		await logGrokBuildToolArgs({ toolCallId: "a", name: "edit", raw: {}, translated: {} }, env);
		await expect(readFile(file)).rejects.toThrow();
	});

	it("appends one JSON line per call with raw and translated arguments", async () => {
		const file = await logFile();
		const env: Env = {
			PI_GROK_BUILD_TOOL_ARGS_DEBUG: "1",
			PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE: file,
		};
		await logGrokBuildToolArgs(
			{
				toolCallId: "a",
				name: "edit",
				raw: { file_path: "x", edits: [] },
				translated: { path: "x", edits: [] },
			},
			env,
		);
		await logGrokBuildToolArgs(
			{ toolCallId: "b", name: "edit", raw: { edits: [] }, translated: { edits: [] } },
			env,
		);
		const lines = (await readFile(file, "utf8")).trim().split("\n");
		expect(lines).toHaveLength(2);
		// biome-ignore lint/style/noNonNullAssertion: guarded by the toHaveLength assertion above
		const first = JSON.parse(lines[0]!) as Record<string, unknown>;
		expect(first).toMatchObject({
			toolCallId: "a",
			name: "edit",
			raw: { file_path: "x", edits: [] },
			translated: { path: "x", edits: [] },
		});
		expect(typeof first.time).toBe("string");
		// biome-ignore lint/style/noNonNullAssertion: guarded by the toHaveLength assertion above
		expect((JSON.parse(lines[1]!) as Record<string, unknown>).raw).toEqual({ edits: [] });
	});

	it("records a non-object delivery untouched in raw and the empty translation piArguments falls back to", async () => {
		const file = await logFile();
		const env: Env = {
			PI_GROK_BUILD_TOOL_ARGS_DEBUG: "1",
			PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE: file,
		};
		await logGrokBuildToolArgs(
			{ toolCallId: "c", name: "edit", raw: '{"edits":', translated: {} },
			env,
		);
		const entry = JSON.parse((await readFile(file, "utf8")).trim()) as Record<string, unknown>;
		expect(entry.raw).toBe('{"edits":');
		expect(entry.translated).toEqual({});
	});

	it("marks a rejected line whose call never reached Pi", async () => {
		const file = await logFile();
		const env: Env = {
			PI_GROK_BUILD_TOOL_ARGS_DEBUG: "1",
			PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE: file,
		};
		await logGrokBuildToolArgs(
			{ toolCallId: "d", name: "grep", raw: {}, translated: {}, rejected: true },
			env,
		);
		const entry = JSON.parse((await readFile(file, "utf8")).trim()) as Record<string, unknown>;
		expect(entry.rejected).toBe(true);
	});
});
