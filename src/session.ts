import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { grokBuildTempDir } from "./temp-paths.js";
import {
	type InteractionUpdate,
	type ModelSelection,
	type SDKCustomToolContent,
	type SDKCustomToolResult,
	type SDKJsonValue,
	type SDKUserMessage,
	type ToolCall as SDKToolCall,
} from "@cursor/sdk";
import {
	getCurrentSystemPrompt,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type JsonObject,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
} from "@earendil-works/pi-ai";
import { grokBuildModelSelection } from "./models.js";
import { logGrokBuildToolArgs } from "./tool-args-debug.js";
import { grokBuildTurnTraceEnabled, traceGrokBuildTurn } from "./turn-trace.js";
import { grokBuildToolResultText } from "./tool-result.js";
import { grokBuildIsolateHost, type GrokBuildIsolate, type GrokBuildIsolateRun, type IsolateTool } from "./isolate/index.js";
import { buildGrokBuildPrompt, grokBuildMessageMark, grokBuildPendingUserText, grokBuildPromptImages, grokBuildReplayBudgetChars, REPLAY_CHARS_PER_TOKEN } from "./prompt.js";
import { applyCatalogCost, applyModelCalls, type ModelCallTokens } from "./usage.js";

export const ABORTED = "Grok Build request was aborted.";

// Each message names the server-side fault, because pi decides whether to
// retry a failed turn by matching the error text against its retryable
// provider-error pattern (isRetryableAssistantError in @earendil-works/pi-ai),
// and a wording that matches nothing leaves the turn failed with no retry.
const NO_REPLY_REWRITE = "Grok Build server error: the model ended its turn without a reply and started rewriting it; the run was cancelled so the session can retry.";

const TOOL_STORM_REWRITE = "Grok Build server error: the model ended its turn while a tool was running and started rewriting it; the run was cancelled so the session can retry.";

const VANISHED_STEP = "Grok Build server error: the model finished a tool call Pi never received; the run was cancelled so the session can retry.";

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
	sawText: boolean;
	// Live text this sink streamed. Text flushed from held at open does not
	// count, because the thinking of a next step must not read as a rewrite.
	answerStreamed: boolean;
	// Live text streamed inside the current step. A step-started clears it.
	stepHasAnswer: boolean;
	// Grok Build declared the turn over after this sink streamed its answer.
	turnEnded: boolean;
	// Thinking that arrived after this step streamed its answer, held off the
	// message until the run shows what follows it: tool calls release it as a
	// continuation, a second text draft cuts it as a rewrite. Empty means no
	// rewrite is suspected.
	rewriteSuspect: string;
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
// without Pi and without even its started frame fails the turn at
// step-completed instead of riding the deadline. Grok Build can finish a
// step's tool calls without ever running them through this session: execute
// is never invoked, Pi never sees the calls, and the model keeps going on
// results Pi never gave it. Such a step is dead from this side, so the first
// of them fails the message with a retryable error instead of leaving the
// turn on a sink no tool call can ever close.
const startedCalls = new Map<string, { started?: SDKToolCall; completed?: SDKToolCall }>();
// Every call id this session has executed, for the life of the agent. A started id
// missing from this set never reached the executor at all.
const executedCallIds = new Set<string>();
// One delivery without a call id disables the vanished-step close for the agent:
// its tool-call-started frame and its park cannot be correlated.
let unnamedExecuteSeen = false;
let stepOpen = false;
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
const held = { text: "", thinking: [] as string[], thinkingOpen: false };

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
	rejectParks("Grok Build agent was replaced.");
	catalogDollarsEmitted = 0;
	catalogDollarsUnbilled = 0;
	grokBuildSessionId = undefined;
	await dispose();
}

