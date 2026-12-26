import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
	InteractionUpdate,
	ModelSelection,
	SDKCustomToolContent,
	SDKCustomToolResult,
	SDKJsonValue,
	ToolCall as SDKToolCall,
	SDKUserMessage,
} from "@cursor/sdk";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	getCurrentSystemPrompt,
	type JsonObject,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	type GrokBuildIsolate,
	type GrokBuildIsolateRun,
	grokBuildIsolateHost,
	type IsolateTool,
} from "./isolate/index.js";
import { grokBuildModelSelection } from "./models.js";
import {
	buildGrokBuildPrompt,
	grokBuildMessageMark,
	grokBuildPendingUserText,
	grokBuildPromptImages,
	grokBuildReplayBudgetChars,
	REPLAY_CHARS_PER_TOKEN,
} from "./prompt.js";
import { grokBuildTempDir } from "./temp-paths.js";
import { logGrokBuildToolArgs } from "./tool-args-debug.js";
import { grokBuildTurnTraceEnabled, traceGrokBuildTurn } from "./turn-trace.js";
import { applyCatalogCost, applyModelCalls, type ModelCallTokens } from "./usage.js";

export const ABORTED = "Grok Build request was aborted.";

// Each message names the server-side fault, because pi decides whether to
// retry a failed turn by matching the error text against its retryable
// provider-error pattern (isRetryableAssistantError in @earendil-works/pi-ai),
// and a wording that matches nothing leaves the turn failed with no retry.
const NO_REPLY_REWRITE =
	"Grok Build server error: the model ended its turn without a reply and started rewriting it; the run was cancelled so the session can retry.";

const TOOL_STORM_REWRITE =
	"Grok Build server error: the model ended its turn while a tool was running and started rewriting it; the run was cancelled so the session can retry.";

const VANISHED_STEP =
	"Grok Build server error: the model finished a tool call Pi never received; the run was cancelled so the session can retry.";

export type GrokBuildToolSpec = {
	name: string;
	description: string;
	inputSchema?: Record<string, SDKJsonValue>;
};

type Sink = {
	stream: AssistantMessageEventStream;
	partial: AssistantMessage;
	blocks: OpenBlocks;
	closed: boolean;
	agent: Live | undefined;
	sawText: boolean;
	// Live text this sink streamed. Text flushed from held at open does not
	// count, because the thinking of a next step must not read as a rewrite.
	answerStreamed: boolean;
	// Live text streamed inside the current step. A step-started clears it.
	stepHasAnswer: boolean;
	// Live thinking this sink streamed. Thinking flushed from held at open
	// does not count, because that fragment continues a torn sentence.
	thinkingStreamed: boolean;
	// A completed step left this sink open after it streamed live text or
	// thinking, so the next live delta of that kind starts a new generation.
	// Only a step-completed proves a generation ended: a step-started alone
	// can repeat or land mid-stream inside one live generation.
	textGapArmed: boolean;
	thinkingGapArmed: boolean;
	// Grok Build declared the turn over after this sink streamed its answer.
	turnEnded: boolean;
	// This step streamed answer text and then thinking with no tool set
	// announced, the shape a regeneration cut once fired on. Kept only to
	// mark the shape in the turn trace; the content itself is appended.
	stepInterleaved: boolean;
};

type Park = {
	id: string;
	name: string;
	args: Record<string, SDKJsonValue>;
	emitted: boolean;
	settled: boolean;
	clear: () => void;
	promise: Promise<SDKCustomToolResult>;
	resolve: (result: SDKCustomToolResult) => void;
	reject: (error: Error) => void;
};

type Live = {
	agent: GrokBuildIsolate;
	key: string;
	system: string;
	seen: string[];
	run?: GrokBuildIsolateRun;
};

export type GrokBuildTurn = {
	stream: AssistantMessageEventStream;
	partial: AssistantMessage;
	model: Model<Api>;
	messages: readonly Message[];
	options: SimpleStreamOptions | undefined;
	apiKey: string;
	scrub: (text: string) => string;
};

let toolSource: () => GrokBuildToolSpec[] = () => [];
let live: Live | undefined;
let sink: Sink | undefined;
let driveToken = 0;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let stallTimer: ReturnType<typeof setTimeout> | undefined;
// A run this session cancelled on purpose, keyed weakly by run object. The
// follow-up steer cancels the active run and keeps the agent, so the agent
// identity check still passes while that run's late deltas arrive on the
// send they were registered on. One late text delta on the next turn's open
// sink reads as a streamed answer, and the next run's first thinking then
// cuts the fresh message as a rewrite before it says anything.
const cancelledRuns = new WeakSet<GrokBuildIsolateRun>();
let expectedToolCount: number | undefined;
// Grok Build ended its turn while a delivered tool was still running and
// continued the run on its own. The restart streams its deltas beside the
// resumed call's, and no update names its generation, so the next turn must
// not resume this run.
let stormedRun = false;
// Rejected calls that count toward the current step's announced set, keyed by call id so a
// redelivery of a rejected id counts once. step-started clears it, so a rejection never
// shortens a later step's set.
const rejectedIds = new Set<string>();
// Ids answered with the rejection error, for the life of the agent. A repeated empty
// delivery of an answered id returns the same error and counts toward no set, so a
// redelivery after its step ended cannot cut a later step's set.
const answeredIds = new Set<string>();
// Call ids the SDK named on tool-call-started, collected for the message the
// sink serves together with the payloads of their started and completed
// updates, so a vanished call leaves behind what Grok Build ran and whether
// its completed update carried the tool's result. A completed update whose
// started frame never arrived also lands here, so a call the SDK finished
// without Pi is seen at step-completed even without its started frame.
// Grok Build can finish a step's tool calls without ever running them
// through this session: execute is never invoked and Pi never sees the
// calls. A call whose completed update carried a result was answered
// server-side, so the model already knows the outcome and the run goes on
// without Pi; only a call with no result can leave the run waiting on a
// delivery that never comes, and that one fails the turn.
const startedCalls = new Map<string, { started?: SDKToolCall; completed?: SDKToolCall }>();
const turnExecutedCallIds = new Set<string>();
// Calls earlier turns of this agent already executed, moved here as each
// turn starts. A retried run replays recorded steps, and a replayed call's
// id sits here rather than in turnExecutedCallIds, which is what separates a
// replayed step from a vanished call at step-completed.
const earlierExecutedCallIds = new Set<string>();
// Step completions this turn that replayed only earlier calls. One replay
// rides a normal resume; a count that keeps climbing while nothing new
// parks is a retry storm spinning on its checkpoint.
let replayedSteps = 0;
// One delivery without a call id disables the vanished-step close for the agent:
// its tool-call-started frame and its park cannot be correlated.
let unnamedExecuteSeen = false;
let stepOpen = false;
// Tool calls this step's listings announced, and calls that reached this
// session's executor. A step can complete having announced calls that never
// started, parked, or executed: Grok Build refuses a tool call before
// invoking it when the model emits the arguments as a JSON string rather
// than an object, and the backend's own tool discovery (GetDynamicTools) is
// announced the same way and answered inside the run. A refusal the model
// sees and retries; a discovery never crosses to this session at all. A
// replayed call re-announces its listing too, and counts as delivered,
// because this executor ran it in an earlier turn.
let stepListedCalls = 0;
let stepDeliveredCalls = 0;
let unwatch: (() => void) | undefined;
let disposing: Promise<void> | undefined;
let modelCalls: ModelCallTokens[] = [];
let usageModel: Model<Api> | undefined;
let catalogDollarsEmitted = 0;
// Catalog dollars an agent replacement stranded. The footer still shows them,
// so a later raw cost of zero cancels them; a positive reading does not.
let catalogDollarsUnbilled = 0;
let rawCentsApplied = 0;

const parks = new Map<string, Park>();

type SplitEdit = {
	park: Park;
	ids: string[];
	results: Map<string, ToolResultMessage>;
};

const splitEdits = new Map<string, SplitEdit>();
// A generation boundary can pass while no sink is open: a steered run
// streams the next step's deltas into these buffers before the resumed
// turn opens its sink. The gap flags mirror the sink's for the junctions
// inside them, armed by a step-completed that arrives while held and
// spent by the first held delta of each kind.
const held = {
	text: "",
	thinking: [] as string[],
	thinkingOpen: false,
	textGapArmed: false,
	thinkingGapArmed: false,
};

function clearHeldThinking(): void {
	held.thinking = [];
	held.thinkingOpen = false;
}

function holdThinking(text: string): void {
	if (!held.thinkingOpen) {
		held.thinking.push("");
		held.thinkingOpen = true;
	}
	const index = held.thinking.length - 1;
	held.thinking[index] = `${held.thinking[index] ?? ""}${text}`;
}

function finishHeldThinking(): void {
	held.thinkingOpen = false;
}

function flushHeldThinking(blocks: OpenBlocks): void {
	const parts = held.thinking;
	clearHeldThinking();
	for (const part of parts) {
		if (part) blocks.appendThinking(part);
	}
}

export function setGrokBuildToolSource(source: () => GrokBuildToolSpec[]): void {
	toolSource = source;
}

