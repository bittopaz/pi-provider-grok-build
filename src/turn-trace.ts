import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GROK_BUILD_TEMP_PREFIX } from "./temp-paths.js";

export const GROK_BUILD_TURN_TRACE_ENV = "PI_GROK_BUILD_TURN_TRACE";
export const GROK_BUILD_TURN_TRACE_FILE_ENV = "PI_GROK_BUILD_TURN_TRACE_FILE";

const DISABLED_VALUES = new Set(["", "0", "false", "no", "off"]);
const DELTA_GAP_MS = 1_000;

export function grokBuildTurnTraceFile(
	env: Record<string, string | undefined> = process.env,
): string {
	const override = env[GROK_BUILD_TURN_TRACE_FILE_ENV]?.trim();
	if (override) return override;
	const dir = process.platform === "win32" ? tmpdir() : "/tmp";
	return join(dir, `${GROK_BUILD_TEMP_PREFIX}turn-trace.jsonl`);
}

export function grokBuildTurnTraceEnabled(
	env: Record<string, string | undefined> = process.env,
): boolean {
	const value = env[GROK_BUILD_TURN_TRACE_ENV];
	return value !== undefined && !DISABLED_VALUES.has(value.trim().toLowerCase());
}

type TraceValue = string | number | boolean | null;

interface Burst {
	type: string;
	start: number;
	last: number;
	count: number;
}

let openedAt = 0;
let turnNo = 0;
let lastEmit = 0;
let burst: Burst | undefined;
let pendingAppend: Promise<void> = Promise.resolve();

function writeLine(
	event: string,
	fields: Record<string, TraceValue>,
	now: number,
	env: Record<string, string | undefined>,
): Promise<void> {
	const line = `${JSON.stringify({
		time: new Date(now).toISOString(),
		// Every provider process appends to one shared file, so each line
		// names its process and turn. pid separates the interleaved streams
		// and turn groups one process's lines without clock matching.
		pid: process.pid,
		turn: turnNo,
		elapsedMs: now - openedAt,
		sinceMs: now - lastEmit,
		event,
		...fields,
	})}\n`;
	lastEmit = now;
	const file = grokBuildTurnTraceFile(env);
	const append = pendingAppend.then(() => appendFile(file, line, "utf8").catch(() => undefined));
	pendingAppend = append;
	return append;
}

function endBurst(env: Record<string, string | undefined>): Promise<void> | undefined {
	const current = burst;
	burst = undefined;
	if (!current || (current.count === 1 && current.last === current.start)) return undefined;
	return writeLine(
		"delta",
		{
			type: current.type,
			phase: "end",
			count: current.count,
			spanMs: current.last - current.start,
		},
		current.last,
		env,
	);
}

// One JSON line per milestone while debugging is on. Delta text stays out of
// the line. A burst of the same delta shares a start line and, once it lasts,
// an end line with the count and span. sinceMs is the gap before this line,
// which is the part of durationMs the session file does not record. A failed
// write is swallowed.
export function traceGrokBuildTurn(
	event: string,
	fields: Record<string, TraceValue> = {},
	now = Date.now(),
	env: Record<string, string | undefined> = process.env,
): Promise<void> {
	if (!grokBuildTurnTraceEnabled(env)) return Promise.resolve();
	if (event === "open") {
		turnNo += 1;
		openedAt = now;
		lastEmit = now;
		burst = undefined;
		return writeLine("open", fields, now, env);
	}
	if (event === "delta") {
		const type = typeof fields.type === "string" ? fields.type : "";
		if (burst && burst.type === type && now - burst.last < DELTA_GAP_MS) {
			burst.last = now;
			burst.count += 1;
			return Promise.resolve();
		}
		const ended = endBurst(env);
		burst = { type, start: now, last: now, count: 1 };
		const started = writeLine("delta", { type, phase: "start" }, now, env);
		return ended ? Promise.all([ended, started]).then(() => undefined) : started;
	}
	const ended = endBurst(env);
	const written = writeLine(event, fields, now, env);
	return ended ? Promise.all([ended, written]).then(() => undefined) : written;
}
