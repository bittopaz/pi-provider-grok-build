// Model of the OpenBlocks class from src/session.ts (verbatim copy in
// dep/openblocks-copy.ts).
// Contract (AGENTS.md): every message keeps at most one thinking block and one
// text block; both stay open for the message's life and grow at their own
// content index; a delta on either block appends to it; a completed thinking
// segment ends nothing.
import { OpenBlocks } from "./dep/openblocks-copy.ts";

type Delta = "a" | "b" | "";

let partial: { content: Array<{ type: string; text?: string; thinking?: string }> } = { content: [] };
// OpenBlocks pushes stream events; a no-op sink keeps them out of the state.
const stream: { push: (event: unknown) => void } = { push: () => undefined };
let blocks = new OpenBlocks(stream as never, partial as never);
let expectedText = "";
let expectedThinking = "";

export const text = (delta: Delta) => {
	if (expectedText.length >= 6) return; // bound the state space
	blocks.appendText(delta);
	expectedText += delta;
};

export const think = (delta: Delta) => {
	if (expectedThinking.length >= 6) return; // bound the state space
	blocks.appendThinking(delta);
	expectedThinking += delta;
};

export const endThink = () => {
	blocks.endThinking();
};

export const close = () => {
	blocks.close();
};

export const oneBlockEach = () =>
	partial.content.filter((block) => block.type === "text").length <= 1 &&
	partial.content.filter((block) => block.type === "thinking").length <= 1;

export const blocksHoldEverything = () => {
	const text = partial.content.find((block) => block.type === "text");
	const thinking = partial.content.find((block) => block.type === "thinking");
	const textOk = text === undefined ? expectedText === "" : text.text === expectedText;
	const thinkOk = thinking === undefined ? expectedThinking === "" : thinking.thinking === expectedThinking;
	return textOk && thinkOk;
};