// A usage record pi's session totals and footer count, which never enters the
// LLM context. The extension wires pi.appendUsage here so a bill that lands
// after the sink closed still reaches the footer and survives a session
// reload, which a rewrite of the already-persisted message would not.
export type GrokBuildUsageRecord = {
	kind: string;
	provider: string;
	model: string;
	usage: Usage;
	note?: string;
};

let recordGrokBuildUsage: ((record: GrokBuildUsageRecord) => void) | undefined;

export function setGrokBuildUsageRecorder(
	recorder: ((record: GrokBuildUsageRecord) => void) | undefined,
): void {
	recordGrokBuildUsage = recorder;
}

// The extension's session id, learned at session_start. Pi's agent loop names the
// session on every session turn. A stream that names a different id, or none at
// all once the id is known, runs outside the session.
let grokBuildSessionId: string | undefined;

export function setGrokBuildSessionId(id: string | undefined): void {
	grokBuildSessionId = id !== undefined && id.trim().length > 0 ? id : undefined;
}

export function grokBuildStreamIsSide(options: SimpleStreamOptions | undefined): boolean {
	return grokBuildSessionId !== undefined && options?.sessionId !== grokBuildSessionId;
}

export async function resetGrokBuildSession(): Promise<void> {
	// A process that exits or reloads right after a turn still records that
	// turn's bill: the shutdown waits for the readings already in flight,
	// bounded, so a stuck one cannot hang the exit.
	if (pendingBills.size > 0) {
		await new Promise<void>((resolve) => {
			const cap = setTimeout(resolve, 5000);
			cap.unref();
			void Promise.allSettled([...pendingBills]).then(() => {
				clearTimeout(cap);
				resolve();
			});
		});
	}
	rejectParks("Grok Build agent was replaced.");
	catalogDollarsEmitted = 0;
	catalogDollarsUnbilled = 0;
	grokBuildSessionId = undefined;
	await dispose();
}

type SteerPlan =
	{ kind: "keep" } | { kind: "switch"; run: GrokBuildIsolateRun } | { kind: "followup" };

const followUpSteer: SteerPlan = { kind: "followup" };

async function planSteer(run: GrokBuildIsolateRun | undefined, text: string): Promise<SteerPlan> {
	if (!run?.steer) return followUpSteer;
	try {
		const outcome = await run.steer(text);
		if (outcome === "complete_delivered") return { kind: "keep" };
		if (typeof outcome === "object" && outcome.outcome === "queued") {
			return outcome.run ? { kind: "switch", run: outcome.run } : { kind: "keep" };
		}
		return followUpSteer;
	} catch {
		return followUpSteer;
	}
}

async function resumeParked(turn: GrokBuildTurn): Promise<void> {
	openSink(turn);
	watch(turn.options?.signal);
	await turn.options?.onResponse?.({ status: 200, headers: {} }, turn.model);
	if (live) live.seen = remember(turn.messages);
}

const DELTA_TYPES = new Set(["text-delta", "thinking-delta", "token-delta"]);

export async function runGrokBuildTurn(turn: GrokBuildTurn): Promise<void> {
	const signal = turn.options?.signal;
	void traceGrokBuildTurn("open", { model: turn.model.id });
	armGrokBuildTurnDeadline();
	// The turn starts here, ahead of the resume and steer branches: the
	// calls the last turn executed become earlier ones, and a fresh
	// startedCalls counts the frames a steer streams before its sink opens.
	for (const id of turnExecutedCallIds) earlierExecutedCallIds.add(id);
	turnExecutedCallIds.clear();
	startedCalls.clear();
	replayedSteps = 0;
	try {
		if (signal?.aborted) {
			await failAborted(turn);
			return;
		}

		const specs = toolSource();
		const selection = grokBuildModelSelection(turn.model, turn.options?.reasoning);
		const system = getCurrentSystemPrompt(turn.messages).trim();
		const key = JSON.stringify({ selection, mcp: specs.length > 0, apiKey: turn.apiKey });
		const matched = matchingResults(turn.messages);

		const storming = !signal?.aborted && parks.size > 0 && stormedRun;
		if (storming) void traceGrokBuildTurn("storm-replay");
		if (parks.size > 0 && matched.length > 0 && !signal?.aborted && !storming) {
			const lastResult = matched[matched.length - 1];
			const cutoff = lastResult ? turn.messages.lastIndexOf(lastResult) : -1;
			const after = cutoff >= 0 ? turn.messages.slice(cutoff + 1) : [];
			const steer = grokBuildPendingUserText(after).trim();
			if (!steer) {
				void traceGrokBuildTurn("resume");
				for (const message of matched) resolvePark(message);
				await resumeParked(turn);
				return;
			}
			const run = live?.run;
			const images = grokBuildPromptImages(after.filter((message) => message.role === "user"));
			// The run accepts steer only after its tool promise settles. Waiting first deadlocks.
			driveToken += 1;
			for (const message of matched) resolvePark(message);
			const steered = images.length === 0 ? await planSteer(run, steer) : followUpSteer;
			void traceGrokBuildTurn("steer", { kind: steered.kind });
			if (steered.kind === "keep") {
				// The steered text prefills silently on the run that took it, so
				// it earns the same prefill allowance a send earns.
				extendGrokBuildTurnDeadline(
					grokBuildPrefillAllowanceMs(steer.length, turn.model.contextWindow),
				);
				await resumeParked(turn);
				if (run) startDrive(run, driveToken, turn);
				return;
			}
			if (steered.kind === "switch") {
				held.text = "";
				clearHeldThinking();
				extendGrokBuildTurnDeadline(
					grokBuildPrefillAllowanceMs(steer.length, turn.model.contextWindow),
				);
				if (live) live.run = steered.run;
				await resumeParked(turn);
				startDrive(steered.run, driveToken, turn);
				return;
			}
			// send() throws while this run is active. Cancel it and keep the agent,
			// so the follow-up is only the new user text.
			held.text = "";
			clearHeldThinking();
			if (run) cancelledRuns.add(run);
			await run?.cancel().catch(() => undefined);
			const parked = live;
			if (parked && parked.run === run) parked.run = undefined;
		}

		if (parks.size > 0) {
			rejectParks(
				signal?.aborted
					? ABORTED
					: storming
						? TOOL_STORM_REWRITE
						: "Grok Build tool call was abandoned.",
			);
			await dispose();
			if (signal?.aborted) {
				await failAborted(turn);
				return;
			}
		}

		const active = live;
		const continuation =
			active !== undefined &&
			active.key === key &&
			active.system === system &&
			continues(turn.messages, active.seen);
		if (!continuation) {
			await dispose();
			usageModel = turn.model;
			void traceGrokBuildTurn("create-start");
			live = await createLive(turn.apiKey, selection, specs.length > 0, key, system);
			watchIsolate(live);
			void traceGrokBuildTurn("create-end");
		}
		const agent = live;
		if (!agent) return;

		const pending = turn.messages.slice(agent.seen.length);
		const prompt = continuation
			? grokBuildPendingUserText(pending)
			: buildGrokBuildPrompt(
					turn.messages,
					grokBuildReplayBudgetChars(turn.model.contextWindow, turn.model.maxTokens),
				);
		if (continuation && prompt.trim() === "") {
			fail(turn, "Grok Build has no new user text.");
			return;
		}

		const replaced = await turn.options?.onPayload?.({ text: prompt }, turn.model);
		const text = promptText(replaced, prompt);
		// The prefill of the text this turn sends is silent, and a first send
		// near the context window can outlast the base deadline while its run
		// is alive, so the armed deadline takes the prefill allowance the text
		// earns. A continuation sends only the new user text onto a cached
		// prefix, so its allowance is that text alone.
		extendGrokBuildTurnDeadline(grokBuildPrefillAllowanceMs(text.length, turn.model.contextWindow));
		const imageSource = continuation
			? pending.filter((message) => message.role === "user")
			: turn.messages;
		const images = grokBuildPromptImages(imageSource);
		const message: string | SDKUserMessage = images.length > 0 ? { text, images } : text;
		const current = openSink(turn);
		watch(signal);
		void traceGrokBuildTurn("send-start");
		let sentRun: GrokBuildIsolateRun | undefined;
		const sent = await agent.agent.send(message, {
			model: selection,
			onDelta: (update) => {
				// Updates whose agent is no longer live come from a cancelled or
				// replaced generation. The storm-replay path cancels the storming
				// run before the next turn sends, and those late deltas must not
				// stream into the fresh turn's sink. A run this session cancelled
				// on purpose is just as dead, whatever agent carried it.
				if (live !== agent) return;
				if (sentRun !== undefined && cancelledRuns.has(sentRun)) return;
				applyUpdate(update, turn);
			},
			...(specs.length > 0 ? { customTools: customTools(specs, signal) } : {}),
		});
		sentRun = sent;
		void traceGrokBuildTurn("send-end");
		agent.run = sent;
		agent.seen = remember(turn.messages);
		if (signal?.aborted) {
			await sent.cancel().catch(() => undefined);
			finishAborted(current);
			await dispose();
			return;
		}
		// A regenerated answer cut the run while this send resolved. The
		// message is closed and the agent is gone, so stop the orphan run and
		// drive nothing.
		if (live !== agent) {
			await sent.cancel().catch(() => undefined);
			return;
		}
		await turn.options?.onResponse?.({ status: 200, headers: {} }, turn.model);
		startDrive(sent, driveToken, turn);
	} catch (error) {
		if (turn.options?.signal?.aborted) {
			await failAborted(turn);
			return;
		}
		if (turn.partial.stopReason !== "error") fail(turn, errorText(error, turn.scrub));
		await dispose();
	}
}

