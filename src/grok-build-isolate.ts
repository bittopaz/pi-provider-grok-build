import {
	InteractionUpdateSchema,
	type AgentUsage,
	type InteractionUpdate,
	type ModelSelection,
	type RunResult,
	type SDKCustomToolContent,
	type SDKCustomToolResult,
	type SDKImage,
	type SDKJsonValue,
	type SDKUserMessage,
	type TokenUsage,
} from "@cursor/sdk";

export type IsolateDeathReason = "wedged" | "stalled" | "crashed" | "boot" | "protocol";

export class IsolateUnavailableError extends Error {
	readonly reason: IsolateDeathReason;

	constructor(reason: IsolateDeathReason, detail: string) {
		super(`${detail} The session can retry on a fresh agent.`);
		this.name = "IsolateUnavailableError";
		this.reason = reason;
	}
}

export type IsolateEvent =
	| { kind: "wedged"; detail: string }
	| { kind: "crashed"; detail: string }
	| { kind: "protocol"; detail: string };

export type IsolateTool = {
	description: string;
	inputSchema?: Record<string, SDKJsonValue>;
	execute(args: Record<string, SDKJsonValue>, context: { toolCallId?: string }): Promise<SDKCustomToolResult>;
};

export type SteerOutcome =
	| "complete_delivered"
	| "revert_to_followup"
	| { outcome: "queued"; run?: GrokBuildIsolateRun };

export type GrokBuildIsolateRun = {
	readonly id: string;
	wait(): Promise<RunResult>;
	cancel(): Promise<void>;
	steer?(text: string): Promise<SteerOutcome>;
};

export type GrokBuildIsolate = {
	readonly storeDir: string;
	readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	send(message: string | SDKUserMessage, options: {
		model: ModelSelection;
		onDelta: (update: InteractionUpdate) => void;
		customTools?: Record<string, IsolateTool>;
	}): Promise<GrokBuildIsolateRun>;
	getUsage(): Promise<AgentUsage | undefined>;
	dispose(): Promise<void>;
	kill(reason: string): void;
	onEvent(listener: (event: IsolateEvent) => void): void;
};

export type IsolateInit = {
	apiKey: string;
	model: ModelSelection;
	mcp: boolean;
	cwd: string;
};

export type GrokBuildIsolateHost = {
	acquire(init: IsolateInit): Promise<GrokBuildIsolate>;
};

export type IsolateClocks = {
	pingMs: number;
	pongDeadlineMs: number;
	confirmDeadlineMs: number;
	bootMs: number;
	gracefulMs: number;
};

export const DEFAULT_ISOLATE_CLOCKS: IsolateClocks = {
	pingMs: 5_000,
	pongDeadlineMs: 10_000,
	confirmDeadlineMs: 2_000,
	// The SDK's Agent.create waits out its own ten-second model catalog ceiling
	// before creating the agent unchecked. A boot budget below that kills healthy
	// boots on a slow network, so it must clear the ceiling with room to spawn.
	bootMs: 15_000,
	gracefulMs: 2_000,
};

export type IsolateToolSpec = {
	name: string;
	description: string;
	inputSchema?: Record<string, SDKJsonValue>;
};

export type ParentToChild =
	| { kind: "create"; id: string; apiKey: string; model: ModelSelection; mcp: boolean; cwd: string; storeDir: string }
	| { kind: "send"; id: string; message: string | SDKUserMessage; model: ModelSelection; tools: IsolateToolSpec[] }
	| { kind: "cancel"; id: string; runId: string }
	| { kind: "steer"; id: string; runId: string; text: string }
	| { kind: "tool-result"; id: string; callId: string; result?: SDKCustomToolResult; error?: string }
	| { kind: "get-usage"; id: string }
	| { kind: "ping"; id: string; seq: number }
	| { kind: "dispose"; id: string };