type SteerPlan = { kind: "keep" } | { kind: "switch"; run: GrokBuildIsolateRun } | { kind: "followup" };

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
				extendGrokBuildTurnDeadline(grokBuildPrefillAllowanceMs(steer.length, turn.model.contextWindow));
				await resumeParked(turn);
				if (run) startDrive(run, driveToken, turn);
				return;
			}
			if (steered.kind === "switch") {
				held.text = "";
				clearHeldThinking();
				extendGrokBuildTurnDeadline(grokBuildPrefillAllowanceMs(steer.length, turn.model.contextWindow));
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
			rejectParks(signal?.aborted ? ABORTED : storming ? TOOL_STORM_REWRITE : "Grok Build tool call was abandoned.");
			await dispose();
			if (signal?.aborted) {
				await failAborted(turn);
				return;
			}
		}

		const active = live;
		const continuation = active !== undefined
			&& active.key === key
			&& active.system === system
			&& continues(turn.messages, active.seen);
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
			: buildGrokBuildPrompt(turn.messages, grokBuildReplayBudgetChars(turn.model.contextWindow, turn.model.maxTokens));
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
		const imageSource = continuation ? pending.filter((message) => message.role === "user") : turn.messages;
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
function rejectionForMissingRequired(spec: GrokBuildToolSpec, args: Record<string, SDKJsonValue>): string | undefined {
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
	const carriesFields = args !== null && typeof args === "object" && !Array.isArray(args) && Object.keys(args).length > 0;
	if (!carriesFields) {
		return `The ${spec.name} tool call arrived with no arguments. It requires ${missing.join(", ")}. Send the tool's parameters inside the arguments object of the tool call, not as fields beside the tool name.`;
	}
	return `The ${spec.name} tool call is missing required parameter${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. Call it again with every required parameter inside the arguments object.`;
}

