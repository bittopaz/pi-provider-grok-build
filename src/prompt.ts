import type {
	AssistantMessage,
	ImageContent,
	Message,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";

function joinText(parts: readonly string[]): string {
	return parts.filter((text) => text.length > 0).join("\n");
}

function userOrResultBlock(block: TextContent | ImageContent): string {
	switch (block.type) {
		case "text":
			return block.text;
		case "image":
			return "";
		default: {
			const unreachable: never = block;
			return unreachable;
		}
	}
}

function assistantBlock(block: TextContent | ThinkingContent | ToolCall): string {
	switch (block.type) {
		case "text":
			return block.text;
		case "thinking":
			return "";
		case "toolCall":
			return `The ${block.name} tool already ran with ${JSON.stringify(block.arguments)}.`;
		default: {
			const unreachable: never = block;
			return unreachable;
		}
	}
}

function messageText(message: UserMessage | AssistantMessage | ToolResultMessage): string {
	if (message.role === "toolResult") {
		const body = joinText(message.content.map((block) => userOrResultBlock(block)));
		return message.isError ? `Error: ${body}` : body;
	}
	if (message.role === "user") {
		if (typeof message.content === "string") return message.content;
		return joinText(message.content.map((block) => userOrResultBlock(block)));
	}
	return joinText(message.content.map((block) => assistantBlock(block)));
}

function roleLabel(message: UserMessage | AssistantMessage | ToolResultMessage): string {
	if (message.role === "user") return "User";
	if (message.role === "assistant") return "Assistant";
	return `Tool result (${message.toolName})`;
}

export function grokBuildPromptImages(
	messages: readonly Message[],
): { data: string; mimeType: string }[] {
	const images: { data: string; mimeType: string }[] = [];
	for (const message of messages) {
		if (message.role !== "user" && message.role !== "toolResult") continue;
		if (typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type !== "image") continue;
			if (block.data.length === 0 || block.mimeType.length === 0) continue;
			images.push({ data: block.data, mimeType: block.mimeType });
		}
	}
	return images;
}

export function grokBuildMessageMark(message: Message): string {
	if (message.role === "system") return `system\n${getCurrentSystemPrompt([message])}`;
	if (message.role === "toolResult") {
		return `tool\n${message.toolCallId}\n${message.isError ? "error" : "ok"}\n${messageText(message)}`;
	}
	return `${message.role}\n${messageText(message)}`;
}

export function grokBuildPendingUserText(messages: readonly Message[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		const text = messageText(message).trim();
		if (text) parts.push(text);
	}
	return parts.join("\n\n");
}

export const REPLAY_CHARS_PER_TOKEN = 2;

export function grokBuildReplayBudgetChars(contextWindow: number, maxOutputTokens: number): number {
	if (contextWindow <= 0) return Number.POSITIVE_INFINITY;
	const inputTokens =
		contextWindow > maxOutputTokens ? contextWindow - maxOutputTokens : contextWindow;
	return inputTokens * REPLAY_CHARS_PER_TOKEN;
}

type ReplayBlock = {
	role: "user" | "assistant" | "tool";
	text: string;
};

function replayRole(
	message: UserMessage | AssistantMessage | ToolResultMessage,
): ReplayBlock["role"] {
	switch (message.role) {
		case "user":
			return "user";
		case "assistant":
			return "assistant";
		case "toolResult":
			return "tool";
		default: {
			const unreachable: never = message;
			return unreachable;
		}
	}
}

function replayBlocks(messages: readonly Message[]): { system: string; blocks: ReplayBlock[] } {
	const system = getCurrentSystemPrompt(messages).trim();
	const blocks: ReplayBlock[] = [];
	for (const message of messages) {
		if (message.role === "system") continue;
		const text = messageText(message).trim();
		if (!text) continue;
		blocks.push({ role: replayRole(message), text: `${roleLabel(message)}\n${text}` });
	}
	return { system, blocks };
}

function joinReplay(system: string, blocks: readonly ReplayBlock[]): string {
	const parts: string[] = [];
	if (system.length > 0) parts.push(system);
	for (const block of blocks) parts.push(block.text);
	return parts.join("\n\n");
}

function lastUserBlock(blocks: readonly ReplayBlock[]): number {
	for (let index = blocks.length - 1; index >= 0; index -= 1) {
		const block = blocks[index];
		if (block?.role === "user") return index;
	}
	return blocks.length - 1;
}

function replayLength(system: string, blocks: readonly ReplayBlock[], start: number): number {
	let length = system.length;
	for (let index = start; index < blocks.length; index += 1) {
		const block = blocks[index];
		if (!block) continue;
		if (length > 0) length += 2;
		length += block.text.length;
	}
	return length;
}

function fitReplay(system: string, blocks: readonly ReplayBlock[], maxChars: number): string {
	if (blocks.length === 0) return system;
	const requiredAt = lastUserBlock(blocks);
	let start = 0;
	while (start < requiredAt && replayLength(system, blocks, start) > maxChars) start += 1;
	if (replayLength(system, blocks, start) <= maxChars)
		return joinReplay(system, blocks.slice(start));
	return joinReplay("", blocks.slice(requiredAt));
}

export function buildGrokBuildPrompt(messages: readonly Message[], maxChars?: number): string {
	const { system, blocks } = replayBlocks(messages);
	const full = joinReplay(system, blocks);
	if (maxChars === undefined || !Number.isFinite(maxChars) || full.length <= maxChars) return full;
	return fitReplay(system, blocks, maxChars);
}