// A call whose translated Pi arguments miss a required field never parks. An empty
// delivery keeps the misnesting error. The check runs after translation, so an edit
// whose hunks supply the path still parks.
function rejectionForMissingRequired(
	spec: GrokBuildToolSpec,
	args: Record<string, SDKJsonValue>,
): string | undefined {
	const required = spec.inputSchema?.required;
	if (!Array.isArray(required)) return undefined;
	const fields: string[] = [];
	const seen = new Set<string>();
	for (const field of required) {
		if (typeof field !== "string" || seen.has(field)) continue;
		seen.add(field);
		fields.push(field);
	}
	if (fields.length === 0) return undefined;
	// A delivery that is not an object, such as null, translates to one empty record.
	const records = args === null || typeof args !== "object" ? [{}] : piToolCalls(spec.name, args);
	const missing = fields.filter((field) => records.some((record) => record[field] === undefined));
	if (missing.length === 0) return undefined;
	const carriesFields =
		args !== null &&
		typeof args === "object" &&
		!Array.isArray(args) &&
		Object.keys(args).length > 0;
	if (!carriesFields) {
		return `The ${spec.name} tool call arrived with no arguments. It requires ${missing.join(", ")}. Send the tool's parameters inside the arguments object of the tool call, not as fields beside the tool name.`;
	}
	return `The ${spec.name} tool call is missing required parameter${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. Call it again with every required parameter inside the arguments object.`;
}

function customTools(
	specs: readonly GrokBuildToolSpec[],
	signal: AbortSignal | undefined,
): Record<string, IsolateTool> {
	const tools: Record<string, IsolateTool> = {};
	for (const spec of specs) {
		tools[spec.name] = {
			description: spec.description,
			...(spec.inputSchema ? { inputSchema: spec.inputSchema } : {}),
			execute: (args, context) => {
				stepDeliveredCalls += 1;
				const namedId = context.toolCallId ? context.toolCallId : undefined;
				if (namedId) {
					// Every delivery that reaches this executor counts as executed,
					// including a rejection or a late call, so a call the SDK
					// finishes without ever invoking it stands out.
					turnExecutedCallIds.add(namedId);
					const existing = parks.get(namedId);
					if (existing) {
						void traceGrokBuildTurn("execute", { name: spec.name, late: false });
						scheduleFlush();
						return existing.promise;
					}
				} else {
					// A delivery with no call id cannot be correlated with its
					// tool-call-started frame, so the vanished-call close stands down.
					unnamedExecuteSeen = true;
				}
				let resolveResult: (result: SDKCustomToolResult) => void = () => undefined;
				let rejectResult: (error: Error) => void = () => undefined;
				const promise = new Promise<SDKCustomToolResult>((resolve, reject) => {
					resolveResult = resolve;
					rejectResult = reject;
				});
				promise.catch(() => undefined);
				const rejectedText = rejectionForMissingRequired(spec, args);
				if (rejectedText) {
					// The rejection answers the call even after its step delivered, so the model
					// learns the real defect instead of a lateness it cannot act on.
					const rejectId = namedId ?? randomUUID();
					const answeredBefore = namedId ? answeredIds.has(namedId) : false;
					if (!answeredBefore) {
						if (namedId) answeredIds.add(namedId);
						rejectedIds.add(rejectId);
					}
					void traceGrokBuildTurn("execute", {
						name: spec.name,
						late: !sink || sink.closed,
						rejected: true,
					});
					void logGrokBuildToolArgs({
						toolCallId: rejectId,
						name: spec.name,
						raw: args,
						translated: {},
						rejected: true,
					});
					resolveResult({
						content: [
							{
								type: "text",
								text: rejectedText,
							},
						],
						isError: true,
					});
					// A rejection can complete the announced set, so delivery must be re-armed.
					scheduleFlush();
					return promise;
				}
				if (!sink || sink.closed) {
					void traceGrokBuildTurn("execute", { name: spec.name, late: true });
					resolveResult({
						content: [
							{ type: "text", text: "Grok Build tool call arrived after its step was delivered." },
						],
						isError: true,
					});
					return promise;
				}
				void traceGrokBuildTurn("execute", { name: spec.name, late: false });
				const id = namedId ?? randomUUID();
				// A call parking under an id cancels that id's rejection credit, so one
				// physical call counts once whether it parked or was rejected.
				rejectedIds.delete(id);
				if (namedId) answeredIds.delete(namedId);
				const park: Park = {
					id,
					name: spec.name,
					args,
					emitted: false,
					settled: false,
					clear: () => undefined,
					promise,
					resolve: resolveResult,
					reject: rejectResult,
				};
				const onAbort = () => {
					if (!settle(park)) return;
					park.reject(new Error("Operation aborted"));
					void live?.run?.cancel().catch(() => undefined);
				};
				park.clear = () => signal?.removeEventListener("abort", onAbort);
				parks.set(id, park);
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
				scheduleFlush();
				return promise;
			},
		};
	}
	return tools;
}

function matchingResults(messages: readonly Message[]): ToolResultMessage[] {
	const results: ToolResultMessage[] = [];
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		if (!parks.has(message.toolCallId) && !splitEdits.has(message.toolCallId)) continue;
		results.push(message);
	}
	return results;
}

function resolvePark(message: ToolResultMessage): void {
	const split = splitEdits.get(message.toolCallId);
	if (split) {
		if (split.park.settled) {
			for (const id of split.ids) splitEdits.delete(id);
			return;
		}
		split.results.set(message.toolCallId, message);
		if (split.results.size < split.ids.length) return;
		for (const id of split.ids) splitEdits.delete(id);
		if (!settle(split.park)) return;
		split.park.resolve(combinedEditResult(split.ids, split.results));
		return;
	}
	const park = parks.get(message.toolCallId);
	if (!park || !settle(park)) return;
	park.resolve(sdkResult(message));
}

function combinedEditResult(
	ids: readonly string[],
	results: ReadonlyMap<string, ToolResultMessage>,
): SDKCustomToolResult {
	const texts: string[] = [];
	let failed = false;
	for (const id of ids) {
		const message = results.get(id);
		if (!message) continue;
		if (message.isError) failed = true;
		const text = message.content
			.flatMap((block) => (block.type === "text" ? [block.text] : []))
			.join("\n");
		if (text.length > 0) texts.push(text);
	}
	const body = texts.join("\n");
	if (failed)
		return {
			content: [{ type: "text", text: body.length > 0 ? body : "Tool failed." }],
			isError: true,
		};
	return body;
}

function sdkResult(message: ToolResultMessage): SDKCustomToolResult {
	const blocks: SDKCustomToolContent[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text.length > 0) {
			blocks.push({ type: "text", text: block.text });
		}
		if (block.type === "image" && block.data.length > 0) {
			blocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
		}
	}
	if (message.isError) {
		return {
			content: blocks.length > 0 ? blocks : [{ type: "text", text: "Tool failed." }],
			isError: true,
		};
	}
	const only = blocks[0];
	if (blocks.length === 1 && only?.type === "text") return only.text;
	if (blocks.length === 0) return "";
	return { content: blocks };
}

function rejectParks(message: string): void {
	splitEdits.clear();
	for (const park of [...parks.values()]) {
		if (!settle(park)) continue;
		park.reject(new Error(message));
	}
}

function settle(park: Park): boolean {
	if (park.settled) return false;
	park.settled = true;
	park.clear();
	parks.delete(park.id);
	return true;
}

// execute() runs before the sentence's text deltas. On one grok-4.7 step the
// widest text gap was 28ms, and tool-requests-listed followed the last text
// by 11ms. Closing on the next microtask, once the announced calls had parked,
// cut the sentence at that gap and the rest was written onto the next reply.
// The announced set waits out this same quiet gap, including while the step is
// open. A later text-delta rearms it. The SDK completes the step only after
// those tools finish, so waiting for step-completed never delivers them. A
// short set stays parked while the step is open, and a later call in that step
// is not rejected. step-completed still delivers a short set. With no step
// event, this quiet gap delivers the calls that arrived so the turn cannot
// stay on Working. A later start in one open step was measured 3549ms after
// the previous start. A short set that is still short 8s after the last park
// is delivered. The missing call is not going to park, and step-completed
// waits on the calls that did, so the turn would stay on Working.
const FLUSH_QUIET_MS = 100;
const FLUSH_STALL_MS = 8_000;