export type ChildToParent =
	| { kind: "ready"; id: string }
	| { kind: "sent"; id: string; runId: string; canSteer: boolean }
	| { kind: "delta"; id: string; update: InteractionUpdate }
	| { kind: "tool-execute"; id: string; callId: string; toolCallId?: string; name: string; args: Record<string, SDKJsonValue> }
	| { kind: "run-settled"; id: string; runId: string; result: RunResult }
	| { kind: "steer-ack"; id: string; outcome: "complete_delivered" | "revert_to_followup" | "queued"; runId?: string }
	| { kind: "usage"; id: string; usage: AgentUsage }
	| { kind: "pong"; id: string; seq: number }
	| { kind: "fail"; id: string; message: string }
	| { kind: "disposed"; id: string }
	| { kind: "cancel-ack"; id: string };

let hostOverride: GrokBuildIsolateHost | undefined;
let clockOverrides: Partial<IsolateClocks> = {};
let scriptOverride: string | undefined;
let cached: GrokBuildIsolateHost | undefined;
let warned = false;

function resetProbeCache(): void {
	cached = undefined;
	warned = false;
}

export function setGrokBuildIsolateHost(host: GrokBuildIsolateHost | undefined): void {
	hostOverride = host;
}

export function setGrokBuildIsolateClocks(clocks: Partial<IsolateClocks>): void {
	clockOverrides = { ...clocks };
	resetProbeCache();
}

export function setGrokBuildIsolateScript(scriptPath: string | undefined): void {
	scriptOverride = scriptPath;
	resetProbeCache();
}

export function currentIsolateClocks(limits?: Partial<IsolateClocks>): IsolateClocks {
	return { ...DEFAULT_ISOLATE_CLOCKS, ...clockOverrides, ...limits };
}

export function grokBuildIsolateHost(): GrokBuildIsolateHost {
	if (hostOverride) return hostOverride;
	if (!cached) cached = createProbingHost();
	return cached;
}

function createProbingHost(): GrokBuildIsolateHost {
	let selected: GrokBuildIsolateHost | undefined;
	let inflight: Promise<GrokBuildIsolate> | undefined;
	const host: GrokBuildIsolateHost = {
		acquire(init) {
			if (selected) return selected.acquire(init);
			if (inflight) {
				return inflight.then(
					() => host.acquire(init),
					() => host.acquire(init),
				);
			}
			const box: { settled?: Promise<GrokBuildIsolate> } = {};
			const settled = chooseFirst(init).then((outcome) => {
				if (outcome.host) selected = outcome.host;
				return outcome.isolate;
			}).finally(() => {
				if (inflight === box.settled) inflight = undefined;
			});
			box.settled = settled;
			inflight = settled;
			return settled;
		},
	};
	return host;
}

