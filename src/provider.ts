import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { resolveGrokBuildApiKey } from "./api-key.js";
import { scrubGrokBuildText } from "./output.js";
import {
	grokBuildStreamIsSide,
	resetGrokBuildSession,
	runGrokBuildTurn,
	setGrokBuildSessionId,
	setGrokBuildToolSource,
	setGrokBuildUsageRecorder,
} from "./session.js";
import { runGrokBuildSideStream } from "./side-stream.js";

const MISSING_KEY = "Grok Build needs an API key from GROK_BUILD_API_KEY or /login.";

export {
	resetGrokBuildSession,
	setGrokBuildSessionId,
	setGrokBuildToolSource,
	setGrokBuildUsageRecorder,
};

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function emptyMessage(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

export { scrubGrokBuildText };

export function streamGrokBuild(
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const partial = emptyMessage(model);
	const apiKey = resolveGrokBuildApiKey(options?.apiKey);
	if (!apiKey) {
		partial.stopReason = "error";
		partial.errorMessage = MISSING_KEY;
		stream.push({ type: "error", reason: "error", error: partial });
		return stream;
	}
	const turn = {
		stream,
		partial,
		model,
		messages: context.messages,
		options,
		apiKey,
		scrub: (text: string) => scrubGrokBuildText(text, apiKey),
	};
	if (grokBuildStreamIsSide(options)) {
		void runGrokBuildSideStream(turn).catch((error) => {
			if (partial.stopReason !== "stop" && partial.stopReason !== "pending") return;
			partial.stopReason = "error";
			partial.errorMessage = scrubGrokBuildText(
				error instanceof Error ? error.message : String(error),
				apiKey,
			);
			stream.push({ type: "error", reason: "error", error: partial });
		});
		return stream;
	}
	void runGrokBuildTurn(turn).catch((error) => {
		if (partial.stopReason !== "stop" && partial.stopReason !== "pending") return;
		partial.stopReason = "error";
		partial.errorMessage = scrubGrokBuildText(
			error instanceof Error ? error.message : String(error),
			apiKey,
		);
		stream.push({ type: "error", reason: "error", error: partial });
	});
	return stream;
}
