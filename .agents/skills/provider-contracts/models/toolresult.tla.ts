// Re-model of src/tool-result.ts. The real module imports node:crypto and
// node:fs, which tla-ts cannot load, so the functions are transcribed here
// line for line with one swap: Buffer becomes TextEncoder and TextDecoder,
// which produce the same UTF-8 bytes. writeHostCopy is replaced by the
// injected fake below. The limit and every loop are the source's own.
// Contract (AGENTS.md): shorten a tool result before its JSON encoding
// exceeds GROK_BUILD_TOOL_RESULT_JSON_LIMIT_BYTES (11000); a result under the
// limit passes through unchanged; the host copy is written when one is
// needed.
const LIMIT = 11_000;

const jsonBytes = (text: string): number => new TextEncoder().encode(JSON.stringify(text)).length;

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

// TextDecoder is not in tla-ts's runtime; this decoder is equivalent for the
// well-formed sequences clipStart and clipEnd produce (they never split one).
function decodeUtf8(bytes: Uint8Array): string {
	let out = "";
	let i = 0;
	while (i < bytes.length) {
		const b = bytes[i]!;
		if (b < 0x80) {
			out += String.fromCharCode(b);
			i += 1;
		} else if (b < 0xe0) {
			out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1]! & 0x3f));
			i += 2;
		} else if (b < 0xf0) {
			out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i + 1]! & 0x3f) << 6) | (bytes[i + 2]! & 0x3f));
			i += 3;
		} else {
			const cp = ((b & 0x07) << 18) | ((bytes[i + 1]! & 0x3f) << 12) | ((bytes[i + 2]! & 0x3f) << 6) | (bytes[i + 3]! & 0x3f);
			const v = cp - 0x10000;
			out += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
			i += 4;
		}
	}
	return out;
}

function clipStart(text: string, maxBytes: number): string {
	const buf = new TextEncoder().encode(text);
	if (buf.length <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) end -= 1;
	return decodeUtf8(buf.subarray(0, end));
}

function clipEnd(text: string, maxBytes: number): string {
	const buf = new TextEncoder().encode(text);
	if (buf.length <= maxBytes) return text;
	let start = buf.length - maxBytes;
	while (start < buf.length && (buf[start]! & 0b1100_0000) === 0b1000_0000) start += 1;
	return decodeUtf8(buf.subarray(start));
}

function fit(text: string): string {
	let bytes = byteLength(text);
	let out = text;
	while (jsonBytes(out) > LIMIT && bytes > 0) {
		bytes = Math.floor(bytes / 2);
		out = clipStart(text, bytes);
	}
	return out;
}

function toolResultText(text: string, save: (text: string) => string): string {
	if (jsonBytes(text) <= LIMIT) return text;
	const bytes = byteLength(text);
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
		if (jsonBytes(preview) <= LIMIT || budget === 0) break;
		budget = Math.floor(budget / 2);
	}
	return fit(preview);
}

// backslash and newline are left out: JSON escapes them exactly like quote
// (every escape doubles the encoded size), so they add cost, not coverage.
type Kind = "ascii" | "accent" | "emoji" | "quote";

const UNITS: Record<Kind, string> = {
	ascii: "a",
	accent: "\u00e9",
	emoji: "\ud83d\ude00",
	quote: "\"",
};

// Base counts put the JSON size across the 11000-byte limit around n in -1, 1 and 3.
const BASES: Record<Kind, number> = {
	ascii: 10_997,
	accent: 5_498,
	emoji: 2_749,
	quote: 5_498,
};

let text = "";
let result = "";
let wasSmall = false;
let savedCount = 0;
let saveFailed = false;
let delivered = false;

// n is -1, 1 or 3 so every kind crosses the 11000-byte JSON limit in both
// directions: the base counts put the encoded size at 10994-11000 bytes, and
// one unit above the base pushes emoji and quote over while ascii and accent
// need three.
export const deliver = (kind: Kind, n: -1 | 1 | 3, fail: boolean) => {
	const unit = UNITS[kind];
	const base = BASES[kind];
	if (base + n < 0) return;
	delivered = true;
	text = unit.repeat(base + n);
	saveFailed = fail;
	savedCount = 0;
	wasSmall = jsonBytes(text) <= LIMIT;
	result = toolResultText(text, (copy: string) => {
		if (saveFailed) throw new Error("no space left on device");
		savedCount += 1;
		return "/tmp/host-copy.txt";
	});
};

export const resultAlwaysFits = () => jsonBytes(result) <= LIMIT;

export const smallPassesThrough = () => !wasSmall || result === text;

export const saveCalledOnceWhenOver = () => !delivered || wasSmall || savedCount === (saveFailed ? 0 : 1);

export const saveNeverCalledWhenSmall = () => !wasSmall || savedCount === 0;