async function chooseFirst(init: IsolateInit): Promise<{ host?: GrokBuildIsolateHost; isolate: GrokBuildIsolate }> {
	const { createChildIsolateHost } = await import("./grok-build-isolate-host.js");
	const child = createChildIsolateHost({
		limits: currentIsolateClocks(),
		...(scriptOverride !== undefined ? { scriptPath: scriptOverride } : {}),
	});
	try {
		const isolate = await child.acquire(init);
		return { host: child, isolate };
	} catch (error) {
		if (!warned) {
			warned = true;
			const detail = error instanceof Error ? error.message : String(error);
			console.warn(`Grok Build agent isolate failed to start (${detail}). Falling back to an in-process agent. A wedged agent can freeze this process until the wrapper ceiling.`);
		}
		// Only a successful child probe is cached. This acquire falls back, and the
		// next acquire tries a child again. A broken spawn mechanism costs one
		// failed probe (<= bootMs) per acquire. If the fallback also fails, the
		// caller sees the boot error, which says the session can retry.
		const { createInProcessIsolateHost } = await import("./grok-build-isolate-inprocess.js");
		try {
			const isolate = await createInProcessIsolateHost().acquire(init);
			return { isolate };
		} catch {
			throw error;
		}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function kindOf(value: unknown): string | undefined {
	if (!isRecord(value) || typeof value.kind !== "string") return undefined;
	return value.kind;
}

function parseJsonValue(value: unknown): SDKJsonValue | undefined {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (isFiniteNumber(value)) return value;
	if (Array.isArray(value)) {
		const items: SDKJsonValue[] = [];
		for (const item of value) {
			const parsed = parseJsonValue(item);
			if (parsed === undefined) return undefined;
			items.push(parsed);
		}
		return items;
	}
	if (!isRecord(value)) return undefined;
	const record: Record<string, SDKJsonValue> = {};
	for (const [key, item] of Object.entries(value)) {
		const parsed = parseJsonValue(item);
		if (parsed === undefined) return undefined;
		record[key] = parsed;
	}
	return record;
}

function parseJsonRecord(value: unknown): Record<string, SDKJsonValue> | undefined {
	const parsed = parseJsonValue(value);
	if (!isRecord(parsed)) return undefined;
	return parsed;
}

function parseModel(value: unknown): ModelSelection | undefined {
	if (!isRecord(value) || typeof value.id !== "string" || value.id.length === 0) return undefined;
	let params: { id: string; value: string }[] | undefined;
	if (value.params !== undefined) {
		if (!Array.isArray(value.params)) return undefined;
		params = [];
		for (const item of value.params) {
			if (!isRecord(item) || typeof item.id !== "string" || typeof item.value !== "string") return undefined;
			params.push({ id: item.id, value: item.value });
		}
	}
	if (value.maxMode !== undefined && typeof value.maxMode !== "boolean") return undefined;
	return {
		id: value.id,
		...(params ? { params } : {}),
		...(typeof value.maxMode === "boolean" ? { maxMode: value.maxMode } : {}),
	};
}

function parseImage(value: unknown): SDKImage | undefined {
	if (!isRecord(value)) return undefined;
	const dimension = parseDimension(value.dimension);
	if (value.dimension !== undefined && !dimension) return undefined;
	if (typeof value.url === "string") return { url: value.url, ...(dimension ? { dimension } : {}) };
	if (typeof value.data === "string" && typeof value.mimeType === "string") {
		return { data: value.data, mimeType: value.mimeType, ...(dimension ? { dimension } : {}) };
	}
	return undefined;
}

function parseDimension(value: unknown): { width: number; height: number } | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value) || !isFiniteNumber(value.width) || !isFiniteNumber(value.height)) return undefined;
	return { width: value.width, height: value.height };
}

function parseUserMessage(value: unknown): SDKUserMessage | undefined {
	if (!isRecord(value) || typeof value.text !== "string") return undefined;
	if (value.images === undefined) return { text: value.text };
	if (!Array.isArray(value.images)) return undefined;
	const images: SDKImage[] = [];
	for (const image of value.images) {
		const parsed = parseImage(image);
		if (!parsed) return undefined;
		images.push(parsed);
	}
	return { text: value.text, images };
}

function parseSendMessage(value: unknown): string | SDKUserMessage | undefined {
	if (typeof value === "string") return value;
	return parseUserMessage(value);
}

function parseToolSpec(value: unknown): IsolateToolSpec | undefined {
	if (!isRecord(value) || typeof value.name !== "string" || typeof value.description !== "string") return undefined;
	if (value.inputSchema === undefined) return { name: value.name, description: value.description };
	const inputSchema = parseJsonRecord(value.inputSchema);
	if (!inputSchema) return undefined;
	return { name: value.name, description: value.description, inputSchema };
}

function parseToolContent(value: unknown): SDKCustomToolContent | undefined {
	if (!isRecord(value)) return undefined;
	if (value.type === "text" && typeof value.text === "string") return { type: "text", text: value.text };
	if (value.type === "image" && typeof value.data === "string") {
		if (value.mimeType !== undefined && typeof value.mimeType !== "string") return undefined;
		return {
			type: "image",
			data: value.data,
			...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}),
		};
	}
	return undefined;
}

function parseToolResult(value: unknown): SDKCustomToolResult | undefined {
	if (typeof value === "string") return value;
	if (isRecord(value) && Array.isArray(value.content)) {
		const content: SDKCustomToolContent[] = [];
		for (const block of value.content) {
			const parsed = parseToolContent(block);
			if (!parsed) return undefined;
			content.push(parsed);
		}
		if (value.isError !== undefined && typeof value.isError !== "boolean") return undefined;
		let structuredContent: Record<string, SDKJsonValue> | undefined;
		if (value.structuredContent !== undefined) {
			const parsed = parseJsonRecord(value.structuredContent);
			if (!parsed) return undefined;
			structuredContent = parsed;
		}
		return {
			content,
			...(typeof value.isError === "boolean" ? { isError: value.isError } : {}),
			...(structuredContent ? { structuredContent } : {}),
		};
	}
	return parseJsonValue(value);
}

