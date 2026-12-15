import { normalizeContext, type AssistantMessage, type Model } from "@earendil-works/pi-ai";

export const model = {
	id: "test-model",
	name: "Test",
	api: "grok-build-sdk",
	provider: "grok-build",
	baseUrl: "https://cursor.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 16384,
} satisfies Model<"grok-build-sdk">;

export function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "grok-build-sdk",
		provider: "grok-build",
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

export function transcript(messages: Parameters<typeof normalizeContext>[0]["messages"]) {
	return normalizeContext({ messages });
}
