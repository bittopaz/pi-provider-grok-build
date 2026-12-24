import { type Api, type AssistantMessage, type Model, type Usage } from "@earendil-works/pi-ai";

export type ModelCallTokens = {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens?: number;
};

type CallSplit = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning?: number;
};

// The message keeps every call until the session asks for the prompt Pi checks.
const latestCallSplit = new WeakMap<Usage, CallSplit>();

export function applyCatalogCost(usage: Usage, model: Model<Api>): void {
	const rates = model.cost;
	usage.cost.input = (rates.input / 1_000_000) * usage.input;
	usage.cost.output = (rates.output / 1_000_000) * usage.output;
	usage.cost.cacheRead = (rates.cacheRead / 1_000_000) * usage.cacheRead;
	usage.cost.cacheWrite = (rates.cacheWrite / 1_000_000) * usage.cacheWrite;
	if (usage.cost.totalFromProvider) return;
	usage.cost.total =
		usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}

export function applyModelCalls(usage: Usage, calls: readonly ModelCallTokens[]): void {
	const last = calls.at(-1);
	if (!last) return;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let reasoning = 0;
	let sawReasoning = false;
	for (const call of calls) {
		const split = splitModelCall(call);
		input += split.input;
		output += split.output;
		cacheRead += split.cacheRead;
		cacheWrite += split.cacheWrite;
		if (split.reasoning !== undefined) {
			sawReasoning = true;
			reasoning += split.reasoning;
		}
	}
	usage.input = input;
	usage.output = output;
	usage.cacheRead = cacheRead;
	usage.cacheWrite = cacheWrite;
	// Pi sums these fields across assistant messages for the footer.
	// Context percentage reads totalTokens, so it stays this message's latest call.
	usage.totalTokens = last.inputTokens + last.outputTokens;
	if (sawReasoning) usage.reasoning = reasoning;
	latestCallSplit.set(usage, splitModelCall(last));
}

// Pi treats input + cacheRead on a finished reply as one prompt. Leaving the
// turn's sum there compacts a reply whose latest call still fits. The dollar
// total stays on this message. Earlier calls move to a usage entry Pi does
// not send as context, so the footer still counts them.
export function appendEarlierGrokBuildCalls(
	message: AssistantMessage,
	appendUsage: (kind: string, provider: string, model: string, usage: Usage) => void,
): void {
	const latest = latestCallSplit.get(message.usage);
	if (!latest) return;
	latestCallSplit.delete(message.usage);
	const usage = message.usage;
	const earlier: Usage = {
		input: usage.input - latest.input,
		output: usage.output - latest.output,
		cacheRead: usage.cacheRead - latest.cacheRead,
		cacheWrite: usage.cacheWrite - latest.cacheWrite,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	usage.input = latest.input;
	usage.output = latest.output;
	usage.cacheRead = latest.cacheRead;
	usage.cacheWrite = latest.cacheWrite;
	if (
		earlier.input === 0 &&
		earlier.output === 0 &&
		earlier.cacheRead === 0 &&
		earlier.cacheWrite === 0
	)
		return;
	appendUsage("grok-build-calls", message.provider, message.model, earlier);
}

function splitModelCall(call: ModelCallTokens): CallSplit {
	const cache = call.cacheReadTokens + call.cacheWriteTokens;
	const cacheFits = cache <= call.inputTokens;
	return {
		input: cacheFits ? call.inputTokens - cache : call.inputTokens,
		output: call.outputTokens,
		cacheRead: call.cacheReadTokens,
		cacheWrite: call.cacheWriteTokens,
		...(call.reasoningTokens !== undefined ? { reasoning: call.reasoningTokens } : {}),
	};
}