// A run can die without reporting a failure: the Grok Build agent child exits
// or its transport drops mid-stream, `wait()` never settles, and no further
// updates arrive. The open sink then leaves the turn waiting forever, which
// hung the daily digest for tens of minutes. A dead child is the isolate
// supervisor's job, which fails the turn in seconds, and a live run can spend
// minutes before its next update — a long prefill or a long thinking pass
// streams nothing, and measured first-update gaps reach 100s — so update
// silence alone never fails a turn. This deadline is the only clock: it arms
// once per provider turn and the first close of its sink disarms it, and it
// does not restart, so a turn whose run never completes, silent or trickling
// (one session hung 82 minutes on a trickling run), fails with a retryable
// error inside the bound instead of waiting forever. A first send's prefill
// is silent for its whole length, and a prompt near the context window can
// outlast the base bound while its run is alive — a ~690k-token prefill
// stayed silent past ten minutes, and failing it made Pi retry the entire
// prefill on a fresh agent. The text a turn sends or steers into its run
// therefore extends the armed deadline once, by a prefill allowance estimated
// from its character count with the same conservative chars-per-token the
// replay budget uses, capped at the context window: a prompt past the window
// errors or hangs, and the allowance must not grow with it. A max-thinking
// glm turn can also stream past the base bound while its run is alive and
// still working: one classification turn streamed 245k characters of thinking
// inside ten minutes and was cut mid-thought, its retries streamed 351k to
// 386k inside 1170s and were cut the same way, and another turn streamed
// 578s and completed. The base bound is therefore thirty minutes: a live thinking
// turn that needs twenty minutes completes, and a silent or trickling run
// still fails inside a bounded wait. The base bound also moves per process
// through PI_GROK_BUILD_TURN_DEADLINE_SECONDS, in seconds, so a live
// session can be tuned without a release.
export const TURN_DEADLINE_MS = 1_800_000;
export const GROK_BUILD_TURN_DEADLINE_SECONDS_ENV = "PI_GROK_BUILD_TURN_DEADLINE_SECONDS";
export const PREFILL_MS_PER_TOKEN = 2;
// Node collapses a setTimeout delay past this ceiling onto one millisecond,
// so an armed deadline never exceeds it.
const MAX_TIMER_MS = 2_147_483_647;
let turnDeadlineMs: number | undefined;
let turnDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
let turnDeadlineBoundMs = 0;

// A pinned hook ignores the env override, so a test that pins a bound keeps
// it regardless of the shell the suite runs under.
export function setGrokBuildTurnDeadlineMs(ms: number | undefined): void {
	turnDeadlineMs = ms;
}

// The env holds the bound in seconds, because a person tunes it at a shell
// prompt. An empty or invalid value keeps the built-in bound.
export function grokBuildTurnDeadlineOverrideMs(
	env: Record<string, string | undefined> = process.env,
): number | undefined {
	const raw = env[GROK_BUILD_TURN_DEADLINE_SECONDS_ENV]?.trim();
	if (!raw) return undefined;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
	// A positive value below half a millisecond rounds to a zero deadline,
	// so it is rejected, and a value past the timer ceiling stops at the
	// ceiling, because the timer cannot hold a larger delay.
	const ms = Math.min(Math.round(seconds * 1000), MAX_TIMER_MS);
	return ms > 0 ? ms : undefined;
}

export function grokBuildPrefillAllowanceMs(promptChars: number, contextWindow: number): number {
	if (promptChars <= 0 || contextWindow <= 0) return 0;
	const estimatedTokens = Math.min(Math.ceil(promptChars / REPLAY_CHARS_PER_TOKEN), contextWindow);
	return estimatedTokens * PREFILL_MS_PER_TOKEN;
}

function fireGrokBuildTurnDeadline(): void {
	turnDeadlineTimer = undefined;
	const current = sink;
	// The clock can fire before this turn's sink opens, while the send setup
	// still awaits: returning there would leave the turn with no clock at all,
	// so the clock re-arms and the turn stays bounded. A closed sink disarmed
	// the clock already, so this arm only covers the not-yet-open window.
	if (!current || current.closed) {
		if (!current) turnDeadlineTimer = setTimeout(fireGrokBuildTurnDeadline, turnDeadlineBoundMs);
		return;
	}
	finishError(
		current,
		`Grok Build turn timed out: no completion for ${Math.round(turnDeadlineBoundMs / 1000)}s. The turn was failed and the agent disposed.`,
	);
	void dispose();
}

export function armGrokBuildTurnDeadline(): void {
	if (turnDeadlineTimer !== undefined) clearTimeout(turnDeadlineTimer);
	turnDeadlineBoundMs = turnDeadlineMs ?? grokBuildTurnDeadlineOverrideMs() ?? TURN_DEADLINE_MS;
	turnDeadlineTimer = setTimeout(fireGrokBuildTurnDeadline, turnDeadlineBoundMs);
}

// The prefill allowance re-arms the clock with the whole bound, once, before
// the run's first update. Splitting the difference against the wall clock
// would let a laptop sleep or a clock step between the arm and the send eat
// the budget and fail the turn on wake, and the timer clock does not tick
// while the machine sleeps, so the bound counts from here.
export function extendGrokBuildTurnDeadline(extraMs: number): void {
	if (extraMs <= 0 || turnDeadlineTimer === undefined) return;
	// The allowance must not push the armed delay past the timer ceiling,
	// where Node collapses it onto an immediate fire.
	turnDeadlineBoundMs = Math.min(turnDeadlineBoundMs + extraMs, MAX_TIMER_MS);
	clearTimeout(turnDeadlineTimer);
	turnDeadlineTimer = setTimeout(fireGrokBuildTurnDeadline, turnDeadlineBoundMs);
}

function endGrokBuildTurnDeadline(): void {
	if (turnDeadlineTimer === undefined) return;
	clearTimeout(turnDeadlineTimer);
	turnDeadlineTimer = undefined;
}

function freshParks(): Park[] {
	return [...parks.values()].filter((park) => !park.emitted);
}

function clearFlushTimer(): void {
	if (flushTimer !== undefined) {
		clearTimeout(flushTimer);
		flushTimer = undefined;
	}
	if (stallTimer !== undefined) {
		clearTimeout(stallTimer);
		stallTimer = undefined;
	}
}

function armStall(): void {
	if (stallTimer !== undefined) clearTimeout(stallTimer);
	stallTimer = setTimeout(() => {
		stallTimer = undefined;
		const pending = freshParks();
		if (pending.length === 0 || !stepOpen || announcedSetParked(pending)) return;
		expectedToolCount = undefined;
		flushParks();
	}, FLUSH_STALL_MS);
}

function announcedSetParked(fresh: readonly Park[]): boolean {
	return (
		expectedToolCount !== undefined &&
		expectedToolCount > 0 &&
		fresh.length + rejectedIds.size >= expectedToolCount
	);
}

function scheduleFlush(): void {
	const fresh = freshParks();
	if (fresh.length === 0) return;
	if (stepOpen && !announcedSetParked(fresh)) {
		clearFlushTimer();
		armStall();
		return;
	}
	clearFlushTimer();
	flushTimer = setTimeout(() => {
		flushTimer = undefined;
		const pending = freshParks();
		if (pending.length === 0) return;
		// step-started can win the race against a timer armed by an earlier
		// execute(). A short flush while the step is open drops the calls
		// that have not parked yet. A full announced set still flushes. The
		// quiet gap is what kept the rest of the sentence on this message.
		if (stepOpen && !announcedSetParked(pending)) armStall();
		if (stepOpen && !announcedSetParked(pending)) return;
		// The announced count can stay above the calls that parked. Holding
		// the step open for the missing ones leaves the run parked and the
		// UI on "working...".
		if (!announcedSetParked(pending)) expectedToolCount = undefined;
		flushParks();
	}, FLUSH_QUIET_MS);
}

