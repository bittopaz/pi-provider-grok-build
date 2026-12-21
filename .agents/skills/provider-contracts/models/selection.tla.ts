// Model of the pure catalog functions in src/models.ts (verbatim copy in
// dep/models-copy.ts; only the SDK/cache imports are stubbed out).
// Contract (AGENTS.md, Models):
// - A catalog parameter named reasoning, reasoning_effort, effort or thinking
//   publishes reasoning: true. Use the first of those ids that lists values.
// - Map off to off, then none, then false. Map a Pi thinking level onto the
//   same catalog value when that value exists; omit the parameter when the
//   selected level has no catalog value.
// - When the catalog lists fast as false, every request sends that value, at
//   every thinking level.
// - When the catalog lists a context value equal to the published window,
//   send that value.
// - An id missing from CONTEXT_WINDOWS is 128000 tokens; output is 16384.
import { grokBuildModelFromListItem, grokBuildModelSelection } from "./dep/models-copy.ts";

type Kind =
	| "grok-reasoning"
	| "grok-effort"
	| "off-none"
	| "none-false"
	| "false-only"
	| "empty-values"
	| "no-thinking"
	| "unknown-id"
	| "ctx-mismatch";
type Level = "off" | "minimal" | "low" | "high" | "max" | "bogus";

type Parameter = { id: string; values: { value: string }[] };
type Item = { id: string; displayName?: string; parameters?: Parameter[] };

let item: Item = { id: "grok-4.6", displayName: "Grok 4.6" };
let expectThinking: string | null = null;
let expectFast = false;
let expectContext: string | null = null;
let model: ReturnType<typeof grokBuildModelFromListItem> | undefined = undefined;
let selection: ReturnType<typeof grokBuildModelSelection> | undefined = undefined;
let level: Level = "off";

const param = (id: string, values: string[]) => [
	{ id, values: values.map((value) => ({ value })) },
];

export const build = (kind: Kind) => {
	expectThinking = null;
	expectFast = false;
	expectContext = null;
	switch (kind) {
		case "grok-reasoning":
			item = {
				id: "grok-4.6",
				displayName: "Grok 4.6",
				parameters: [
					...param("reasoning", ["off", "low", "high"]),
					{ id: "fast", values: [{ value: "false" }] },
					{ id: "context", values: [{ value: "256k" }] },
				],
			};
			expectThinking = "reasoning";
			expectFast = true;
			expectContext = "256k";
			break;
		case "grok-effort":
			item = {
				id: "grok-4.6",
				displayName: "Grok 4.6",
				parameters: param("effort", ["off", "low"]),
			};
			expectThinking = "effort";
			break;
		case "off-none":
			item = { id: "grok-4.6", displayName: "Grok 4.6", parameters: param("reasoning", ["off", "none", "low"]) };
			expectThinking = "reasoning";
			break;
		case "none-false":
			item = { id: "grok-4.6", displayName: "Grok 4.6", parameters: param("reasoning", ["none", "false", "low"]) };
			expectThinking = "reasoning";
			break;
		case "false-only":
			item = { id: "grok-4.6", displayName: "Grok 4.6", parameters: param("reasoning", ["false", "low"]) };
			expectThinking = "reasoning";
			break;
		case "empty-values":
			item = { id: "grok-4.6", displayName: "Grok 4.6", parameters: param("reasoning", [""]) };
			break;
		case "no-thinking":
			item = { id: "grok-4.6", displayName: "Grok 4.6", parameters: [{ id: "fast", values: [{ value: "false" }] }] };
			expectFast = true;
			break;
		case "unknown-id":
			item = { id: "mystery", displayName: "Mystery" };
			break;
		case "ctx-mismatch":
			item = { id: "grok-4.6", displayName: "Grok 4.6", parameters: [{ id: "context", values: [{ value: "300k" }] }] };
			break;
	}
	model = grokBuildModelFromListItem(item);
	selection = undefined;
};

export const select = (lvl: Level) => {
	if (model === undefined) return;
	level = lvl;
	selection = grokBuildModelSelection(model, level);
};

export const reasoningContract = () => model === undefined || model.reasoning === (expectThinking !== null);

export const offMappingContract = () => {
	if (model === undefined || expectThinking === null) return true;
	const parameter = item.parameters?.find((candidate) => candidate.id === expectThinking);
	if (!parameter) return false;
	const values = new Set(parameter.values.map((entry) => entry.value).filter((value) => value.length > 0));
	const expectedOff = values.has("off") ? "off" : values.has("none") ? "none" : values.has("false") ? "false" : null;
	const map = model.thinkingLevelMap as Record<string, string | null> | undefined;
	return map !== undefined && map.off === expectedOff;
};

const normalizedLevel = () =>
	["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level) ? level : "off";

export const selectionContract = () => {
	if (model === undefined || selection === undefined) return true;
	if (selection.id !== model.id) return false;
	const params = (selection.params ?? []) as { id: string; value: string }[];
	const ids = params.map((param) => param.id);
	if (new Set(ids).size !== ids.length) return false;
	const map = model.thinkingLevelMap as Record<string, string | null> | undefined;
	const expectedValue = map === undefined ? undefined : map[normalizedLevel()];
	const thinkingParam = expectThinking === null ? undefined : params.find((param) => param.id === expectThinking);
	if (typeof expectedValue === "string") {
		if (thinkingParam === undefined || thinkingParam.value !== expectedValue) return false;
	} else if (thinkingParam !== undefined) {
		return false;
	}
	// The fast parameter is identified by its id, not by its value: the
	// thinking level off can itself map to the catalog value "false".
	const fastParam = params.find((param) => param.id === "fast");
	if (expectFast) {
		if (fastParam === undefined || fastParam.value !== "false") return false;
	} else if (fastParam !== undefined) {
		return false;
	}
	if (expectContext !== null) {
		const context = params.find((param) => param.id === "context");
		if (context === undefined || context.value !== expectContext) return false;
	} else if (params.some((param) => param.id === "context")) {
		return false;
	}
	return true;
};

export const windowAndCostContract = () => {
	if (model === undefined) return true;
	if (item.id === "grok-4.6") {
		return model.contextWindow === 256_000 && model.maxTokens === 16_384
			&& model.cost.input === 2 && model.cost.output === 6 && model.cost.cacheRead === 0.5
			&& JSON.stringify(model.input) === JSON.stringify(["text", "image"]);
	}
	if (item.id === "mystery") {
		return model.contextWindow === 128_000 && model.maxTokens === 16_384
			&& model.cost.input === 0 && model.cost.output === 0 && model.cost.cacheRead === 0;
	}
	return true;
};