function parseTokenUsage(value: unknown): TokenUsage | undefined {
	if (!isRecord(value)) return undefined;
	if (!isFiniteNumber(value.inputTokens) || !isFiniteNumber(value.outputTokens)) return undefined;
	if (!isFiniteNumber(value.cacheReadTokens) || !isFiniteNumber(value.cacheWriteTokens)) return undefined;
	if (!isFiniteNumber(value.totalTokens)) return undefined;
	if (value.reasoningTokens !== undefined && !isFiniteNumber(value.reasoningTokens)) return undefined;
	return {
		inputTokens: value.inputTokens,
		outputTokens: value.outputTokens,
		cacheReadTokens: value.cacheReadTokens,
		cacheWriteTokens: value.cacheWriteTokens,
		totalTokens: value.totalTokens,
		...(isFiniteNumber(value.reasoningTokens) ? { reasoningTokens: value.reasoningTokens } : {}),
	};
}

function parseCost(value: unknown): { rawCostCents: number; chargedCents: number } | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value) || !isFiniteNumber(value.rawCostCents) || !isFiniteNumber(value.chargedCents)) return undefined;
	return { rawCostCents: value.rawCostCents, chargedCents: value.chargedCents };
}

function parseUsage(value: unknown): AgentUsage | undefined {
	if (!isRecord(value)) return undefined;
	const usage = parseTokenUsage(value.usage);
	if (!usage) return undefined;
	if (value.cost !== undefined && !parseCost(value.cost)) return undefined;
	const cost = parseCost(value.cost);
	if (!Array.isArray(value.runs)) return undefined;
	const runs: AgentUsage["runs"] = [];
	for (const entry of value.runs) {
		if (!isRecord(entry) || typeof entry.runId !== "string") return undefined;
		const entryUsage = parseTokenUsage(entry.usage);
		if (!entryUsage) return undefined;
		if (entry.cost !== undefined && !parseCost(entry.cost)) return undefined;
		const entryCost = parseCost(entry.cost);
		runs.push({ runId: entry.runId, usage: entryUsage, ...(entryCost ? { cost: entryCost } : {}) });
	}
	return { usage, runs, ...(cost ? { cost } : {}) };
}

function parseGit(value: unknown): RunResult["git"] | undefined {
	if (!isRecord(value) || !Array.isArray(value.branches)) return undefined;
	const branches: NonNullable<RunResult["git"]>["branches"] = [];
	for (const branch of value.branches) {
		if (!isRecord(branch) || typeof branch.repoUrl !== "string") return undefined;
		if (branch.branch !== undefined && typeof branch.branch !== "string") return undefined;
		if (branch.prUrl !== undefined && typeof branch.prUrl !== "string") return undefined;
		branches.push({
			repoUrl: branch.repoUrl,
			...(typeof branch.branch === "string" ? { branch: branch.branch } : {}),
			...(typeof branch.prUrl === "string" ? { prUrl: branch.prUrl } : {}),
		});
	}
	return { branches };
}

