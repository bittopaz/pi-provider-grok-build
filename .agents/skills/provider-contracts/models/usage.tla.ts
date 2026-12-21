// Model of src/usage.ts, imported directly (it has no runtime imports).
// Contract (AGENTS.md, footer-cost and verify-turn-cost skills):
// - totalTokens is the message's latest call (inputTokens + outputTokens), so
//   a turn with several calls cannot auto-compact while the latest call is
//   short of the window.
// - Cache tokens that fit inside a call's input are subtracted from input;
//   cache above the input count stays and is priced at the cache rates.
// - The catalog cost prices input, output, cache read and cache write at the
//   published rates, and total is their sum when the provider did not bill.
// - appendEarlierGrokBuildCalls moves every call but the latest onto a usage
//   entry Pi does not send as context, and none of those fields go negative.
import {
	applyCatalogCost,
	appendEarlierGrokBuildCalls,
	applyModelCalls,
	type ModelCallTokens,
} from "../../../../src/usage.ts";

type In = 0 | 5;
type Out = 0 | 2;
type Cache = 0 | 5;

// Rates from the footer-cost skill: input 3, output 15, cache read 0.3,
// cache write 3.75, per million tokens.
const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

type Usage = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

const freshUsage = (): Usage => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

let usage = freshUsage();
let calls: ModelCallTokens[] = [];
let settledThisMessage = false;
let finishedThisMessage = false;
let expInput = 0;
let expOutput = 0;
let expCacheRead = 0;
let expCacheWrite = 0;
let lastRaw: { inputTokens: number; outputTokens: number } | null = null;
let lastSplit: { input: number; output: number; cacheRead: number; cacheWrite: number } | null = null;
let beforeFinish: Usage | null = null;
let earlier: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number } | null = null;

// The model-call-completed update: modelCalls.push(update.usage).
export const modelCall = (inputTokens: In, outputTokens: Out, cacheReadTokens: Cache, cacheWriteTokens: Cache) => {
	if (settledThisMessage || calls.length >= 3) return;
	calls.push({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
};

// settleCalls at a message close: applyModelCalls then applyCatalogCost.
export const settle = () => {
	if (calls.length === 0 || settledThisMessage) return;
	applyModelCalls(usage, calls);
	applyCatalogCost(usage, { cost: RATES } as never);
	for (const call of calls) {
		const cache = call.cacheReadTokens + call.cacheWriteTokens;
		expInput += cache <= call.inputTokens ? call.inputTokens - cache : call.inputTokens;
		expOutput += call.outputTokens;
		expCacheRead += call.cacheReadTokens;
		expCacheWrite += call.cacheWriteTokens;
	}
	const last = calls[calls.length - 1]!;
	lastRaw = { inputTokens: last.inputTokens, outputTokens: last.outputTokens };
	const cache = last.cacheReadTokens + last.cacheWriteTokens;
	lastSplit = {
		input: cache <= last.inputTokens ? last.inputTokens - cache : last.inputTokens,
		output: last.outputTokens,
		cacheRead: last.cacheReadTokens,
		cacheWrite: last.cacheWriteTokens,
	};
	calls = [];
	settledThisMessage = true;
};

// Pi asks for the prompt of a finished reply: the earlier calls move off.
export const finishMessage = () => {
	if (!settledThisMessage || finishedThisMessage || !lastSplit) return;
	beforeFinish = { ...usage };
	const message = { role: "assistant", provider: "grok-build", model: "m", usage };
	appendEarlierGrokBuildCalls(message as never, (_kind: string, _provider: string, _model: string, u: Usage) => {
		earlier = { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, totalTokens: u.totalTokens };
	});
	finishedThisMessage = true;
};

// The next assistant message starts from a fresh usage object.
export const newMessage = () => {
	usage = freshUsage();
	calls = [];
	settledThisMessage = false;
	finishedThisMessage = false;
	expInput = 0;
	expOutput = 0;
	expCacheRead = 0;
	expCacheWrite = 0;
	lastRaw = null;
	lastSplit = null;
	beforeFinish = null;
	earlier = null;
};

export const fieldsMatchSplit = () => {
	if (finishedThisMessage) {
		return lastSplit !== null &&
			usage.input === lastSplit.input &&
			usage.output === lastSplit.output &&
			usage.cacheRead === lastSplit.cacheRead &&
			usage.cacheWrite === lastSplit.cacheWrite;
	}
	return usage.input === expInput &&
		usage.output === expOutput &&
		usage.cacheRead === expCacheRead &&
		usage.cacheWrite === expCacheWrite;
};

export const totalTokensIsLatestCall = () => lastRaw === null || usage.totalTokens === lastRaw.inputTokens + lastRaw.outputTokens;

// The message keeps the price of every call even after appendEarlier moves
// the earlier calls' tokens off, so the cost fields track the all-call sums.
export const costAtRates = () => {
	if (!settledThisMessage) return true;
	return (
		usage.cost.input === (RATES.input / 1_000_000) * expInput &&
		usage.cost.output === (RATES.output / 1_000_000) * expOutput &&
		usage.cost.cacheRead === (RATES.cacheRead / 1_000_000) * expCacheRead &&
		usage.cost.cacheWrite === (RATES.cacheWrite / 1_000_000) * expCacheWrite &&
		usage.cost.total === usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite
	);
};

export const earlierCallsMoveOffCleanly = () => {
	if (earlier === null || lastSplit === null || beforeFinish === null) return true;
	return (
		earlier.input === beforeFinish.input - lastSplit.input &&
		earlier.output === beforeFinish.output - lastSplit.output &&
		earlier.cacheRead === beforeFinish.cacheRead - lastSplit.cacheRead &&
		earlier.cacheWrite === beforeFinish.cacheWrite - lastSplit.cacheWrite &&
		earlier.input >= 0 &&
		earlier.output >= 0 &&
		earlier.cacheRead >= 0 &&
		earlier.cacheWrite >= 0 &&
		earlier.totalTokens === 0 &&
		usage.input === lastSplit.input &&
		usage.output === lastSplit.output &&
		usage.cacheRead === lastSplit.cacheRead &&
		usage.cacheWrite === lastSplit.cacheWrite
	);
};
