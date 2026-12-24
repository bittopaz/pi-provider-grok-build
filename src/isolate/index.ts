import {
	InteractionUpdateSchema,
	type AgentUsage,
	type InteractionUpdate,
	type ModelSelection,
	type RunResult,
	type SDKCustomToolResult,
	type SDKJsonValue,
	type SDKUserMessage,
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
	execute(
		args: Record<string, SDKJsonValue>,
		context: { toolCallId?: string },
	): Promise<SDKCustomToolResult>;
};

export type SteerOutcome =
	"complete_delivered" | "revert_to_followup" | { outcome: "queued"; run?: GrokBuildIsolateRun };

export type GrokBuildIsolateRun = {
	readonly id: string;
	wait(): Promise<RunResult>;
	cancel(): Promise<void>;
	steer?(text: string): Promise<SteerOutcome>;
};

export type GrokBuildIsolate = {
	readonly storeDir: string;
	readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	send(
		message: string | SDKUserMessage,
		options: {
			model: ModelSelection;
			onDelta: (update: InteractionUpdate) => void;
			customTools?: Record<string, IsolateTool>;
		},
	): Promise<GrokBuildIsolateRun>;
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
	| {
			kind: "create";
			id: string;
			apiKey: string;
			model: ModelSelection;
			mcp: boolean;
			cwd: string;
			storeDir: string;
	  }
	| {
			kind: "send";
			id: string;
			message: string | SDKUserMessage;
			model: ModelSelection;
			tools: IsolateToolSpec[];
	  }
	| { kind: "cancel"; id: string; runId: string }
	| { kind: "steer"; id: string; runId: string; text: string }
	| {
			kind: "tool-result";
			id: string;
			callId: string;
			result?: SDKCustomToolResult;
			error?: string;
	  }
	| { kind: "get-usage"; id: string }
	| { kind: "ping"; id: string; seq: number }
	| { kind: "dispose"; id: string };

export type ChildToParent =
	| { kind: "ready"; id: string }
	| { kind: "sent"; id: string; runId: string; canSteer: boolean }
	| { kind: "delta"; id: string; update: InteractionUpdate }
	| {
			kind: "tool-execute";
			id: string;
			callId: string;
			toolCallId?: string;
			name: string;
			args: Record<string, SDKJsonValue>;
	  }
	| { kind: "run-settled"; id: string; runId: string; result: RunResult }
	| {
			kind: "steer-ack";
			id: string;
			outcome: "complete_delivered" | "revert_to_followup" | "queued";
			runId?: string;
	  }
	| { kind: "usage"; id: string; usage: AgentUsage }
	| { kind: "pong"; id: string; seq: number }
	| { kind: "fail"; id: string; message: string }
	| { kind: "disposed"; id: string }
	| { kind: "cancel-ack"; id: string };

let hostOverride: GrokBuildIsolateHost | undefined;
let clockOverrides: Partial<IsolateClocks> = {};
let scriptOverride: string | undefined;
let agentDirSource: (() => string) | undefined;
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

/** Supplies the agent directory child launches read the saved model catalog from. The extension entry wires this in because it runs where pi maps host-provided packages; this module's graph also loads inside the isolate child, a bare process where those packages do not resolve. */
export function setGrokBuildIsolateAgentDir(source: (() => string) | undefined): void {
	agentDirSource = source;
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
			const settled = chooseFirst(init)
				.then((outcome) => {
					if (outcome.host) selected = outcome.host;
					return outcome.isolate;
				})
				.finally(() => {
					if (inflight === box.settled) inflight = undefined;
				});
			box.settled = settled;
			inflight = settled;
			return settled;
		},
	};
	return host;
}

async function chooseFirst(
	init: IsolateInit,
): Promise<{ host?: GrokBuildIsolateHost; isolate: GrokBuildIsolate }> {
	const { createChildIsolateHost } = await import("./child-host.js");
	const child = createChildIsolateHost({
		limits: currentIsolateClocks(),
		...(agentDirSource !== undefined ? { agentDir: agentDirSource() } : {}),
		...(scriptOverride !== undefined ? { scriptPath: scriptOverride } : {}),
	});
	try {
		const isolate = await child.acquire(init);
		return { host: child, isolate };
	} catch (error) {
		if (!warned) {
			warned = true;
			const detail = error instanceof Error ? error.message : String(error);
			console.warn(
				`Grok Build agent isolate failed to start (${detail}). Falling back to an in-process agent. A wedged agent can freeze this process until the wrapper ceiling.`,
			);
		}
		// Only a successful child probe is cached. This acquire falls back, and the
		// next acquire tries a child again. A broken spawn mechanism costs one
		// failed probe (<= bootMs) per acquire. If the fallback also fails, the
		// caller sees the boot error, which says the session can retry.
		const { createInProcessIsolateHost } = await import("./inprocess.js");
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
	return (
		type === "tool-call-started" || type === "tool-call-completed" || type === "partial-tool-call"
	);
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

// The parent and child are this package's own code speaking structured clone
// in one build, so the TypeScript protocol types already assert every field.
// The check only keeps debris out: a frame whose kind is unknown or whose id is
// missing is not one of ours. An update still passes the SDK schema check,
// which is the boundary the byte repair guards. A shape drift inside a trusted
// frame degrades downstream: a missing cost falls back to catalog pricing, and
// a bad run status fails the turn.
const PARENT_FRAME_KINDS = new Set([
	"create",
	"send",
	"cancel",
	"steer",
	"tool-result",
	"get-usage",
	"ping",
	"dispose",
]);

export function parseParentMessage(value: unknown): ParentToChild | undefined {
	if (
		!isRecord(value) ||
		typeof value.kind !== "string" ||
		!PARENT_FRAME_KINDS.has(value.kind) ||
		!isId(value.id)
	)
		return undefined;
	return value as ParentToChild;
}

const CHILD_FRAME_KINDS = new Set([
	"ready",
	"sent",
	"delta",
	"tool-execute",
	"run-settled",
	"steer-ack",
	"usage",
	"pong",
	"fail",
	"disposed",
	"cancel-ack",
]);

export function parseChildMessage(value: unknown): ChildToParent | undefined {
	if (
		!isRecord(value) ||
		typeof value.kind !== "string" ||
		!CHILD_FRAME_KINDS.has(value.kind) ||
		!isId(value.id)
	)
		return undefined;
	if (value.kind === "delta") {
		const update = parseUpdate(value.update);
		return update ? { kind: "delta", id: value.id, update } : undefined;
	}
	return value as ChildToParent;
}