function customTools(specs: readonly GrokBuildToolSpec[], signal: AbortSignal | undefined): Record<string, IsolateTool> {
	const tools: Record<string, IsolateTool> = {};
	for (const spec of specs) {
		tools[spec.name] = {
			description: spec.description,
			...(spec.inputSchema ? { inputSchema: spec.inputSchema } : {}),
			execute: (args, context) => {
				const namedId = context.toolCallId ? context.toolCallId : undefined;
				if (namedId) {
					// Every delivery that reaches this executor counts as executed,
					// including a rejection or a late call, so a call the SDK
					// finishes without ever invoking it stands out.
					executedCallIds.add(namedId);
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
					void traceGrokBuildTurn("execute", { name: spec.name, late: !sink || sink.closed, rejected: true });
					void logGrokBuildToolArgs({ toolCallId: rejectId, name: spec.name, raw: args, translated: {}, rejected: true });
					resolveResult({
						content: [{
							type: "text",
							text: rejectedText,
						}],
						isError: true,
					});
					// A rejection can complete the announced set, so delivery must be re-armed.
					scheduleFlush();
					return promise;
				}
				if (!sink || sink.closed) {
					void traceGrokBuildTurn("execute", { name: spec.name, late: true });
					resolveResult({
						content: [{ type: "text", text: "Grok Build tool call arrived after its step was delivered." }],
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

function combinedEditResult(ids: readonly string[], results: ReadonlyMap<string, ToolResultMessage>): SDKCustomToolResult {
	const texts: string[] = [];
	let failed = false;
	for (const id of ids) {
		const message = results.get(id);
		if (!message) continue;
		if (message.isError) failed = true;
		const text = message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
		if (text.length > 0) texts.push(text);
	}
	const body = grokBuildToolResultText(texts.join("\n"));
	if (failed) return { content: [{ type: "text", text: body.length > 0 ? body : "Tool failed." }], isError: true };
	return body;
}

function sdkResult(message: ToolResultMessage): SDKCustomToolResult {
	const blocks: SDKCustomToolContent[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text.length > 0) {
			blocks.push({ type: "text", text: grokBuildToolResultText(block.text) });
		}
		if (block.type === "image" && block.data.length > 0) {
			blocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
		}
	}
	if (message.isError) {
		return { content: blocks.length > 0 ? blocks : [{ type: "text", text: "Tool failed." }], isError: true };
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
export function grokBuildTurnDeadlineOverrideMs(env: Record<string, string | undefined> = process.env): number | undefined {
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
	finishError(current, `Grok Build turn timed out: no completion for ${Math.round(turnDeadlineBoundMs / 1000)}s. The turn was failed and the agent disposed.`);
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
	return expectedToolCount !== undefined && expectedToolCount > 0
		&& fresh.length + rejectedIds.size >= expectedToolCount;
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
function endsSentenceFinal(trimmed: string): boolean {
	let end = trimmed.length;
	while (end > 0 && SENTENCE_CLOSING_QUOTE.test(trimmed.charAt(end - 1))) end--;
	return end > 0 && SENTENCE_TERMINAL.test(trimmed.charAt(end - 1));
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

// A fragment still held when a message ends without a same-run continuation —
// a stop, an abort, an error, or a regenerated-answer cut — returns to that
// message as a closing thinking block, so it never opens a later turn.
function returnHeldThinking(current: Sink): void {
	if (held.thinking.length === 0) return;
	void traceGrokBuildTurn("tail-returned", { chars: held.thinking.join("").length });
	flushHeldThinking(current.blocks);
}

// A stalled Grok Build stream can resume with thinking after the step already
// streamed its answer, on a run that is still working toward its tool calls:
// measured stall-resumes on live runs paused 5s to 28s inside a step and then
// completed it with tool calls, and one 17s resume was cut as a rewrite, which
// ended a live turn mid-work with its preamble as the final answer. The
// suspect thinking is therefore held off the message until the run shows what
// follows it. This returns it to the message's thinking block once tools, a
// step boundary, the turn's end, or the run's finish confirm a continuation;
// a rewrite cut drops it with the sink.
function releaseRewriteSuspect(current: Sink, outcome: string): void {
	if (current.rewriteSuspect === "") return;
	const suspect = current.rewriteSuspect;
	current.rewriteSuspect = "";
	current.blocks.appendThinking(suspect);
	void traceGrokBuildTurn("rewrite-resolved", { outcome });
}

function flushParks(): void {
	const current = sink;
	if (!current || current.closed) return;
	const fresh = freshParks();
	if (fresh.length === 0) return;
	if (expectedToolCount !== undefined && expectedToolCount > 0 && fresh.length + rejectedIds.size < expectedToolCount) {
		void traceGrokBuildTurn("flush-held", { fresh: fresh.length, expected: expectedToolCount });
		return;
	}
	void traceGrokBuildTurn("flush", { fresh: fresh.length });
	releaseRewriteSuspect(current, "tools");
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
		const ids = calls.map((_, index) => index === 0 ? park.id : `${park.id}:${String(index)}`);
		if (calls.length > 1) {
			const split: SplitEdit = { park, ids, results: new Map() };
			for (const id of ids) splitEdits.set(id, split);
		}
		calls.forEach((toolArguments, index) => {
			const id = ids[index] ?? park.id;
			void logGrokBuildToolArgs({ toolCallId: id, name: park.name, raw: park.args, translated: toolArguments });
			const call: ToolCall = {
				type: "toolCall",
				id,
				name: park.name,
				arguments: toolArguments,
			};
			current.partial.content.push(call);
			const at = current.partial.content.length - 1;
			current.stream.push({ type: "toolcall_start", contentIndex: at, partial: current.partial });
			current.stream.push({ type: "toolcall_end", contentIndex: at, toolCall: call, partial: current.partial });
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
		sawText: false,
		answerStreamed: false,
		stepHasAnswer: false,
		turnEnded: false,
		rewriteSuspect: "",
	};
	sink = current;
	flushHeldThinking(current.blocks);
	if (held.text) {
		current.blocks.appendText(held.text);
		current.sawText = true;
		held.text = "";
	}
	scheduleFlush();
	return current;
}

function closeSink(current: Sink): void {
	endGrokBuildTurnDeadline();
	current.closed = true;
	if (sink === current) sink = undefined;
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
		const file = join(dir, randomUUID() + ".json");
		writeFileSync(file, scrub(JSON.stringify({
			callId: id,
			startedToolCall: payloads?.started,
			completedToolCall: payloads?.completed,
		}, null, 2)));
		return file;
	} catch {
		return "";
	}
}

function applyUpdate(update: InteractionUpdate, turn: GrokBuildTurn): void {
	void traceGrokBuildTurn(DELTA_TYPES.has(update.type) ? "delta" : "update", {
		type: update.type,
		...(update.type === "tool-requests-listed" ? { callCount: update.callCount } : {}),
		...(update.type === "tool-call-started" || update.type === "tool-call-completed" ? {
			callId: update.callId,
			tool: update.toolCall?.type ?? "",
			...(update.type === "tool-call-completed" ? { hasResult: update.toolCall?.result !== undefined } : {}),
		} : {}),
	});
	void turn.options?.onProviderStreamEvent?.(update, turn.model);
	// A full announced set still has to be delivered after the step opens.
	// Clearing its timer here and not arming it again leaves the turn on Working.
	if (update.type === "step-started") {
		// A repeated start inside one open step keeps this step's rejection credits.
		const repeatedStart = stepOpen;
		if (!stepOpen) rejectedIds.clear();
		stepOpen = true;
		const current = sink;
		if (current && !current.closed) {
			current.stepHasAnswer = false;
			// A repeated start is not a step boundary: the answer's step is
			// still live, so a suspect rewrite stays armed and the confirming
			// text still cuts.
			if (!repeatedStart) releaseRewriteSuspect(current, "step");
		}
		scheduleFlush();
		return;
	}
	if (update.type === "step-completed") {
		stepOpen = false;
		const current = sink;
		if (!current || current.closed) return;
		expectedToolCount = undefined;
		rejectedIds.clear();
		if (freshParks().length > 0) {
			flushParks();
			return;
		}
		// Grok Build sends step-completed only after the step's tool calls
		// finish, so a call whose execute is still in flight holds it back.
		// A completion alone never cuts: the server can name a call complete
		// before the executor sees it. With the sink still open and nothing
		// parked, a call the step started that never reached this executor
		// means the run finished it without Pi, and no delivery can ever
		// close the sink, so the turn would ride to its deadline.
		if (!unnamedExecuteSeen) {
			const vanished = [...startedCalls.keys()].filter((id) => !executedCallIds.has(id));
			if (vanished.length > 0) {
				const id = vanished[0] ?? "";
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
			}
		}
		return;
	}
	if (update.type === "tool-call-started") {
		if (update.callId !== undefined) {
			startedCalls.set(update.callId, { ...startedCalls.get(update.callId), started: update.toolCall });
		}
		return;
	}
	if (update.type === "tool-call-completed") {
		if (update.callId !== undefined) {
			startedCalls.set(update.callId, { ...startedCalls.get(update.callId), completed: update.toolCall });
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
		if (!sink || sink.closed) return;
		// Tools after the answer's thinking confirm the step is continuing
		// toward them, not rewriting: the held thinking is this message's.
		// A listing with no calls proves nothing either way, so it leaves the
		// suspect armed and the confirming text still cuts.
		if (update.callCount > 0) releaseRewriteSuspect(sink, "tools");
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
			if (live !== undefined) held.text += update.text;
			return;
		}
		// Text after this step's answer, with rewrite thinking already held,
		// is the second draft: cut before it concatenates onto the first. An
		// empty listing announced no tools, so it does not hold the cut back.
		if (
			current.rewriteSuspect !== ""
			&& !current.turnEnded
			&& (expectedToolCount === undefined || expectedToolCount === 0)
			&& freshParks().length === 0
		) {
			cutRegeneratedAnswer(current);
			return;
		}
		// Reachable with a suspect only when parked calls own this step.
		releaseRewriteSuspect(current, "parks");
		current.blocks.appendText(update.text);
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
			if (live !== undefined) holdThinking(update.text);
			return;
		}
		// Thinking that starts after this sink streamed an answer is a rewrite
		// only once Grok Build ended the turn: the run continuing on its own
		// after that is the storm that never ends, so the cut is immediate.
		// Inside the live step the same thinking is ambiguous. A rewrite
		// arrives as a second draft beside the first, and one provider call
		// is one Pi message, so a second draft reads as a duplicated reply.
		// But a stalled stream also resumes with thinking while the run still
		// works toward its tool calls, and cutting that ended a live turn
		// mid-work with its preamble as the final answer. The thinking is
		// therefore held off the message until the run shows what follows it:
		// tool calls release it as a continuation, a second text draft cuts
		// it as a rewrite. The rewrite is not a new step of a live turn: a
		// step that streamed a preamble and then tools is a continuation,
		// not a rewrite, and so is the thinking of a next step while the turn
		// never ended. An announced tool set or a parked call is never a
		// rewrite; the flush machinery owns that step. A turn that ended
		// with nothing streamed also cuts: Grok Build restarting on its own
		// with no reply to keep is a storm that never ends the run, so the
		// message closes and the session can retry.
		if (
			(current.turnEnded || (current.answerStreamed && current.stepHasAnswer))
			&& expectedToolCount === undefined
			&& freshParks().length === 0
		) {
			if (current.turnEnded) {
				if (current.sawText) cutRegeneratedAnswer(current);
				else failWithoutReply(current, NO_REPLY_REWRITE);
				return;
			}
			if (current.rewriteSuspect === "") void traceGrokBuildTurn("rewrite-suspect");
			current.rewriteSuspect += update.text;
			return;
		}
		if (current.rewriteSuspect !== "") {
			current.rewriteSuspect += update.text;
			return;
		}
		current.blocks.appendThinking(update.text);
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
		// The turn is over, so the held thinking is this message's; thinking
		// that follows the ended turn cuts as a rewrite.
		releaseRewriteSuspect(current, "turn-ended");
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
			const catalogOnMessage = settleCalls(current.partial.usage, usageModel);
			const billed = await (live?.agent.getUsage() ?? Promise.resolve(undefined)).catch(() => undefined);
			if (token !== driveToken || current.closed) {
				if (!current.closed) catalogDollarsEmitted -= catalogOnMessage;
				return;
			}
			const rawCents = billed?.cost?.rawCostCents;
			const zeroRaw = rawCents === 0 && rawCentsApplied === 0;
			if (billed?.cost && rawCents !== undefined && (rawCents > rawCentsApplied || zeroRaw)) {
				const deltaDollars = (rawCents - rawCentsApplied) / 100;
				rawCentsApplied = rawCents;
				const priorCatalog = catalogDollarsEmitted - catalogOnMessage + (zeroRaw ? catalogDollarsUnbilled : 0);
				current.partial.usage.cost.total = deltaDollars - priorCatalog;
				current.partial.usage.cost.totalFromProvider = true;
				catalogDollarsEmitted = 0;
				if (zeroRaw) catalogDollarsUnbilled = 0;
			}
			if (!current.sawText && result.result) {
				current.blocks.appendText(result.result);
				current.sawText = true;
			}
			returnHeldThinking(current);
			releaseRewriteSuspect(current, "finish");
			current.blocks.close();
			current.partial.stopReason = "stop";
			closeSink(current);
			void traceGrokBuildTurn("close", { reason: "stop" });
			unwatch?.();
			unwatch = undefined;
			current.stream.push({ type: "done", reason: "stop", message: current.partial });
		} catch (error) {
			if (token !== driveToken) return;
			const current = sink;
			if (current && !current.closed) finishError(current, errorText(error, turn.scrub));
			await dispose();
		}
	})();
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
	executedCallIds.clear();
	unnamedExecuteSeen = false;
	stepOpen = false;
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
	releaseRewriteSuspect(current, reason);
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

// The run is continuing on its own, rewriting after a turn end or
// finishing tool calls Pi never received. There is no reply to keep —
// streamed text is a preamble the vanished call never fulfilled — so the
// message fails and the session retries instead of waiting on a run that
// never ends.
function failWithoutReply(current: Sink, message: string): void {
	clearFlushTimer();
	settleCalls(current.partial.usage, usageModel);
	returnHeldThinking(current);
	releaseRewriteSuspect(current, "failed");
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
	if (typeof payload === "object" && payload !== null && "text" in payload && typeof payload.text === "string") {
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
		this.stream.push({ type: "text_delta", contentIndex: this.textIndex, delta, partial: this.partial });
	}

	appendThinking(delta: string): void {
		if (!delta) return;
		if (this.thinkingIndex === undefined) {
			this.partial.content.push({ type: "thinking", thinking: "" });
			this.thinkingIndex = this.partial.content.length - 1;
			this.stream.push({ type: "thinking_start", contentIndex: this.thinkingIndex, partial: this.partial });
		}
		const block = this.partial.content[this.thinkingIndex];
		if (block?.type !== "thinking") return;
		block.thinking += delta;
		this.stream.push({ type: "thinking_delta", contentIndex: this.thinkingIndex, delta, partial: this.partial });
	}

	// A completed thinking segment ends nothing: the block stays open and the
	// next thinking delta continues it at the same index.
	endThinking(): void {}

	close(): void {
		if (this.thinkingIndex !== undefined) {
			const block = this.partial.content[this.thinkingIndex];
			if (block?.type === "thinking") {
				this.stream.push({ type: "thinking_end", contentIndex: this.thinkingIndex, content: block.thinking, partial: this.partial });
			}
		}
		if (this.textIndex !== undefined) {
			const block = this.partial.content[this.textIndex];
			if (block?.type === "text") {
				this.stream.push({ type: "text_end", contentIndex: this.textIndex, content: block.text, partial: this.partial });
			}
		}
	}
}
