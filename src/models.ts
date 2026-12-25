import {
	Cursor,
	type ModelListItem,
	type ModelParameterDefinition,
	type ModelSelection,
} from "@cursor/sdk";
import type { ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { readCachedGrokBuildModels, writeCachedGrokBuildModels } from "./model-cache.js";

export const FALLBACK_CURSOR_MODEL_ID = "grok-4.6";

const THINKING_PARAMETER_IDS = ["reasoning", "reasoning_effort", "effort", "thinking"] as const;
const THINKING_PARAMETER_KEY = "grokBuildThinkingParameter";
const CONTEXT_PARAMETER_KEY = "grokBuildContextParameter";
const CONTEXT_VALUE_KEY = "grokBuildContextValue";
const FAST_PARAMETER_KEY = "grokBuildFastParameter";
// The Router contract for Auto: model id auto-smart with an optimize_for
// parameter (cost, balanced, intelligence). The catalog lists Auto as id
// default with no parameters, so the provider synthesizes the auto-smart
// entry and offers each mode as its own Pi model.
const AUTO_SMART_CURSOR_MODEL_ID = "auto-smart";
const OPTIMIZE_FOR_PARAMETER_ID = "optimize_for";
const AUTO_SMART_SELECTION_ID_KEY = "grokBuildAutoSmartSelectionId";
const OPTIMIZE_FOR_VALUE_KEY = "grokBuildOptimizeForValue";
// The Pi model id spells the product label (balance); the wire value keeps
// the SDK's spelling (balanced).
const AUTO_MODES: readonly { id: string; value: string; label: string }[] = [
	{ id: "cost", value: "cost", label: "Cost" },
	{ id: "balance", value: "balanced", label: "Balance" },
	{ id: "intelligence", value: "intelligence", label: "Intelligence" },
];
// The routing pool's floor: the smallest context window a route can have,
// which the classic Auto entry also published.
const AUTO_CONTEXT_WINDOW = 200_000;
const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

const FALLBACK_CONTEXT_WINDOW = 128_000;
const FALLBACK_MAX_TOKENS = 16_384;
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// Dollars per million tokens. https://cursor.com/docs/models-and-pricing (2026-11-28).
// A dash in the cache-write column is 0. Requests send fast=false, so the
// fast price rows stay unused. grok-4.7 is the 500k row because that is the
// context value this provider sends. Third-party models use their API list
// price, which Grok Build bills from prepaid credit.
const CATALOG_COST: Readonly<Record<string, typeof ZERO_COST>> = {
	"composer-2.5": { input: 0.5, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
	"deepseek-v41-flash-1017": { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
	"glm-5.2": { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	"glm-5p3": { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	"glm-5p3-flash": { input: 0.15, output: 0.5, cacheRead: 0.029, cacheWrite: 0 },
	"grok-4.5": { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
	"grok-4.6": { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
	"grok-4.7": { input: 4, output: 12, cacheRead: 1, cacheWrite: 0 },
	"kimi-k2.7-code": { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 },
	"kimi-k3": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
};

const CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
	"auto-smart-balance": AUTO_CONTEXT_WINDOW,
	"auto-smart-cost": AUTO_CONTEXT_WINDOW,
	"auto-smart-intelligence": AUTO_CONTEXT_WINDOW,
	"composer-2.5": 200_000,
	"deepseek-v41-flash-1017": 1_048_576,
	"glm-5.2": 200_000,
	"glm-5p3": 1_000_000,
	"glm-5p3-flash": 1_000_000,
	"grok-4.5": 256_000,
	"grok-4.6": 256_000,
	"grok-4.7": 500_000,
	"kimi-k2.7-code": 262_144,
	"kimi-k3": 1_048_576,
};

type GrokBuildCatalogModel = {
	id: string;
	name: string;
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	samplingParams?: Record<string, unknown>;
	input: ["text", "image"];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
};

function catalogModel(id: string, name: string): GrokBuildCatalogModel {
	return {
		id,
		name,
		reasoning: false,
		input: ["text", "image"],
		cost: { ...(CATALOG_COST[id] ?? ZERO_COST) },
		contextWindow: CONTEXT_WINDOWS[id] ?? FALLBACK_CONTEXT_WINDOW,
		maxTokens: FALLBACK_MAX_TOKENS,
	};
}

export function fallbackGrokBuildModel(): ProviderModelConfig {
	return catalogModel(FALLBACK_CURSOR_MODEL_ID, "Grok 4.6");
}

function isPiThinkingLevel(value: string): value is PiThinkingLevel {
	return (PI_THINKING_LEVELS as readonly string[]).includes(value);
}

function parameterValues(parameter: ModelParameterDefinition): Set<string> {
	const values = new Set<string>();
	for (const entry of parameter.values) {
		if (entry.value.length > 0) values.add(entry.value);
	}
	return values;
}

function contextTokens(value: string): number | undefined {
	const match = /^(\d+)(k|m)$/i.exec(value.trim());
	if (!match) return undefined;
	const amount = Number(match[1]);
	return amount > 0 ? amount * (match[2].toLowerCase() === "m" ? 1_000_000 : 1_000) : undefined;
}

function contextParameter(
	item: ModelListItem,
	contextWindow: number,
): { id: string; value: string } | undefined {
	const parameter = item.parameters?.find((candidate) => candidate.id === "context");
	if (!parameter) return undefined;
	for (const entry of parameter.values) {
		if (contextTokens(entry.value) === contextWindow)
			return { id: parameter.id, value: entry.value };
	}
	return undefined;
}

function fastParameterId(item: ModelListItem): string | undefined {
	const parameter = item.parameters?.find((candidate) => candidate.id === "fast");
	if (!parameter || !parameterValues(parameter).has("false")) return undefined;
	return parameter.id;
}

function thinkingParameter(item: ModelListItem): { id: string; values: Set<string> } | undefined {
	for (const id of THINKING_PARAMETER_IDS) {
		const parameter = item.parameters?.find((candidate) => candidate.id === id);
		if (!parameter) continue;
		const values = parameterValues(parameter);
		if (values.size > 0) return { id, values };
	}
	return undefined;
}

function thinkingLevelMap(values: Set<string>): ThinkingLevelMap | undefined {
	const off = values.has("off")
		? "off"
		: values.has("none")
			? "none"
			: values.has("false")
				? "false"
				: null;
	const map: ThinkingLevelMap = {
		off,
		minimal: values.has("minimal") ? "minimal" : null,
		low: values.has("low") ? "low" : null,
		medium: values.has("medium") ? "medium" : null,
		high: values.has("high") ? "high" : null,
		xhigh: values.has("xhigh") ? "xhigh" : null,
		max: values.has("max") ? "max" : null,
	};
	return Object.values(map).some((value) => typeof value === "string") ? map : undefined;
}

export function grokBuildModelFromListItem(item: ModelListItem): ProviderModelConfig {
	const base = catalogModel(item.id, item.displayName || item.id);
	const samplingParams: Record<string, unknown> = {};
	const context = contextParameter(item, base.contextWindow);
	if (context) {
		samplingParams[CONTEXT_PARAMETER_KEY] = context.id;
		samplingParams[CONTEXT_VALUE_KEY] = context.value;
	}
	const fastId = fastParameterId(item);
	if (fastId) samplingParams[FAST_PARAMETER_KEY] = fastId;
	const parameter = thinkingParameter(item);
	const map = parameter ? thinkingLevelMap(parameter.values) : undefined;
	if (parameter && map) {
		samplingParams[THINKING_PARAMETER_KEY] = parameter.id;
		return {
			...base,
			reasoning: true,
			thinkingLevelMap: map,
			samplingParams,
		};
	}
	if (Object.keys(samplingParams).length === 0) return base;
	return { ...base, samplingParams };
}

export function ensureGrokBuildAutoListItem(items: ModelListItem[]): ModelListItem[] {
	const hasAuto = items.some(
		(item) => item.id === "default" || item.id === AUTO_SMART_CURSOR_MODEL_ID,
	);
	if (!hasAuto) return items;
	const rest = items.filter((item) => item.id !== "default");
	if (rest.some((item) => item.id === AUTO_SMART_CURSOR_MODEL_ID)) return rest;
	const entry: ModelListItem = {
		id: AUTO_SMART_CURSOR_MODEL_ID,
		displayName: "Auto",
		parameters: [
			{
				id: OPTIMIZE_FOR_PARAMETER_ID,
				values: AUTO_MODES.map((mode) => ({ value: mode.value })),
			},
		],
	};
	return [entry, ...rest];
}

export function grokBuildModelsFromListItem(item: ModelListItem): ProviderModelConfig[] {
	if (item.id !== AUTO_SMART_CURSOR_MODEL_ID) return [grokBuildModelFromListItem(item)];
	const parameter = item.parameters?.find(
		(candidate) => candidate.id === OPTIMIZE_FOR_PARAMETER_ID,
	);
	const listed = parameter ? parameterValues(parameter) : new Set<string>();
	const modes = AUTO_MODES.filter((mode) => listed.has(mode.value));
	const effective = modes.length > 0 ? modes : AUTO_MODES;
	return effective.map((mode) => ({
		...catalogModel(`${AUTO_SMART_CURSOR_MODEL_ID}-${mode.id}`, `Auto (${mode.label})`),
		samplingParams: {
			[AUTO_SMART_SELECTION_ID_KEY]: AUTO_SMART_CURSOR_MODEL_ID,
			[OPTIMIZE_FOR_VALUE_KEY]: mode.value,
		},
	}));
}

// Pi resolves a pinned grok-build/auto-smart-<mode> to a bare custom model
// before the first catalog load, with no samplingParams, so the id itself
// must carry the mode.
function autoModeFromModelId(id: string): string | undefined {
	if (!id.startsWith(`${AUTO_SMART_CURSOR_MODEL_ID}-`)) return undefined;
	const suffix = id.slice(AUTO_SMART_CURSOR_MODEL_ID.length + 1);
	return AUTO_MODES.find((mode) => mode.id === suffix)?.value;
}

export function grokBuildModelSelection(
	model: {
		id: string;
		thinkingLevelMap?: ThinkingLevelMap;
		samplingParams?: Record<string, unknown>;
	},
	reasoning: string | undefined,
): ModelSelection {
	// The Router contract always carries optimize_for, at every thinking
	// level, so an Auto model ignores the reasoning argument entirely.
	const autoId = model.samplingParams?.[AUTO_SMART_SELECTION_ID_KEY];
	const autoValue = model.samplingParams?.[OPTIMIZE_FOR_VALUE_KEY];
	if (
		typeof autoId === "string" &&
		autoId.length > 0 &&
		typeof autoValue === "string" &&
		autoValue.length > 0
	) {
		return { id: autoId, params: [{ id: OPTIMIZE_FOR_PARAMETER_ID, value: autoValue }] };
	}
	const bareMode = autoModeFromModelId(model.id);
	if (bareMode !== undefined) {
		return {
			id: AUTO_SMART_CURSOR_MODEL_ID,
			params: [{ id: OPTIMIZE_FOR_PARAMETER_ID, value: bareMode }],
		};
	}
	const params: { id: string; value: string }[] = [];
	const contextId = model.samplingParams?.[CONTEXT_PARAMETER_KEY];
	const contextValue = model.samplingParams?.[CONTEXT_VALUE_KEY];
	if (
		typeof contextId === "string" &&
		contextId.length > 0 &&
		typeof contextValue === "string" &&
		contextValue.length > 0
	) {
		params.push({ id: contextId, value: contextValue });
	}
	const parameterId = model.samplingParams?.[THINKING_PARAMETER_KEY];
	const level: PiThinkingLevel =
		reasoning !== undefined && isPiThinkingLevel(reasoning) ? reasoning : "off";
	const value = model.thinkingLevelMap?.[level];
	if (typeof parameterId === "string" && parameterId.length > 0 && typeof value === "string") {
		params.push({ id: parameterId, value });
	}
	const fastId = model.samplingParams?.[FAST_PARAMETER_KEY];
	if (typeof fastId === "string" && fastId.length > 0) {
		params.push({ id: fastId, value: "false" });
	}
	if (params.length === 0) return { id: model.id };
	return { id: model.id, params };
}

export function rememberedGrokBuildModels(
	apiKey: string | undefined,
	cacheDir: string,
): ProviderModelConfig[] {
	if (!apiKey) return [fallbackGrokBuildModel()];
	const cached = readCachedGrokBuildModels(apiKey, cacheDir);
	if (!cached) return [fallbackGrokBuildModel()];
	return ensureGrokBuildAutoListItem(cached).flatMap((item) => grokBuildModelsFromListItem(item));
}

// The SDK's own create-time catalog ceiling is ten seconds; this matches it.
export const GROK_BUILD_MODEL_LIST_DEADLINE_MS = 10_000;

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
	// A settle that arrives after the deadline lost the race must not read as
	// an unhandled rejection later in the process.
	promise.catch(() => undefined);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`Model list did not answer within ${ms}ms.`)),
			ms,
		);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

export async function loadGrokBuildModels(
	apiKey: string | undefined,
	rememberTo?: string,
	options?: { signal?: AbortSignal; deadlineMs?: number },
): Promise<ProviderModelConfig[]> {
	if (!apiKey) return [fallbackGrokBuildModel()];
	try {
		const models = await withDeadline(
			Cursor.models.list({
				apiKey,
				...(options?.signal !== undefined ? { signal: options.signal } : {}),
			}),
			options?.deadlineMs ?? GROK_BUILD_MODEL_LIST_DEADLINE_MS,
		);
		if (models.length === 0) return [fallbackGrokBuildModel()];
		// The cache keeps the raw list; the Auto expansion runs on every read.
		if (rememberTo) writeCachedGrokBuildModels(apiKey, models, rememberTo);
		return ensureGrokBuildAutoListItem(models).flatMap((item) => grokBuildModelsFromListItem(item));
	} catch {
		if (rememberTo) {
			const cached = readCachedGrokBuildModels(apiKey, rememberTo);
			if (cached)
				return ensureGrokBuildAutoListItem(cached).flatMap((item) =>
					grokBuildModelsFromListItem(item),
				);
		}
		return [fallbackGrokBuildModel()];
	}
}
