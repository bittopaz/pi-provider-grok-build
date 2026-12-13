import {
	Agent,
	emptyFs,
	JsonlLocalAgentStore,
	type Run,
	type SDKAgent,
	type SDKCustomTool,
	type SDKCustomToolResult,
	type SDKJsonValue,
} from "@cursor/sdk";
import { withMutedSdkOutput } from "./grok-build-output.js";
import { parseParentMessage, type ChildToParent, type ParentToChild } from "./grok-build-isolate.js";

const runs = new Map<string, Run>();
const toolWaiters = new Map<string, {
	resolve: (result: SDKCustomToolResult) => void;
	reject: (error: Error) => void;
}>();
let agent: SDKAgent | undefined;

function reply(message: ChildToParent, callback?: () => void): void {
	if (typeof process.send !== "function") return;
	if (callback) process.send(message, callback);
	else process.send(message);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isPing(value: unknown): value is { id: string; seq: number } {
	return typeof value === "object"
		&& value !== null
		&& !Array.isArray(value)
		&& "kind" in value
		&& value.kind === "ping"
		&& "id" in value
		&& typeof value.id === "string"
		&& "seq" in value
		&& typeof value.seq === "number";
}

process.on("message", (raw: unknown) => {
	if (isPing(raw)) {
		reply({ kind: "pong", id: raw.id, seq: raw.seq });
		return;
	}
	const message = parseParentMessage(raw);
	if (!message) {
		reply({ kind: "fail", id: "bad-frame", message: "unrecognized isolate frame" });
		return;
	}
	route(message);
});

process.on("disconnect", () => {
	process.exit(0);
});

// A sync-spinning orphan cannot self-exit and remains a residual (the
// wrapper's kill -TERM reaches the child while pi lives because kill_tree
// walks ppid). This interval only reaps an idle child reparented to pid 1,
// which a synchronous spin never reaches.
const orphanWatch = setInterval(() => {
	if (process.ppid === 1) process.exit(0);
}, 2_000);
orphanWatch.unref();

function route(message: ParentToChild): void {
	switch (message.kind) {
		case "ping":
			reply({ kind: "pong", id: message.id, seq: message.seq });
			return;
		case "create":
			void boot(message);
			return;
		case "send":
			void sendRun(message);
			return;
		case "cancel":
			void ackCancel(message);
			return;
		case "steer":
			void steer(message);
			return;
		case "tool-result":
			settleTool(message);
			return;
		case "get-usage":
			void reportUsage(message.id);
			return;
		case "dispose":
			void shutdown(message.id);
			return;
		default: {
			const unreachable: never = message;
			void unreachable;
		}
	}
}

async function boot(message: Extract<ParentToChild, { kind: "create" }>): Promise<void> {
	try {
		agent = await withMutedSdkOutput(() => Agent.create({
			apiKey: message.apiKey,
			model: message.model,
			tools: message.mcp ? ["mcp"] : [],
			local: {
				cwd: message.cwd,
				fs: emptyFs(),
				store: new JsonlLocalAgentStore(message.storeDir),
				settingSources: [],
			},
		}));
		reply({ kind: "ready", id: message.id });
	} catch (error) {
		reply({ kind: "fail", id: message.id, message: errorText(error) });
	}
}

async function sendRun(message: Extract<ParentToChild, { kind: "send" }>): Promise<void> {
	const current = agent;
	if (!current) {
		reply({ kind: "fail", id: message.id, message: "Grok Build agent isolate is not ready." });
		return;
	}
	const tools: Record<string, SDKCustomTool> = {};
	for (const spec of message.tools) {
		tools[spec.name] = {
			description: spec.description,
			...(spec.inputSchema ? { inputSchema: spec.inputSchema } : {}),
			execute: (args, context) => forwardTool(spec.name, args, context.toolCallId),
		};
	}
	try {
		const run = await withMutedSdkOutput(() => current.send(message.message, {
			model: message.model,
			onDelta: ({ update }) => {
				reply({ kind: "delta", id: message.id, update });
			},
			...(message.tools.length > 0 ? { local: { customTools: tools } } : {}),
		}));
		runs.set(run.id, run);
		reply({ kind: "sent", id: message.id, runId: run.id, canSteer: typeof run.steer === "function" });
		void withMutedSdkOutput(() => run.wait()).then(
			(result) => reply({ kind: "run-settled", id: message.id, runId: run.id, result }),
			(error: unknown) => reply({
				kind: "run-settled",
				id: message.id,
				runId: run.id,
				result: { id: run.id, status: "error", error: { message: errorText(error) } },
			}),
		);
	} catch (error) {
		reply({ kind: "fail", id: message.id, message: errorText(error) });
	}
}

function forwardTool(name: string, args: Record<string, SDKJsonValue>, toolCallId: string | undefined): Promise<SDKCustomToolResult> {
	const callId = `${name}:${toolCallId ?? crypto.randomUUID()}`;
	return new Promise((resolve, reject) => {
		toolWaiters.set(callId, { resolve, reject });
		reply({
			kind: "tool-execute",
			id: callId,
			callId,
			name,
			args,
			...(toolCallId ? { toolCallId } : {}),
		});
	});
}

function settleTool(message: Extract<ParentToChild, { kind: "tool-result" }>): void {
	const waiter = toolWaiters.get(message.callId);
	if (!waiter) return;
	toolWaiters.delete(message.callId);
	if (message.error !== undefined && message.result === undefined) {
		waiter.reject(new Error(message.error));
		return;
	}
	if (message.result !== undefined) waiter.resolve(message.result);
	else waiter.reject(new Error(message.error ?? "tool failed"));
}

async function cancelRun(runId: string): Promise<void> {
	const run = runs.get(runId);
	if (!run) return;
	await withMutedSdkOutput(() => run.cancel()).catch(() => undefined);
}

async function ackCancel(message: Extract<ParentToChild, { kind: "cancel" }>): Promise<void> {
	await cancelRun(message.runId);
	reply({ kind: "cancel-ack", id: message.id });
}

async function steer(message: Extract<ParentToChild, { kind: "steer" }>): Promise<void> {
	const run = runs.get(message.runId);
	const steerRun = run?.steer;
	if (!run || !steerRun) {
		reply({ kind: "steer-ack", id: message.id, outcome: "revert_to_followup" });
		return;
	}
	try {
		const outcome = await withMutedSdkOutput(() => steerRun.call(run, message.text));
		if (outcome === "complete_delivered" || outcome === "revert_to_followup") {
			reply({ kind: "steer-ack", id: message.id, outcome });
			return;
		}
		if (outcome.run) {
			runs.set(outcome.run.id, outcome.run);
			reply({ kind: "steer-ack", id: message.id, outcome: "queued", runId: outcome.run.id });
			void withMutedSdkOutput(() => outcome.run?.wait() ?? Promise.reject(new Error("missing steered run"))).then(
				(result) => {
					if (!outcome.run) return;
					reply({ kind: "run-settled", id: message.id, runId: outcome.run.id, result });
				},
				(error: unknown) => {
					if (!outcome.run) return;
					reply({
						kind: "run-settled",
						id: message.id,
						runId: outcome.run.id,
						result: { id: outcome.run.id, status: "error", error: { message: errorText(error) } },
					});
				},
			);
			return;
		}
		reply({ kind: "steer-ack", id: message.id, outcome: "queued" });
	} catch (error) {
		reply({ kind: "fail", id: message.id, message: errorText(error) });
	}
}

async function reportUsage(id: string): Promise<void> {
	const current = agent;
	if (!current) {
		reply({ kind: "fail", id, message: "Grok Build agent isolate is not ready." });
		return;
	}
	try {
		const usage = await withMutedSdkOutput(() => current.getUsage());
		reply({ kind: "usage", id, usage });
	} catch (error) {
		reply({ kind: "fail", id, message: errorText(error) });
	}
}

async function shutdown(id: string): Promise<void> {
	const current = agent;
	agent = undefined;
	if (current) await withMutedSdkOutput(() => current[Symbol.asyncDispose]()).catch(() => undefined);
	reply({ kind: "disposed", id }, () => process.exit(0));
}