const SENTENCE_TERMINAL = /[.!?:;…。！？：；)\]}）】》]/u;
const SENTENCE_CLOSING_QUOTE = /["'`”’»]/u;
const SENTENCE_BOUNDARY = new RegExp(
	`${SENTENCE_TERMINAL.source}${SENTENCE_CLOSING_QUOTE.source}*[ \\t\\r]*`,
	"gu",
);
const HOLD_TAIL_MAX_CHARS = 2000;

// A quote ends a sentence only by closing one: it follows terminal
// punctuation, possibly through further quotes. A bare trailing quote is
// mid-word — the model streams "it" and continues "s a closure" on the next
// delta — so a tail that ends on one is torn and held for the next provider
// call.
// The character that ends a sentence, through any closing quotes, or
// undefined when the text does not end sentence-final.
function sentenceTerminal(text: string): string | undefined {
	let end = text.length;
	while (end > 0 && SENTENCE_CLOSING_QUOTE.test(text.charAt(end - 1))) end--;
	const terminal = text.charAt(end - 1);
	return end > 0 && SENTENCE_TERMINAL.test(terminal) ? terminal : undefined;
}

function endsSentenceFinal(trimmed: string): boolean {
	return sentenceTerminal(trimmed) !== undefined;
}

// Returns the trailing fragment of a text that does not end a sentence, or
// undefined when the text ends sentence-final, ends at a paragraph break, has
// no sentence boundary at all, or the fragment exceeds the hold cap. The kept
// prose keeps the whitespace after the last boundary; the fragment starts at
// its first non-whitespace character.
function tornTail(text: string): string | undefined {
	if (text.endsWith("\n")) return undefined;
	const trimmed = text.replace(/[ \t\r]+$/u, "");
	if (!trimmed) return undefined;
	if (endsSentenceFinal(trimmed)) return undefined;
	let end = 0;
	for (const match of trimmed.matchAll(SENTENCE_BOUNDARY)) end = match.index + match[0].length;
	if (end === 0) return undefined;
	const tail = trimmed.slice(end);
	if (!tail || tail.length > HOLD_TAIL_MAX_CHARS) return undefined;
	return tail;
}

// The first live delta after a step-completed left the sink open starts a
// new generation: Grok Build finished that step's tool calls without
// delivering them, and the fresh sentence otherwise glues onto the previous
// generation's last one. A held fragment reopened at open arms the same
// way, and the gap decides on the content: a torn mid-sentence tail stays
// glued, a completed one separates, and a delta that opens with whitespace
// brings its own.
// Whether the junction then needs a space is a rendering fact, not a list
// of marks: a character in the East Asian Wide and Fullwidth classes of
// UAX #11 already renders with its own advance, so nothing is added after
// it. Any other terminal is narrow and leaves no visible gap, so the space
// supplies one.
const SELF_SEPARATING =
	/[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/u;

function stepBoundaryGap(existing: string, delta: string): string {
	if (existing.length === 0) return "";
	if (/\s$/u.test(existing) || /^\s/u.test(delta)) return "";
	const terminal = sentenceTerminal(existing);
	if (terminal === undefined) return "";
	return SELF_SEPARATING.test(terminal) ? "" : " ";
}

// The block a sink's OpenBlocks keeps for one kind, or the empty string
// before it opened one. One message holds at most one block of each kind.
function sinkBlock(current: Sink, kind: "text" | "thinking"): string {
	for (const block of current.partial.content) {
		if (block.type === "text" && kind === "text") return block.text;
		if (block.type === "thinking" && kind === "thinking") return block.thinking;
	}
	return "";
}

// A fragment still held when a message ends without a same-run continuation —
// a stop, an abort, an error, or a regenerated-answer cut — returns to that
// message as a closing thinking block, so it never opens a later turn.
function returnHeldThinking(current: Sink): void {
	if (held.thinking.length === 0) return;
	void traceGrokBuildTurn("tail-returned", { chars: held.thinking.join("").length });
	flushHeldThinking(current.blocks);
}

function flushParks(): void {
	const current = sink;
	if (!current || current.closed) return;
	const fresh = freshParks();
	if (fresh.length === 0) return;
	if (
		expectedToolCount !== undefined &&
		expectedToolCount > 0 &&
		fresh.length + rejectedIds.size < expectedToolCount
	) {
		void traceGrokBuildTurn("flush-held", { fresh: fresh.length, expected: expectedToolCount });
		return;
	}
	void traceGrokBuildTurn("flush", { fresh: fresh.length });
	clearFlushTimer();
	expectedToolCount = undefined;
	rejectedIds.clear();
	// A tail that does not end a sentence is torn by this tool call: the rest
	// of the sentence is generated only after the result, on the next provider
	// call this close guarantees. Hold the fragment so that call opens with it,
	// and this message closes on finished prose. The truncated block rides the
	// text_end and thinking_end events, so the retraction reaches live
	// rendering and the stored transcript alike.
	// The close ends finished prose in both blocks: each block whose tail does
	// not end a sentence gives that tail up into the held buffers, and the next
	// provider call reopens it.
	for (const block of current.partial.content) {
		if (block.type === "text") {
			const tail = tornTail(block.text);
			if (tail !== undefined) {
				block.text = block.text.slice(0, block.text.length - tail.length);
				held.text = `${tail}${held.text}`;
				void traceGrokBuildTurn("tail-held", { kind: "text", chars: tail.length, at: "close" });
			}
		} else if (block.type === "thinking") {
			const tail = tornTail(block.thinking);
			if (tail !== undefined) {
				block.thinking = block.thinking.slice(0, block.thinking.length - tail.length);
				holdThinking(tail);
				void traceGrokBuildTurn("tail-held", { kind: "thinking", chars: tail.length, at: "close" });
			}
		}
	}
	// The Pi stream closes on toolUse while wait() stays open. The next provider call resolves these parks.
	current.blocks.close();
	for (const park of fresh) {
		park.emitted = true;
		const calls = piToolCalls(park.name, park.args);
		const ids = calls.map((_, index) => (index === 0 ? park.id : `${park.id}:${String(index)}`));
		if (calls.length > 1) {
			const split: SplitEdit = { park, ids, results: new Map() };
			for (const id of ids) splitEdits.set(id, split);
		}
		calls.forEach((toolArguments, index) => {
			const id = ids[index] ?? park.id;
			void logGrokBuildToolArgs({
				toolCallId: id,
				name: park.name,
				raw: park.args,
				translated: toolArguments,
			});
			const call: ToolCall = {
				type: "toolCall",
				id,
				name: park.name,
				arguments: toolArguments,
			};
			current.partial.content.push(call);
			const at = current.partial.content.length - 1;
			current.stream.push({ type: "toolcall_start", contentIndex: at, partial: current.partial });
			current.stream.push({
				type: "toolcall_end",
				contentIndex: at,
				toolCall: call,
				partial: current.partial,
			});
		});
	}
	current.partial.stopReason = "toolUse";
	settleCalls(current.partial.usage, usageModel);
	closeSink(current);
	void traceGrokBuildTurn("close", { reason: "toolUse" });
	current.stream.push({ type: "done", reason: "toolUse", message: current.partial });
}

const PATH_ARGUMENT_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);

function piArguments(name: string, args: Record<string, SDKJsonValue>): JsonObject {
	const parsed = JSON.parse(JSON.stringify(args)) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	let record = parsed as JsonObject;
	if (PATH_ARGUMENT_TOOLS.has(name) && typeof record.file_path === "string") {
		const { file_path: filePath, ...rest } = record;
		record = typeof rest.path === "string" ? rest : { ...rest, path: filePath };
	}
	if (name === "write" && typeof record.contents === "string") {
		const { contents, ...rest } = record;
		record = typeof rest.content === "string" ? rest : { ...rest, content: contents };
	}
	return record;
}

function piToolCalls(name: string, args: Record<string, SDKJsonValue>): JsonObject[] {
	const record = piArguments(name, args);
	if (name !== "edit" || !Array.isArray(record.edits)) return [record];
	const top = typeof record.path === "string" ? record.path : undefined;
	const groups = new Map<string, JsonObject[]>();
	let sawNested = false;
	for (const edit of record.edits) {
		if (!isJsonObject(edit)) return [record];
		const nested = nestedEditPath(edit);
		if (nested) sawNested = true;
		const file = nested ?? top;
		if (!file) return [record];
		const hunks = groups.get(file);
		const hunk = withoutEditPath(edit);
		if (hunks) hunks.push(hunk);
		else groups.set(file, [hunk]);
	}
	if (!sawNested) return [record];
	return [...groups.entries()].map(([path, edits]) => ({ path, edits }));
}

function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nestedEditPath(edit: JsonObject): string | undefined {
	if (typeof edit.path === "string") return edit.path;
	if (typeof edit.file_path === "string") return edit.file_path;
	return undefined;
}

function withoutEditPath(edit: JsonObject): JsonObject {
	const hunk: JsonObject = {};
	for (const [key, value] of Object.entries(edit)) {
		if (key === "path" || key === "file_path") continue;
		hunk[key] = value;
	}
	return hunk;
}

function openSink(turn: GrokBuildTurn): Sink {
	stepOpen = false;
	startedCalls.clear();
	turn.stream.push({ type: "start", partial: turn.partial });
	const current: Sink = {
		stream: turn.stream,
		partial: turn.partial,
		blocks: new OpenBlocks(turn.stream, turn.partial),
		closed: false,
		agent: live,
		sawText: false,
		answerStreamed: false,
		stepHasAnswer: false,
		thinkingStreamed: false,
		textGapArmed: false,
		thinkingGapArmed: false,
		turnEnded: false,
		stepInterleaved: false,
	};
	sink = current;
	// A held fragment reopens the message mid-thought: a tail torn
	// mid-sentence continues glued (stepBoundaryGap returns no space for
	// it), while a fragment completed while held ends sentence-final and
	// the live text after it starts a new sentence. Arm both kinds and let
	// the gap decide on the content.
	const heldThinking = held.thinking.some((part) => part.length > 0);
	flushHeldThinking(current.blocks);
	if (heldThinking) current.thinkingGapArmed = true;
	if (held.text) {
		current.blocks.appendText(held.text);
		current.sawText = true;
		current.textGapArmed = true;
		held.text = "";
	}
	// A boundary armed inside the held buffers is spent here: the flush
	// above armed the sink's flags for the one junction that remains,
	// between the held content and the next live delta.
	held.textGapArmed = false;
	held.thinkingGapArmed = false;
	scheduleFlush();
	return current;
}

function closeSink(current: Sink): void {
	// watch and startDrive can both finish the same sink. A second push
	// would make the next real prompt miss the prefix and force a fresh
	// agent. The sink's message is what pi stores, so its mark extends the
	// agent's seen marks to cover what the agent holds, and a dropped or
	// rewritten answer then fails the continues() prefix.
	if (current.closed) return;
	endGrokBuildTurnDeadline();
	current.closed = true;
	if (sink === current) sink = undefined;
	current.agent?.seen.push(grokBuildMessageMark(current.partial));
}

function watch(signal: AbortSignal | undefined): void {
	unwatch?.();
	unwatch = undefined;
	if (!signal) return;
	const onAbort = () => {
		rejectParks("Operation aborted");
		void live?.run?.cancel().catch(() => undefined);
		const current = sink;
		if (current && !current.closed) finishAborted(current);
	};
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort);
	unwatch = () => signal.removeEventListener("abort", onAbort);
}

