// Model of src/prompt.ts (verbatim copy in dep/prompt-copy.ts; only the
// pi-ai system-prompt source is stubbed, because pi-ai calls the host's
// performance timer).
// Contract (AGENTS.md, Session): when the first-send transcript is longer
// than the context window minus the output reserve, drop the oldest turns
// until it fits, and keep the latest user text. The replay budget is
// (contextWindow - maxTokens) * REPLAY_CHARS_PER_TOKEN, or the whole window
// when the reserve is not smaller.
import { buildGrokBuildPrompt, grokBuildReplayBudgetChars } from "./dep/prompt-copy.ts";

type UserText = "u1" | "u22";
type AssistantText = "a1" | "a22";
type Budget = 8 | 12 | 20 | 1000;

type Block = { role: "user" | "assistant" | "tool"; text: string };

let messages: unknown[] = [];
let blocks: Block[] = [];
let budget = 1000;
let lastUserText: string | null = null;
let seq = 0;

const label = (role: Block["role"]) =>
	role === "user" ? "User" : role === "assistant" ? "Assistant" : "Tool result (t)";

const guard = () => blocks.length < 4; // bound the state space

export const addUser = (text: UserText) => {
	if (!guard()) return;
	seq += 1;
	const content = `${text}#${seq}`;
	messages.push({ role: "user", content });
	blocks.push({ role: "user", text: `${label("user")}\n${content}` });
	lastUserText = content;
};

export const addAssistant = (text: AssistantText) => {
	if (!guard()) return;
	seq += 1;
	const content = `${text}#${seq}`;
	messages.push({ role: "assistant", content: [{ type: "text", text: content }] });
	blocks.push({ role: "assistant", text: `${label("assistant")}\n${content}` });
};

export const addTool = () => {
	if (!guard()) return;
	seq += 1;
	const content = `t1#${seq}`;
	messages.push({
		role: "toolResult",
		toolCallId: `c${seq}`,
		toolName: "t",
		isError: false,
		content: [{ type: "text", text: content }],
	});
	blocks.push({ role: "tool", text: `${label("tool")}\n${content}` });
};

export const build = (b: Budget) => {
	budget = b;
};

// The invariants recompute the prompt from the current messages and budget,
// so they never read a stale build.
const currentPrompt = () => buildGrokBuildPrompt(messages as never, budget);

// lastUserBlock: the last user block, or the last block when there is none.
const requiredAt = () => blocks.reduce((acc, block, index) => (block.role === "user" ? index : acc), blocks.length - 1);

// The exact length of joinReplay("", blocks.slice(requiredAt)).
const fallbackLen = () => {
	const tail = blocks.slice(requiredAt());
	let length = 0;
	for (const block of tail) {
		if (length > 0) length += 2;
		length += block.text.length;
	}
	return length;
};

export const keepsLatestUserText = () => lastUserText === null || currentPrompt().includes(lastUserText);

export const fitsUnlessTheTailCannot = () =>
	blocks.length === 0 || currentPrompt().length <= budget || fallbackLen() > budget;

export const fullReplayWhenItFits = () => {
	if (blocks.length === 0) return true;
	let full = "Pi system prompt".length;
	for (const block of blocks) full += 2 + block.text.length;
	if (full <= budget) return currentPrompt().length === full;
	return true;
};

export const budgetFormula = () =>
	grokBuildReplayBudgetChars(0, 5) === Number.POSITIVE_INFINITY
	&& grokBuildReplayBudgetChars(10, 5) === 10
	&& grokBuildReplayBudgetChars(5, 5) === 10
	&& grokBuildReplayBudgetChars(3, 5) === 6;
