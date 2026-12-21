import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { grokBuildTempDir } from "./temp-paths.js";

/**
 * Grok Build spills a custom tool result whose JSON exceeds 12KB onto an in-memory
 * `/tmp` and shows the model `/tmp/<uuid>.txt`. That mount shadows the host
 * `/tmp`, so a later shell open fails. Stay under this encoded size instead.
 */
export const GROK_BUILD_TOOL_RESULT_JSON_LIMIT_BYTES = 11_000;

export function grokBuildToolResultText(text: string, save: (text: string) => string = writeHostCopy): string {
	if (jsonBytes(text) <= GROK_BUILD_TOOL_RESULT_JSON_LIMIT_BYTES) return text;
	const bytes = Buffer.byteLength(text, "utf8");
	let note: string;
	try {
		const file = save(text);
		note = `Host copy: ${file} (${bytes} bytes). Read this path. An in-memory /tmp/<uuid>.txt path is not a file the shell can open.`;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		note = `Could not save a host copy (${bytes} bytes): ${reason}. An in-memory /tmp/<uuid>.txt path is not a file the shell can open.`;
	}
	let budget = 3_000;
	let preview = text;
	for (;;) {
		preview = `${note}\n${clipStart(text, budget)}\n---\n${clipEnd(text, budget)}`;
		if (jsonBytes(preview) <= GROK_BUILD_TOOL_RESULT_JSON_LIMIT_BYTES || budget === 0) break;
		budget = Math.floor(budget / 2);
	}
	return fit(preview);
}

function writeHostCopy(text: string): string {
	const dir = grokBuildTempDir("tool-output");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${randomUUID()}.txt`);
	writeFileSync(file, text);
	return file;
}

function fit(text: string): string {
	let bytes = Buffer.byteLength(text, "utf8");
	let out = text;
	while (jsonBytes(out) > GROK_BUILD_TOOL_RESULT_JSON_LIMIT_BYTES && bytes > 0) {
		bytes = Math.floor(bytes / 2);
		out = clipStart(text, bytes);
	}
	return out;
}

function jsonBytes(text: string): number {
	return Buffer.byteLength(JSON.stringify(text), "utf8");
}

function clipStart(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) end -= 1;
	return buf.subarray(0, end).toString("utf8");
}

function clipEnd(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let start = buf.length - maxBytes;
	while (start < buf.length && (buf[start] & 0b1100_0000) === 0b1000_0000) start += 1;
	return buf.subarray(start).toString("utf8");
}