function parseRunResult(value: unknown): RunResult | undefined {
	if (!isRecord(value) || typeof value.id !== "string") return undefined;
	if (value.status !== "finished" && value.status !== "error" && value.status !== "cancelled") return undefined;
	if (value.requestId !== undefined && typeof value.requestId !== "string") return undefined;
	if (value.result !== undefined && typeof value.result !== "string") return undefined;
	if (value.durationMs !== undefined && !isFiniteNumber(value.durationMs)) return undefined;
	let error: RunResult["error"];
	if (value.error !== undefined) {
		if (!isRecord(value.error) || typeof value.error.message !== "string") return undefined;
		if (value.error.code !== undefined && typeof value.error.code !== "string") return undefined;
		error = {
			message: value.error.message,
			...(typeof value.error.code === "string" ? { code: value.error.code } : {}),
		};
	}
	let model: ModelSelection | undefined;
	if (value.model !== undefined) {
		model = parseModel(value.model);
		if (!model) return undefined;
	}
	let usage: TokenUsage | undefined;
	if (value.usage !== undefined) {
		usage = parseTokenUsage(value.usage);
		if (!usage) return undefined;
	}
	let git: RunResult["git"];
	if (value.git !== undefined) {
		git = parseGit(value.git);
		if (!git) return undefined;
	}
	let structuredOutput: SDKJsonValue | undefined;
	let hasStructuredOutput = false;
	if (value.structuredOutput !== undefined) {
		const parsed = parseJsonValue(value.structuredOutput);
		if (parsed === undefined) return undefined;
		structuredOutput = parsed;
		hasStructuredOutput = true;
	}
	return {
		id: value.id,
		status: value.status,
		...(typeof value.requestId === "string" ? { requestId: value.requestId } : {}),
		...(typeof value.result === "string" ? { result: value.result } : {}),
		...(error ? { error } : {}),
		...(model ? { model } : {}),
		...(isFiniteNumber(value.durationMs) ? { durationMs: value.durationMs } : {}),
		...(git ? { git } : {}),
		...(usage ? { usage } : {}),
		...(hasStructuredOutput ? { structuredOutput } : {}),
	};
}

// The SDK schema wants image data as base64. A tool result carries protobuf
// bytes instead, including when that result is nested under a task update.
// The SDK's local agent store JSON round-trips a Buffer as
// { type: "Buffer", data: [...] }, so an update echoed through the store
// carries that form. Repair every byte shape so the frame is not a protocol
// break. A value that is not bytes stays unrecognized.
function normalizeMcpImageBytes(value: unknown): void {
	if (!isRecord(value)) return;
	if (value.type === "tool-call-delta") {
		const inner = value.taskUpdate;
		if (isRecord(inner) && isToolCallUpdate(inner.type)) normalizeMcpImageBytes(inner);
		return;
	}
	if (!isToolCallUpdate(value.type)) return;
	const toolCall = value.toolCall;
	if (!isRecord(toolCall) || toolCall.type !== "mcp") return;
	const result = toolCall.result;
	if (!isRecord(result) || result.status !== "success") return;
	const success = result.value;
	if (!isRecord(success)) return;
	const content = success.content;
	if (!Array.isArray(content)) return;
	for (const item of content) {
		if (!isRecord(item)) continue;
		const image = item.image;
		if (!isRecord(image)) continue;
		const base64 = imageBytesToBase64(image.data);
		if (base64 !== undefined) image.data = base64;
	}
}

function isToolCallUpdate(type: unknown): boolean {
	return type === "tool-call-started" || type === "tool-call-completed" || type === "partial-tool-call";
}

function isByte(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255;
}

function imageBytesToBase64(data: unknown): string | undefined {
	if (data instanceof Uint8Array) return Buffer.from(data).toString("base64");
	if (Array.isArray(data)) {
		if (!data.every(isByte)) return undefined;
		return Buffer.from(data).toString("base64");
	}
	if (isRecord(data) && data.type === "Buffer" && Array.isArray(data.data)) {
		return imageBytesToBase64(data.data);
	}
	if (!isRecord(data)) return undefined;
	const keys = Object.keys(data);
	if (keys.length === 0) return undefined;
	const bytes = new Uint8Array(keys.length);
	for (let index = 0; index < bytes.length; index += 1) {
		const key = String(index);
		const byte = data[key];
		if (!Object.prototype.hasOwnProperty.call(data, key) || !isByte(byte)) return undefined;
		bytes[index] = byte;
	}
	return Buffer.from(bytes).toString("base64");
}

function parseUpdate(value: unknown): InteractionUpdate | undefined {
	normalizeMcpImageBytes(value);
	const parsed = InteractionUpdateSchema.safeParse(value);
	if (!parsed.success) return undefined;
	return parsed.data;
}