// The started and completed payloads of a vanished call are the only record of
// what Grok Build ran server-side, and whether the completed update carried
// the tool's result, which is the fact that decides whether a later fix could
// recover that result instead of failing the turn. Occurrences are days
// apart, so the detection writes them out at once, scrubbed, beside the
// protocol-frame dumps, and the vanished-step line names the file.
function dumpVanishedCall(
	id: string,
	payloads: { started?: SDKToolCall; completed?: SDKToolCall } | undefined,
	scrub: (text: string) => string,
): string {
	try {
		const dir = grokBuildTempDir("vanished-call");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `${randomUUID()}.json`);
		writeFileSync(
			file,
			scrub(
				JSON.stringify(
					{
						callId: id,
						startedToolCall: payloads?.started,
						completedToolCall: payloads?.completed,
					},
					null,
					2,
				),
			),
		);
		return file;
	} catch {
		return "";
	}
}

// A retried run replays recorded steps whose calls an earlier turn of this
// agent already executed. One replay rides a normal resume, and these lines
// count the cycles so a storm that keeps replaying while nothing new parks
// stands out in the trace instead of reading as a turn that simply went
// quiet. Each counted id leaves startedCalls, so a later quiet step does
// not count it again; only a step that starts it anew does. The one call
// site, ahead of every early return in the step-completed handler, also
// catches a replay that streams while a steer is still in flight, before
// the resumed turn opens its sink, and returns the count so a replayed
// call can count as delivered for the unfulfilled-listing line.
function countReplayedStep(): number {
	const replayed = [...startedCalls.keys()].filter((id) => earlierExecutedCallIds.has(id));
	if (replayed.length === 0) return 0;
	for (const id of replayed) startedCalls.delete(id);
	replayedSteps += 1;
	void traceGrokBuildTurn("replayed-step", { calls: replayed.length, cycle: replayedSteps });
	return replayed.length;
}

// A step that announced more tool calls than reached this executor. One
// source is a Grok Build refusal before invocation: the runtime rejects a
// tool call whose arguments fail its object parse, the model sees that error
// and retries inside the run, and no started frame or execute ever arrives.
// The other is the backend's tool discovery: a GetDynamicTools call is
// announced like any other and answered inside the run, so it never reaches
// this executor either. A replayed call is neither: its listing re-announces
// a call this executor ran in an earlier turn, so it counts as delivered and
// leaves no line. The frames cannot tell the others apart, so the line
// marks the shortfall either way; a refusal shows as lines on consecutive
// steps while the model re-emits the same tool, a discovery as one line
// before the model's first delivery on that tool. The run stays alive, so
// this line is the only pi-side record of the shortfall.
function traceUnfulfilledListing(): void {
	const listed = stepListedCalls;
	const delivered = stepDeliveredCalls;
	stepListedCalls = 0;
	stepDeliveredCalls = 0;
	if (listed <= delivered) return;
	void traceGrokBuildTurn("unfulfilled-listing", { listed, delivered });
}

function applyUpdate(update: InteractionUpdate, turn: GrokBuildTurn): void {
	void traceGrokBuildTurn(DELTA_TYPES.has(update.type) ? "delta" : "update", {
		type: update.type,
		...(update.type === "tool-requests-listed" ? { callCount: update.callCount } : {}),
		...(update.type === "tool-call-started" || update.type === "tool-call-completed"
			? {
					callId: update.callId,
					tool: update.toolCall?.type ?? "",
					...(update.type === "tool-call-completed"
						? { hasResult: update.toolCall?.result !== undefined }
						: {}),
				}
			: {}),
	});
	void turn.options?.onProviderStreamEvent?.(update, turn.model);
	// A full announced set still has to be delivered after the step opens.
	// Clearing its timer here and not arming it again leaves the turn on Working.
	if (update.type === "step-started") {
		// A repeated start inside one open step keeps this step's rejection credits.
		const repeatedStart = stepOpen;
		if (!repeatedStart) {
			rejectedIds.clear();
			stepListedCalls = 0;
			stepDeliveredCalls = 0;
		}
		stepOpen = true;
		const current = sink;
		if (current && !current.closed) {
			// A repeated start is not a step boundary, so an armed interleave
			// marker survives it and the resumed text still records its prefix.
			if (!repeatedStart) current.stepInterleaved = false;
		}
		scheduleFlush();
		return;
	}
	if (update.type === "step-completed") {
		stepOpen = false;
		// A replayed call reached this executor in an earlier turn, so it
		// counts as delivered before the shortfall is traced. Counting here,
		// ahead of every early return, keeps a replay that rides a flush or a
		// closed sink from lingering into a later step's count.
		stepDeliveredCalls += countReplayedStep();
		traceUnfulfilledListing();
		const current = sink;
		if (!current || current.closed) {
			// A step completed while its message's deltas are held for a
			// resumed turn, so the deltas that follow start a new generation
			// and their junction inside the held buffers needs the same
			// separator a live boundary gets. The gap decides on the content,
			// so arming both kinds is safe.
			if (live !== undefined) {
				held.textGapArmed = true;
				held.thinkingGapArmed = true;
			}
			return;
		}
		expectedToolCount = undefined;
		rejectedIds.clear();
		if (freshParks().length > 0) {
			flushParks();
			return;
		}
		// The step ended with the sink still open, so its calls never reached
		// this executor and a later live delta starts a new generation. Arm the
		// separator for each kind this sink already streamed live; a flush above
		// closed the sink and the arming with it.
		if (current.answerStreamed) current.textGapArmed = true;
		if (current.thinkingStreamed) current.thinkingGapArmed = true;
		// Grok Build sends step-completed only after the step's tool calls
		// finish, so a call whose execute is still in flight holds it back.
		// A completion alone never cuts: the server can name a call complete
		// before the executor sees it. A call the step started that never
		// reached this executor splits on whether its completed update
		// carried a result. With one, the backend finished the call itself
		// and already told the model the outcome, so the run goes on without
		// Pi: the model retries the call in a later step (the shape a
		// pre-invocation refusal already shows) or answers with text, and
		// the sink stays open for either. Without one, the run can be
		// waiting on a delivery that never comes, and no delivery can ever
		// close the sink, so the turn would ride to its deadline.
		if (!unnamedExecuteSeen) {
			const vanished = [...startedCalls.keys()].filter(
				(id) => !turnExecutedCallIds.has(id) && !earlierExecutedCallIds.has(id),
			);
			const unanswered = vanished.filter(
				(id) => startedCalls.get(id)?.completed?.result === undefined,
			);
			if (unanswered.length > 0) {
				const id = unanswered[0] ?? "";
				const payloads = startedCalls.get(id);
				const completed = payloads?.completed;
				void traceGrokBuildTurn("vanished-step", {
					callId: id,
					tool: completed?.type ?? payloads?.started?.type ?? "",
					hasResult: completed?.result !== undefined,
					// The dump runs only while the trace is on: the vanished-step
					// line that names the file exists only then, so a dump written
					// with the trace off would be a file nothing names.
					dump: grokBuildTurnTraceEnabled() ? dumpVanishedCall(id, payloads, turn.scrub) : "",
				});
				// The streamed text is a preamble the vanished call never
				// fulfilled, and the rewrite that follows can concatenate a
				// second generation onto it, so no answer here is kept: the
				// turn fails with a retryable error and pi replays it whole.
				failWithoutReply(current, VANISHED_STEP);
			} else if (vanished.length > 0) {
				for (const id of vanished) {
					const payloads = startedCalls.get(id);
					const completed = payloads?.completed;
					void traceGrokBuildTurn("vanished-step", {
						callId: id,
						tool: completed?.type ?? payloads?.started?.type ?? "",
						hasResult: completed?.result !== undefined,
						recovered: true,
						// The dump follows the trace-on rule of the fail path above.
						dump: grokBuildTurnTraceEnabled() ? dumpVanishedCall(id, payloads, turn.scrub) : "",
					});
					// The run already answered this call, so its id must not
					// re-report as vanished at a later step-completed.
					startedCalls.delete(id);
				}
			}
		}
		return;
	}
	if (update.type === "tool-call-started") {
		if (update.callId !== undefined) {
			startedCalls.set(update.callId, {
				...startedCalls.get(update.callId),
				started: update.toolCall,
			});
		}
		return;
	}
	if (update.type === "tool-call-completed") {
		if (update.callId !== undefined) {
			startedCalls.set(update.callId, {
				...startedCalls.get(update.callId),
				completed: update.toolCall,
			});
		}
		return;
	}
	if (update.type === "model-call-completed") {
		// A disposed session cannot price a call; a cancelled run's late usage
		// would land on the next message's footer.
		if (live !== undefined) modelCalls.push(update.usage);
		return;
	}
	if (update.type === "tool-requests-listed") {
		// The counter counts even while the sink is closed, so a step that
		// streams whole inside a steer window still traces its shortfall at
		// step-completed; the announced-set machinery below stays sink-scoped.
		// The counter accumulates, reading the frame as calls this step
		// announced, while expectedToolCount keeps its pre-existing replacing
		// read; no observed step has listed more than once.
		stepListedCalls += update.callCount;
		if (!sink || sink.closed) return;
		expectedToolCount = update.callCount;
		scheduleFlush();
		return;
	}
	if (update.type === "text-delta") {
		if (!update.text) return;
		const current = sink;
		if (!current || current.closed) {
			// After a dispose no sink ever opens again for these deltas, so
			// holding them would spill a cancelled run into the next message.
			if (live !== undefined) {
				if (held.textGapArmed) {
					held.text += stepBoundaryGap(held.text, update.text);
					held.textGapArmed = false;
				}
				held.text += update.text;
			}
			return;
		}
		if (current.stepInterleaved) {
			current.stepInterleaved = false;
			// The prefix shows what the resumed generation wrote, so the next
			// incident settles continuation versus restart at a glance.
			void traceGrokBuildTurn("interleave-text", { prefix: turn.scrub(update.text.slice(0, 120)) });
		}
		const textGap = current.textGapArmed
			? stepBoundaryGap(sinkBlock(current, "text"), update.text)
			: "";
		current.textGapArmed = false;
		current.blocks.appendText(textGap + update.text);
		current.sawText = true;
		current.answerStreamed = true;
		current.stepHasAnswer = true;
		scheduleFlush();
		return;
	}
	if (update.type === "thinking-delta") {
		if (!update.text) return;
		const current = sink;
		if (!current || current.closed) {
			if (live !== undefined) {
				if (held.thinkingGapArmed) {
					const gap = stepBoundaryGap(held.thinking.join(""), update.text);
					held.thinkingGapArmed = false;
					if (gap) holdThinking(gap);
				}
				holdThinking(update.text);
			}
			return;
		}
		// Thinking after Grok Build ended the turn is the backend rewriting
		// on its own, the storm that never ends the run, so the cut is
		// immediate. A turn that ended with nothing streamed also cuts: Grok
		// Build restarting on its own with no reply to keep would never end
		// the run, so the message closes and the session can retry. An
		// announced tool set or a parked call is never a rewrite; the flush
		// machinery owns that step.
		if (current.turnEnded && expectedToolCount === undefined && freshParks().length === 0) {
			if (current.sawText) cutRegeneratedAnswer(current);
			else failWithoutReply(current, NO_REPLY_REWRITE);
			return;
		}
		// Thinking after answer text inside a live step once armed a cut
		// here and the next text confirmed a rewrite. Measured live runs
		// showed the shape is a stalled stream resuming toward more text or
		// tool calls, both cuts that fired on it ended live turns mid-work,
		// and no confirmed same-step rewrite ever appeared in the trace, so
		// the thinking is kept as the message's own. The events mark the
		// shape so the next incident shows what followed it.
		if (
			!current.stepInterleaved &&
			current.answerStreamed &&
			current.stepHasAnswer &&
			expectedToolCount === undefined &&
			freshParks().length === 0
		) {
			current.stepInterleaved = true;
			void traceGrokBuildTurn("interleave");
		}
		const thinkingGap = current.thinkingGapArmed
			? stepBoundaryGap(sinkBlock(current, "thinking"), update.text)
			: "";
		current.thinkingGapArmed = false;
		current.blocks.appendThinking(thinkingGap + update.text);
		current.thinkingStreamed = true;
		return;
	}
	if (update.type === "thinking-completed") {
		// The message's thinking block stays open across segments; a segment
		// boundary tears nothing.
		const current = sink;
		if ((!current || current.closed) && live !== undefined) finishHeldThinking();
		return;
	}
	if (update.type === "turn-ended") {
		const current = sink;
		if (!current || current.closed) {
			// A delivered tool is still running when Grok Build ends the turn and
			// continues the run on its own. The restart interleaves its deltas
			// with the resumed call's, and no update names its generation, so
			// the next turn replays on a fresh run instead of resuming.
			if (parks.size > 0) stormedRun = true;
			return;
		}
		// A pending call owns this step: the flush machinery delivers it and
		// the turn continues from its result.
		if (freshParks().length > 0) return;
		// The turn ended, so an announced set that never parked is dead and
		// must not hold back the cut on a later step.
		expectedToolCount = undefined;
		current.turnEnded = true;
	}
}

