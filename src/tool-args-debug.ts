import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const GROK_BUILD_TOOL_ARGS_DEBUG_ENV = "PI_GROK_BUILD_TOOL_ARGS_DEBUG";
export const GROK_BUILD_TOOL_ARGS_DEBUG_FILE_ENV = "PI_GROK_BUILD_TOOL_ARGS_DEBUG_FILE";

const DISABLED_VALUES = new Set(["", "0", "false", "no", "off"]);

export interface GrokBuildToolArgsDebugEntry {
	toolCallId: string;
	name: string;
	/** Arguments as the Grok Build agent delivered them, before translation. */
	raw: unknown;
	/** Arguments Pi receives, after file_path becomes path and write contents becomes content. */
	translated: Record<string, unknown>;
	/** True when the delivered arguments were empty and the call was answered directly without reaching Pi. */
	rejected?: boolean;
}

export function grokBuildToolArgsDebugFile(
	env: Record<string, string | undefined> = process.env,
): string {
	const override = env[GROK_BUILD_TOOL_ARGS_DEBUG_FILE_ENV]?.trim();
	if (override) return override;
	const dir = process.platform === "win32" ? tmpdir() : "/tmp";
	return join(dir, "grok-build-tool-args-debug.jsonl");
}

export function grokBuildToolArgsDebugEnabled(
	env: Record<string, string | undefined> = process.env,
): boolean {
	const value = env[GROK_BUILD_TOOL_ARGS_DEBUG_ENV];
	return value !== undefined && !DISABLED_VALUES.has(value.trim().toLowerCase());
}

// One JSON line per custom tool call while debugging is on. The lines record
// full tool arguments, so the log stays opt-in and a failed write never
// disturbs the tool call it records.
export function logGrokBuildToolArgs(
	entry: GrokBuildToolArgsDebugEntry,
	env: Record<string, string | undefined> = process.env,
): Promise<void> {
	if (!grokBuildToolArgsDebugEnabled(env)) return Promise.resolve();
	const line = `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`;
	return appendFile(grokBuildToolArgsDebugFile(env), line, "utf8").catch(() => undefined);
}