export function parseParentMessage(value: unknown): ParentToChild | undefined {
	const kind = kindOf(value);
	if (!kind || !isRecord(value) || !isId(value.id)) return undefined;
	switch (kind) {
		case "create": {
			const model = parseModel(value.model);
			if (!model || typeof value.apiKey !== "string" || typeof value.mcp !== "boolean") return undefined;
			if (typeof value.cwd !== "string" || typeof value.storeDir !== "string") return undefined;
			return { kind, id: value.id, apiKey: value.apiKey, model, mcp: value.mcp, cwd: value.cwd, storeDir: value.storeDir };
		}
		case "send": {
			const model = parseModel(value.model);
			const message = parseSendMessage(value.message);
			if (!model || message === undefined || !Array.isArray(value.tools)) return undefined;
			const tools: IsolateToolSpec[] = [];
			for (const tool of value.tools) {
				const parsed = parseToolSpec(tool);
				if (!parsed) return undefined;
				tools.push(parsed);
			}
			return { kind, id: value.id, message, model, tools };
		}
		case "cancel":
			return isId(value.runId) ? { kind, id: value.id, runId: value.runId } : undefined;
		case "steer":
			return isId(value.runId) && typeof value.text === "string" ? { kind, id: value.id, runId: value.runId, text: value.text } : undefined;
		case "tool-result": {
			if (!isId(value.callId)) return undefined;
			if (value.error !== undefined && typeof value.error !== "string") return undefined;
			if (value.result === undefined && value.error === undefined) return undefined;
			const result = value.result === undefined ? undefined : parseToolResult(value.result);
			if (value.result !== undefined && result === undefined) return undefined;
			return {
				kind,
				id: value.id,
				callId: value.callId,
				...(result !== undefined ? { result } : {}),
				...(typeof value.error === "string" ? { error: value.error } : {}),
			};
		}
		case "get-usage":
			return { kind, id: value.id };
		case "ping":
			return isFiniteNumber(value.seq) ? { kind, id: value.id, seq: value.seq } : undefined;
		case "dispose":
			return { kind, id: value.id };
		default:
			return undefined;
	}
}

export function parseChildMessage(value: unknown): ChildToParent | undefined {
	const kind = kindOf(value);
	if (!kind || !isRecord(value) || !isId(value.id)) return undefined;
	switch (kind) {
		case "ready":
		case "disposed":
		case "cancel-ack":
			return { kind, id: value.id };
		case "sent":
			return isId(value.runId) && typeof value.canSteer === "boolean"
				? { kind, id: value.id, runId: value.runId, canSteer: value.canSteer }
				: undefined;
		case "delta": {
			const update = parseUpdate(value.update);
			return update ? { kind, id: value.id, update } : undefined;
		}
		case "tool-execute": {
			if (!isId(value.callId) || typeof value.name !== "string") return undefined;
			const args = parseJsonRecord(value.args);
			if (!args) return undefined;
			if (value.toolCallId !== undefined && typeof value.toolCallId !== "string") return undefined;
			return {
				kind,
				id: value.id,
				callId: value.callId,
				name: value.name,
				args,
				...(typeof value.toolCallId === "string" ? { toolCallId: value.toolCallId } : {}),
			};
		}
		case "run-settled": {
			if (!isId(value.runId)) return undefined;
			const result = parseRunResult(value.result);
			return result ? { kind, id: value.id, runId: value.runId, result } : undefined;
		}
		case "steer-ack": {
			if (value.outcome !== "complete_delivered" && value.outcome !== "revert_to_followup" && value.outcome !== "queued") return undefined;
			if (value.runId !== undefined && typeof value.runId !== "string") return undefined;
			return {
				kind,
				id: value.id,
				outcome: value.outcome,
				...(typeof value.runId === "string" ? { runId: value.runId } : {}),
			};
		}
		case "usage": {
			const usage = parseUsage(value.usage);
			return usage ? { kind, id: value.id, usage } : undefined;
		}
		case "pong":
			return isFiniteNumber(value.seq) ? { kind, id: value.id, seq: value.seq } : undefined;
		case "fail":
			return typeof value.message === "string" ? { kind, id: value.id, message: value.message } : undefined;
		default:
			return undefined;
	}
}