function startDrive(run: GrokBuildIsolateRun, token: number, turn: GrokBuildTurn): void {
	void (async () => {
		try {
			void traceGrokBuildTurn("wait-start");
			const result = await run.wait();
			void traceGrokBuildTurn("wait-end", { status: result.status });
			if (token !== driveToken) return;
			const current = sink;
			if (result.status !== "finished") {
				if (current && !current.closed) {
					if (result.status === "cancelled") finishAborted(current);
					else finishError(current, turn.scrub(result.error?.message || "Grok Build run failed."));
				}
				await dispose();
				return;
			}
			if (!current || current.closed) return;
			if (freshParks().length > 0) {
				expectedToolCount = undefined;
				flushParks();
				return;
			}
			settleCalls(current.partial.usage, usageModel);
			if (!current.sawText && result.result) {
				current.blocks.appendText(result.result);
				current.sawText = true;
			}
			returnHeldThinking(current);
			current.blocks.close();
			current.partial.stopReason = "stop";
			closeSink(current);
			void traceGrokBuildTurn("close", { reason: "stop" });
			unwatch?.();
			unwatch = undefined;
			current.stream.push({ type: "done", reason: "stop", message: current.partial });
			const agent = live;
			if (agent) void reconcileGrokBuildBill(agent, current.partial);
		} catch (error) {
			if (token !== driveToken) return;
			const current = sink;
			if (current && !current.closed) finishError(current, errorText(error, turn.scrub));
			await dispose();
		}
	})();
}

// Bills read after the sink closed, so a shutdown that follows a finished
// turn can wait for the reading still in flight. The set holds the
// reconciliation promises; the shutdown path drains it, bounded, before it
// disposes the agent, because the dispose drops whatever bill is left.
const pendingBills = new Set<Promise<void>>();

function reconcileGrokBuildBill(agent: Live, message: AssistantMessage): void {
	const bill = readGrokBuildBill(agent, message);
	pendingBills.add(bill);
	bill.then(
		() => pendingBills.delete(bill),
		() => pendingBills.delete(bill),
	);
}

// The bill for a finished run lands after the sink closed and Pi already
// showed the message with its catalog estimate, so the footer moves to the
// billed cents without reopening the turn. The footer's memory of this
// provider is rawCentsApplied in bills plus catalogDollarsEmitted in
// estimates (plus catalogDollarsUnbilled stranded by earlier agents), so the
// record carries the billed delta minus exactly that; reading the counters at
// resolution time keeps a turn that started meanwhile correct, because its
// catalog cents are part of the sum this bill replaces. A bill from an agent
// the session disposed or replaced is dropped, as before: dispose already
// stranded that agent's catalog dollars, and the next agent's getUsage counts
// from its own zero.
async function readGrokBuildBill(agent: Live, message: AssistantMessage): Promise<void> {
	const billed = await agent.agent.getUsage().catch(() => undefined);
	if (live !== agent) return;
	const rawCents = billed?.cost?.rawCostCents;
	const zeroRaw = rawCents === 0 && rawCentsApplied === 0;
	if (!billed?.cost || rawCents === undefined || !(rawCents > rawCentsApplied || zeroRaw)) return;
	const deltaDollars = (rawCents - rawCentsApplied) / 100;
	const priorCatalog = catalogDollarsEmitted + (zeroRaw ? catalogDollarsUnbilled : 0);
	const correction = deltaDollars - priorCatalog;
	try {
		recordGrokBuildUsage?.({
			kind: "grok-build-bill",
			provider: message.provider,
			model: message.model,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: correction,
					totalFromProvider: true,
				},
			},
		});
	} catch {
		// A session that cannot record the bill keeps the catalog estimate, and
		// the counters stand still so the next bill retries the whole delta.
		return;
	}
	rawCentsApplied = rawCents;
	catalogDollarsEmitted = 0;
	if (zeroRaw) catalogDollarsUnbilled = 0;
	void traceGrokBuildTurn("bill", { cents: rawCents });
}

