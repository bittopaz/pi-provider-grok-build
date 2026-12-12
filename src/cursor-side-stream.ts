import {
	type InteractionUpdate,
	type ModelSelection,
	type SDKUserMessage,
} from "@cursor/sdk";
import { cursorIsolateHost, type CursorIsolate } from "./cursor-isolate.js";
import { cursorModelSelection } from "./cursor-models.js";
import { buildCursorPrompt, cursorPromptImages, cursorReplayBudgetChars } from "./cursor-prompt.js";
import {
	ABORTED,
	applyCatalogCost,
	applyModelCalls,
	OpenBlocks,
	promptText,
	type CursorTurn,
	type ModelCallTokens,
} from "./cursor-session.js";

// A one-off stream (cursorStreamIsSide) cannot share the session's Cursor agent: it
// would dispose the warm agent, advertise the session's tools to a caller with no
// tool executor, and leave a parked tool call nothing can answer. It runs on its own
// throwaway agent with no tools, deletes its store when the call settles, and prices
// its usage onto its own result message. The session's agent, parked calls, model-call
// accumulation, and footer cost state are never touched.
export async function runCursorSideStream(turn: CursorTurn): Promise<void> {
	const signal = turn.options?.signal;
	try {
		if (signal?.aborted) {
			fail(turn, ABORTED, "aborted");
			return;
		}
		const selection = cursorModelSelection(turn.model, turn.options?.reasoning);
		const agent = await cursorIsolateHost().acquire({
			apiKey: turn.apiKey,
			model: selection,
			mcp: false,
			cwd: process.cwd(),
		});
		try {
			await driveSideStream(agent, turn, selection, signal);
		} finally {
			await agent.dispose();
		}
	} catch (error) {
		fail(turn, turn.scrub(error instanceof Error ? error.message : String(error)));
	}
}

async function driveSideStream(
	agent: CursorIsolate,
	turn: CursorTurn,
	selection: ModelSelection,
	signal: AbortSignal | undefined,
): Promise<void> {
	const prompt = buildCursorPrompt(turn.messages, cursorReplayBudgetChars(turn.model.contextWindow, turn.model.maxTokens));
	const text = promptText(await turn.options?.onPayload?.({ text: prompt }, turn.model), prompt);
	if (text.trim() === "") {
		fail(turn, "Cursor has no prompt text.");
		return;
	}
	const images = cursorPromptImages(turn.messages);
	const message: string | SDKUserMessage = images.length > 0 ? { text, images } : text;
	const calls: ModelCallTokens[] = [];
	turn.stream.push({ type: "start", partial: turn.partial });
	const blocks = new OpenBlocks(turn.stream, turn.partial);
	let sawText = false;
	const sent = await agent.send(message, {
		model: selection,
		onDelta: (update: InteractionUpdate) => {
			void turn.options?.onProviderStreamEvent?.(update, turn.model);
			if (update.type === "model-call-completed") {
				calls.push(update.usage);
				return;
			}
			if (update.type === "text-delta") {
				if (update.text) {
					blocks.appendText(update.text);
					sawText = true;
				}
				return;
			}
			if (update.type === "thinking-delta") {
				if (update.text) blocks.appendThinking(update.text);
				return;
			}
			if (update.type === "thinking-completed") blocks.endThinking();
		},
	});
	const onAbort = () => {
		void sent.cancel().catch(() => undefined);
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		if (signal?.aborted) {
			await sent.cancel().catch(() => undefined);
			finishAborted(turn, blocks);
			return;
		}
		await turn.options?.onResponse?.({ status: 200, headers: {} }, turn.model);
		const result = await sent.wait();
		if (signal?.aborted || result.status === "cancelled") {
			finishAborted(turn, blocks);
			return;
		}
		if (result.status !== "finished") {
			fail(turn, turn.scrub(result.error?.message || "Cursor run failed."));
			return;
		}
		if (!sawText && result.result) {
			blocks.appendText(result.result);
			sawText = true;
		}
		blocks.close();
		applyModelCalls(turn.partial.usage, calls);
		applyCatalogCost(turn.partial.usage, turn.model);
		turn.partial.stopReason = "stop";
		turn.stream.push({ type: "done", reason: "stop", message: turn.partial });
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

function finishAborted(turn: CursorTurn, blocks: OpenBlocks): void {
	blocks.close();
	turn.partial.stopReason = "aborted";
	turn.partial.errorMessage = ABORTED;
	turn.stream.push({ type: "error", reason: "aborted", error: turn.partial });
}

function fail(turn: CursorTurn, message: string, reason: "error" | "aborted" = "error"): void {
	turn.partial.stopReason = reason;
	turn.partial.errorMessage = message;
	turn.stream.push({ type: "error", reason, error: turn.partial });
}
