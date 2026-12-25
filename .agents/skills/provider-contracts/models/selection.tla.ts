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
// - Auto: a catalog with a default or auto-smart entry offers one model per
//   optimize_for mode (cost, balanced, intelligence), restricted to the values
//   a listed auto-smart entry carries; the default entry is dropped; a catalog
//   with neither offers no Auto model; and every Auto model selection sends
//   exactly {id auto-smart, params [{id optimize_for, value mode}]} at every
//   thinking level. The Pi model id spells the product label
//   (auto-smart-balance); the wire value keeps the SDK's (balanced). Each
//   Auto model publishes the routing pool's 200000-token floor. A bare
//   auto-smart-<mode> model id maps to the same Router contract.
import {
	ensureGrokBuildAutoListItem,
	grokBuildModelFromListItem,
	grokBuildModelSelection,
	grokBuildModelsFromListItem,
} from "./dep/models-copy.ts";

type Kind =
	| "grok-reasoning"
	| "grok-effort"
	| "off-none"
	| "none-false"
	| "false-only"
	| "empty-values"
	| "no-thinking"
	| "unknown-id"
	| "ctx-mismatch"
	| "auto-smart"
	| "auto-restricted"
	| "default-entry";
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
let catalog: Item[] | undefined = undefined;
let expanded: ReturnType<typeof grokBuildModelsFromListItem> = [];
let expectAutoValues: string[] | null = null;
let autoModel: ReturnType<typeof grokBuildModelFromListItem> | undefined = undefined;
let autoSelection: ReturnType<typeof grokBuildModelSelection> | undefined = undefined;
let bareAutoMode: string | undefined = undefined;
let bareAutoSelection: ReturnType<typeof grokBuildModelSelection> | undefined = undefined;

const param = (id: string, values: string[]) => [
	{ id, values: values.map((value) => ({ value })) },
];

export const build = (kind: Kind) => {
	expectThinking = null;
	expectFast = false;
	expectContext = null;
	catalog = undefined;
	expectAutoValues = null;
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
		case "auto-smart":
			item = {
				id: "auto-smart",
				displayName: "Auto",
				parameters: param("optimize_for", ["cost", "balanced", "intelligence"]),
			};
			catalog = [item];
			expectAutoValues = ["cost", "balanced", "intelligence"];
			break;
		case "auto-restricted":
			item = {
				id: "auto-smart",
				displayName: "Auto",
				parameters: param("optimize_for", ["cost"]),
			};
			catalog = [item, { id: "grok-4.6", displayName: "Grok 4.6" }];
			expectAutoValues = ["cost"];
			break;
		case "default-entry":
			item = { id: "default", displayName: "Auto" };
			catalog = [item, { id: "grok-4.6", displayName: "Grok 4.6" }];
			expectAutoValues = ["cost", "balanced", "intelligence"];
			break;
	}
	if (catalog === undefined) catalog = [item];
	model = grokBuildModelFromListItem(item);
	selection = undefined;
	autoModel = undefined;
	autoSelection = undefined;
	bareAutoMode = undefined;
	bareAutoSelection = undefined;
	expanded = ensureGrokBuildAutoListItem(catalog).flatMap((entry) =>
		grokBuildModelsFromListItem(entry),
	);
};

export const select = (lvl: Level) => {
	if (model === undefined) return;
	level = lvl;
	selection = grokBuildModelSelection(model, level);
};

const autoModelsOf = () =>
	expanded.filter(
		(entry) => entry?.samplingParams?.grokBuildAutoSmartSelectionId === "auto-smart",
	);

// Picks any one Auto model (index rotates over the expanded list) and selects
// it at any level. It must not touch `level`: selectionContract pairs the
// level with the selection that `select` built from it.
export const selectAuto = (lvl: Level, index: number) => {
	const autos = autoModelsOf();
	if (autos.length === 0) {
		autoModel = undefined;
		autoSelection = undefined;
		return;
	}
	const pick = ((index % autos.length) + autos.length) % autos.length;
	autoModel = autos[pick];
	autoSelection = grokBuildModelSelection(autoModel, lvl);
};

// A bare auto-smart-<id> pin (Pi's custom-model form before any catalog
// load) must map to the Router contract on its own, with no samplingParams.
// The id spells the product label; the wire value keeps the SDK's.
export const selectBareAuto = (lvl: Level, index: number) => {
	const modes = [
		{ id: "cost", value: "cost" },
		{ id: "balance", value: "balanced" },
		{ id: "intelligence", value: "intelligence" },
	];
	const pick = modes[((index % 3) + 3) % 3];
	bareAutoMode = pick.value;
	bareAutoSelection = grokBuildModelSelection({ id: `auto-smart-${pick.id}` }, lvl);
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

// The default entry never survives as a model, the Auto models are exactly
// the expected modes with their labels, every other catalog entry survives,
// and a catalog without Auto yields no Auto model.
export const autoExpansionContract = () => {
	if (expanded === undefined || catalog === undefined) return true;
	const ids = expanded.map((entry) => entry.id);
	if (ids.includes("default")) return false;
	const autos = autoModelsOf();
	const autoIds = autos.map((entry) => entry.id);
	if (expectAutoValues === null) return autoIds.length === 0;
	const keepIds = catalog
		.map((entry) => entry.id)
		.filter((id) => id !== "default" && id !== "auto-smart");
	const nonAutoIds = ids.filter((id) => !autoIds.includes(id));
	if (JSON.stringify(nonAutoIds) !== JSON.stringify(keepIds)) return false;
	const labels: Record<string, string> = {
		cost: "Cost",
		balanced: "Balance",
		intelligence: "Intelligence",
	};
	const idSuffixes: Record<string, string> = {
		cost: "cost",
		balanced: "balance",
		intelligence: "intelligence",
	};
	const expectedIds = expectAutoValues.map((value) => "auto-smart-" + idSuffixes[value]);
	const expectedNames = expectAutoValues.map((value) => "Auto (" + labels[value] + ")");
	if (JSON.stringify(autoIds) !== JSON.stringify(expectedIds)) return false;
	if (JSON.stringify(autos.map((entry) => entry.name)) !== JSON.stringify(expectedNames))
		return false;
	for (const entry of autos) {
		if (entry.contextWindow !== 200_000) return false;
	}
	return true;
};

// Every Auto model selection sends exactly the Router contract's shape, at
// every thinking level: id auto-smart with one optimize_for param whose value
// is the model's own mode.
export const autoSelectionContract = () => {
	if (autoSelection === undefined || autoModel === undefined) return true;
	const params = (autoSelection.params ?? []) as { id: string; value: string }[];
	return (
		autoSelection.id === "auto-smart" &&
		params.length === 1 &&
		params[0].id === "optimize_for" &&
		params[0].value === autoModel.samplingParams.grokBuildOptimizeForValue
	);
};

export const bareAutoSelectionContract = () => {
	if (bareAutoSelection === undefined || bareAutoMode === undefined) return true;
	const params = (bareAutoSelection.params ?? []) as { id: string; value: string }[];
	return (
		bareAutoSelection.id === "auto-smart" &&
		params.length === 1 &&
		params[0].id === "optimize_for" &&
		params[0].value === bareAutoMode
	);
};