async function createLive(
	apiKey: string,
	selection: ModelSelection,
	mcp: boolean,
	key: string,
	system: string,
): Promise<Live> {
	const agent = await grokBuildIsolateHost().acquire({
		apiKey,
		model: selection,
		mcp,
		cwd: process.cwd(),
	});
	return { agent, key, system, seen: [] };
}

function watchIsolate(created: Live): void {
	created.agent.onEvent((event) => {
		if (live?.agent !== created.agent) return;
		const message = `${event.detail} The session can retry on a fresh agent.`;
		const current = sink;
		if (current && !current.closed) finishError(current, message);
		rejectParks(message);
		void dispose();
	});
}

async function dispose(): Promise<void> {
	if (disposing) return disposing;
	// A park left over from a run that died mid-turn outlives the agent. The
	// next turn would resolve it and resume the disposed agent, whose run no
	// longer exists, so nothing would ever close that turn's sink. Rejecting
	// here makes the next turn replay on a fresh agent instead.
	rejectParks("Grok Build agent was disposed.");
	clearFlushTimer();
	expectedToolCount = undefined;
	rejectedIds.clear();
	answeredIds.clear();
	startedCalls.clear();
	turnExecutedCallIds.clear();
	earlierExecutedCallIds.clear();
	unnamedExecuteSeen = false;
	stepOpen = false;
	stepListedCalls = 0;
	stepDeliveredCalls = 0;
	stormedRun = false;
	splitEdits.clear();
	const current = live;
	live = undefined;
	held.text = "";
	clearHeldThinking();
	modelCalls = [];
	usageModel = undefined;
	rawCentsApplied = 0;
	catalogDollarsUnbilled += catalogDollarsEmitted;
	catalogDollarsEmitted = 0;
	driveToken += 1;
	unwatch?.();
	unwatch = undefined;
	if (!current) return;
	disposing = (async () => {
		await current.run?.cancel().catch(() => undefined);
		await current.agent.dispose();
	})().finally(() => {
		disposing = undefined;
	});
	return disposing;
}

async function failAborted(turn: GrokBuildTurn): Promise<void> {
	rejectParks("Operation aborted");
	await dispose();
	const current = sink;
	if (current && !current.closed) {
		finishAborted(current);
		return;
	}
	// The turn ends without a sink, so nothing disarms the clock: end it here
	// or it re-arms forever on a turn that is already over.
	endGrokBuildTurnDeadline();
	if (!turn.partial.stopReason || turn.partial.stopReason === "stop") {
		turn.partial.stopReason = "aborted";
		turn.partial.errorMessage = ABORTED;
		void traceGrokBuildTurn("close", { reason: "aborted" });
		turn.stream.push({ type: "error", reason: "aborted", error: turn.partial });
	}
}

function fail(turn: GrokBuildTurn, message: string): void {
	const current = sink;
	if (current && !current.closed) {
		finishError(current, message);
		return;
	}
	// The turn ends without a sink, so nothing disarms the clock: end it here
	// or it re-arms forever on a turn that is already over.
	endGrokBuildTurnDeadline();
	turn.partial.stopReason = "error";
	turn.partial.errorMessage = message;
	void traceGrokBuildTurn("close", { reason: "error" });
	turn.stream.push({ type: "error", reason: "error", error: turn.partial });
}

function finishSink(current: Sink, reason: "aborted" | "error", message: string): void {
	if (current.closed) return;
	returnHeldThinking(current);
	settleCalls(current.partial.usage, usageModel);
	current.partial.stopReason = reason;
	current.partial.errorMessage = message;
	closeSink(current);
	void traceGrokBuildTurn("close", { reason });
	current.stream.push({ type: "error", reason, error: current.partial });
}

function finishAborted(current: Sink): void {
	finishSink(current, "aborted", ABORTED);
}

function finishError(current: Sink, message: string): void {
	finishSink(current, "error", message);
}

// The streamed answer is final and Grok Build started rewriting it. Close the
// message with that answer and cancel the run, so the rewrite is neither
// streamed nor billed. The regenerating call never completes, so its usage
// stays off the message and the message keeps the catalog cost of the calls
// that completed. Deltas after the cut are dropped, not held.
function cutRegeneratedAnswer(current: Sink): void {
	clearFlushTimer();
	settleCalls(current.partial.usage, usageModel);
	returnHeldThinking(current);
	current.blocks.close();
	current.partial.stopReason = "stop";
	closeSink(current);
	void traceGrokBuildTurn("regen-cut");
	void traceGrokBuildTurn("close", { reason: "stop" });
	current.stream.push({ type: "done", reason: "stop", message: current.partial });
	unwatch?.();
	unwatch = undefined;
	void dispose();
}

// The run is continuing on its own, rewriting after a turn end, or it
// finished a tool call Pi never received and never answered. There is no
// reply to keep — streamed text is a preamble the vanished call never
// fulfilled — so the message fails and the session retries instead of
// waiting on a run that never ends.
function failWithoutReply(current: Sink, message: string): void {
	clearFlushTimer();
	settleCalls(current.partial.usage, usageModel);
	returnHeldThinking(current);
	current.blocks.close();
	current.partial.stopReason = "error";
	current.partial.errorMessage = message;
	closeSink(current);
	void traceGrokBuildTurn("regen-cut");
	void traceGrokBuildTurn("close", { reason: "error" });
	current.stream.push({ type: "error", reason: "error", error: current.partial });
	unwatch?.();
	unwatch = undefined;
	void dispose();
}

function remember(messages: readonly Message[]): string[] {
	return messages.map(grokBuildMessageMark);
}

function continues(messages: readonly Message[], seen: readonly string[]): boolean {
	if (messages.length < seen.length) return false;
	for (let index = 0; index < seen.length; index += 1) {
		const message = messages[index];
		if (message === undefined || grokBuildMessageMark(message) !== seen[index]) return false;
	}
	return true;
}

function errorText(error: unknown, scrub: (text: string) => string): string {
	const message = error instanceof Error ? error.message : String(error);
	return scrub(message);
}

export function promptText(payload: unknown, fallback: string): string {
	if (payload === undefined) return fallback;
	if (typeof payload === "string") return payload;
	if (
		typeof payload === "object" &&
		payload !== null &&
		"text" in payload &&
		typeof payload.text === "string"
	) {
		return payload.text;
	}
	return fallback;
}

function settleCalls(usage: Usage, model: Model<Api> | undefined): number {
	if (modelCalls.length === 0) return 0;
	applyModelCalls(usage, modelCalls);
	modelCalls = [];
	if (!model) return 0;
	applyCatalogCost(usage, model);
	if (usage.cost.totalFromProvider) return 0;
	catalogDollarsEmitted += usage.cost.total;
	return usage.cost.total;
}

// One message keeps at most one thinking block and one text block. Grok
// Build interleaves thinking and text token runs, and a block per run stored
// a reply as [thinking, text, thinking, text, ...], which rendered as a
// collapsed thinking marker between every fragment of the answer. Both
// blocks stay open for the message's life and grow at their own index; the
// consumer applies deltas by contentIndex, not by position, so a delta on
// an earlier block is part of the protocol.
export class OpenBlocks {
	private textIndex: number | undefined;
	private thinkingIndex: number | undefined;

	constructor(
		private readonly stream: AssistantMessageEventStream,
		private readonly partial: AssistantMessage,
	) {}

	appendText(delta: string): void {
		if (!delta) return;
		if (this.textIndex === undefined) {
			this.partial.content.push({ type: "text", text: "" });
			this.textIndex = this.partial.content.length - 1;
			this.stream.push({ type: "text_start", contentIndex: this.textIndex, partial: this.partial });
		}
		const block = this.partial.content[this.textIndex];
		if (block?.type !== "text") return;
		block.text += delta;
		this.stream.push({
			type: "text_delta",
			contentIndex: this.textIndex,
			delta,
			partial: this.partial,
		});
	}

	appendThinking(delta: string): void {
		if (!delta) return;
		if (this.thinkingIndex === undefined) {
			this.partial.content.push({ type: "thinking", thinking: "" });
			this.thinkingIndex = this.partial.content.length - 1;
			this.stream.push({
				type: "thinking_start",
				contentIndex: this.thinkingIndex,
				partial: this.partial,
			});
		}
		const block = this.partial.content[this.thinkingIndex];
		if (block?.type !== "thinking") return;
		block.thinking += delta;
		this.stream.push({
			type: "thinking_delta",
			contentIndex: this.thinkingIndex,
			delta,
			partial: this.partial,
		});
	}

	// A completed thinking segment ends nothing: the block stays open and the
	// next thinking delta continues it at the same index.
	endThinking(): void {}

	close(): void {
		if (this.thinkingIndex !== undefined) {
			const block = this.partial.content[this.thinkingIndex];
			if (block?.type === "thinking") {
				this.stream.push({
					type: "thinking_end",
					contentIndex: this.thinkingIndex,
					content: block.thinking,
					partial: this.partial,
				});
			}
		}
		if (this.textIndex !== undefined) {
			const block = this.partial.content[this.textIndex];
			if (block?.type === "text") {
				this.stream.push({
					type: "text_end",
					contentIndex: this.textIndex,
					content: block.text,
					partial: this.partial,
				});
			}
		}
	}
}
