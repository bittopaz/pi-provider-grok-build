import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
	list: vi.fn(),
}));

vi.mock("@cursor/sdk", () => ({
	Agent: { create: vi.fn() },
	Cursor: { models: { list: sdk.list } },
}));

import { writeCachedGrokBuildModels } from "../src/model-cache.js";
import {
	ensureGrokBuildAutoListItem,
	FALLBACK_CURSOR_MODEL_ID,
	grokBuildModelFromListItem,
	grokBuildModelSelection,
	grokBuildModelsFromListItem,
	loadGrokBuildModels,
	rememberedGrokBuildModels,
} from "../src/models.js";

function listTokenCount(count: number): string {
	if (count >= 1_000_000) {
		const millions = count / 1_000_000;
		return millions % 1 === 0 ? `${millions}M` : `${millions.toFixed(1)}M`;
	}
	if (count >= 1_000) {
		const thousands = count / 1_000;
		return thousands % 1 === 0 ? `${thousands}K` : `${thousands.toFixed(1)}K`;
	}
	return count.toString();
}

function parameter(id: string, values: string[]) {
	return { id, values: values.map((value) => ({ value })) };
}

describe("loadGrokBuildModels", () => {
	const dirs: string[] = [];

	beforeEach(() => {
		sdk.list.mockReset();
	});

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function tempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-grok-build-models-"));
		dirs.push(dir);
		return dir;
	}

	it("maps a catalog id and display name", async () => {
		sdk.list.mockResolvedValue([
			{ id: "test-model", displayName: "Test Model", parameters: [{ id: "thinking", values: [] }] },
		]);
		const models = await loadGrokBuildModels("test-key");
		expect(models).toEqual([
			expect.objectContaining({ id: "test-model", name: "Test Model", reasoning: false }),
		]);
		expect(sdk.list).toHaveBeenCalledWith({ apiKey: "test-key" });
	});

	it("publishes thinking levels the catalog lists", async () => {
		sdk.list.mockResolvedValue([
			{
				id: "grok-4.7",
				displayName: "Grok 4.7",
				parameters: [
					{
						id: "reasoning_effort",
						values: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
					},
				],
			},
			{
				id: "deepseek-v41-flash-1017",
				displayName: "DeepSeek",
				parameters: [
					{
						id: "reasoning_effort",
						values: [{ value: "none" }, { value: "low" }, { value: "high" }, { value: "max" }],
					},
				],
			},
			{
				id: "composer-2.5",
				displayName: "Composer 2.5",
				parameters: [{ id: "fast", values: [{ value: "true" }, { value: "false" }] }],
			},
		]);
		const models = await loadGrokBuildModels("test-key");
		expect(models[0]).toMatchObject({
			id: "grok-4.7",
			reasoning: true,
			thinkingLevelMap: {
				off: null,
				minimal: null,
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
				max: null,
			},
		});
		expect(models[1]).toMatchObject({
			id: "deepseek-v41-flash-1017",
			reasoning: true,
			thinkingLevelMap: {
				off: "none",
				minimal: null,
				low: "low",
				medium: null,
				high: "high",
				xhigh: null,
				max: "max",
			},
		});
		const composer = models[2];
		if (!composer || composer.type === "image" || composer.type === "classifier") {
			throw new Error("expected a chat model");
		}
		expect(composer).toMatchObject({ id: "composer-2.5", reasoning: false });
		expect(composer.thinkingLevelMap).toBeUndefined();
	});

	it("publishes the context window, thinking flag, and image input Pi lists", async () => {
		const catalog = [
			{
				id: "composer-2.5",
				displayName: "Composer 2.5",
				parameters: [parameter("fast", ["false", "true"])],
			},
			{
				id: "deepseek-v41-flash-1017",
				displayName: "DeepSeek",
				parameters: [parameter("reasoning_effort", ["none", "low", "medium", "high", "max"])],
			},
			{ id: "default", displayName: "Auto" },
			{
				id: "glm-5.2",
				displayName: "GLM 5.2",
				parameters: [parameter("reasoning", ["high", "max"])],
			},
			{
				id: "glm-5p3",
				displayName: "GLM 5.3",
				parameters: [parameter("reasoning", ["low", "high", "max"])],
			},
			{
				id: "glm-5p3-flash",
				displayName: "GLM 5.3 Flash",
				parameters: [parameter("reasoning", ["low", "high", "max"])],
			},
			{
				id: "grok-4.5",
				displayName: "Grok 4.5",
				parameters: [parameter("effort", ["low", "medium", "high"])],
			},
			{
				id: "grok-4.6",
				displayName: "Grok 4.6",
				parameters: [parameter("effort", ["low", "medium", "high", "xhigh"])],
			},
			{
				id: "grok-4.7",
				displayName: "Grok 4.7",
				parameters: [
					parameter("context", ["256k", "500k"]),
					parameter("reasoning_effort", ["low", "medium", "high", "xhigh"]),
					parameter("fast", ["false", "true"]),
				],
			},
			{ id: "kimi-k2.7-code", displayName: "Kimi K2.7 Code" },
			{
				id: "kimi-k3",
				displayName: "Kimi K3",
				parameters: [parameter("reasoning", ["low", "high", "max"])],
			},
		];
		const expected = [
			["auto-smart-cost", "200K", "no"],
			["auto-smart-balance", "200K", "no"],
			["auto-smart-intelligence", "200K", "no"],
			["composer-2.5", "200K", "no"],
			["deepseek-v41-flash-1017", "1.0M", "yes"],
			["glm-5.2", "200K", "yes"],
			["glm-5p3", "1M", "yes"],
			["glm-5p3-flash", "1M", "yes"],
			["grok-4.5", "256K", "yes"],
			["grok-4.6", "256K", "yes"],
			["grok-4.7", "500K", "yes"],
			["kimi-k2.7-code", "262.1K", "no"],
			["kimi-k3", "1.0M", "yes"],
		] as const;
		const listed = ensureGrokBuildAutoListItem(catalog).flatMap((item) =>
			grokBuildModelsFromListItem(item),
		);
		const rows = listed.map((model) => {
			if (model.type === "image" || model.type === "classifier")
				throw new Error("expected a chat model");
			return [
				model.id,
				listTokenCount(model.contextWindow),
				model.reasoning ? "yes" : "no",
				listTokenCount(model.maxTokens),
				model.input.includes("image") ? "yes" : "no",
			];
		});
		expect(rows).toEqual(
			expected.map(([id, context, thinking]) => [id, context, thinking, "16.4K", "yes"]),
		);
		const grokItem = catalog.find((item) => item.id === "grok-4.7");
		if (!grokItem) throw new Error("missing grok-4.7");
		const grok = grokBuildModelFromListItem(grokItem);
		expect(grokBuildModelSelection(grok, "high")).toEqual({
			id: "grok-4.7",
			params: [
				{ id: "context", value: "500k" },
				{ id: "reasoning_effort", value: "high" },
				{ id: "fast", value: "false" },
			],
		});
		expect(grokBuildModelSelection(grok, undefined)).toEqual({
			id: "grok-4.7",
			params: [
				{ id: "context", value: "500k" },
				{ id: "fast", value: "false" },
			],
		});
		const composerItem = catalog.find((item) => item.id === "composer-2.5");
		if (!composerItem) throw new Error("missing composer-2.5");
		expect(grokBuildModelSelection(grokBuildModelFromListItem(composerItem), undefined)).toEqual({
			id: "composer-2.5",
			params: [{ id: "fast", value: "false" }],
		});
	});

	it("uses the fallback model when listing fails", async () => {
		sdk.list.mockRejectedValue(new Error("offline"));
		const models = await loadGrokBuildModels("test-key");
		expect(models.map((item) => item.id)).toEqual([FALLBACK_CURSOR_MODEL_ID]);
		expect(models[0]).toMatchObject({
			contextWindow: 256_000,
			input: ["text", "image"],
			reasoning: false,
		});
	});

	it("stops waiting when the list never answers and falls back to the saved catalog", async () => {
		const dir = tempDir();
		writeCachedGrokBuildModels(
			"test-key",
			[{ id: "saved-model", displayName: "Saved Model" }],
			dir,
		);
		sdk.list.mockImplementation(() => new Promise(() => undefined));
		const models = await loadGrokBuildModels("test-key", dir, { deadlineMs: 50 });
		expect(models.map((item) => item.id)).toEqual(["saved-model"]);
	});

	it("falls back to the single row when a hanging list has no saved catalog", async () => {
		sdk.list.mockImplementation(() => new Promise(() => undefined));
		const models = await loadGrokBuildModels("test-key", undefined, { deadlineMs: 50 });
		expect(models.map((item) => item.id)).toEqual([FALLBACK_CURSOR_MODEL_ID]);
	});

	it("hands the list call the refresh signal", async () => {
		sdk.list.mockResolvedValue([]);
		const controller = new AbortController();
		await loadGrokBuildModels("test-key", undefined, {
			signal: controller.signal,
			deadlineMs: 1_000,
		});
		expect(sdk.list).toHaveBeenCalledWith({ apiKey: "test-key", signal: controller.signal });
	});

	it("remembers a successful list and reuses it without network", async () => {
		const dir = tempDir();
		sdk.list.mockResolvedValue([
			{ id: "glm-5p3", displayName: "GLM 5.3" },
			{ id: "grok-4.7", displayName: "Grok 4.7" },
		]);
		const listed = await loadGrokBuildModels("test-key", dir);
		expect(listed.map((item) => item.id)).toEqual(["glm-5p3", "grok-4.7"]);
		expect(readFileSync(join(dir, "grok-build-model-list.json"), "utf8")).not.toContain("test-key");

		const remembered = rememberedGrokBuildModels("test-key", dir);
		expect(remembered.map((item) => item.id)).toEqual(["glm-5p3", "grok-4.7"]);
		expect(rememberedGrokBuildModels("other-key", dir).map((item) => item.id)).toEqual([
			FALLBACK_CURSOR_MODEL_ID,
		]);
		expect(sdk.list).toHaveBeenCalledTimes(1);
	});

	it("sends fast=false at every thinking level", () => {
		const grok = grokBuildModelFromListItem({
			id: "grok-4.7",
			displayName: "Grok 4.7",
			parameters: [
				parameter("context", ["256k", "500k"]),
				parameter("reasoning_effort", ["low", "medium", "high", "xhigh"]),
				parameter("fast", ["false", "true"]),
			],
		});
		const context = { id: "context", value: "500k" };
		const fast = { id: "fast", value: "false" };
		expect(grokBuildModelSelection(grok, "low").params).toEqual([
			context,
			{ id: "reasoning_effort", value: "low" },
			fast,
		]);
		expect(grokBuildModelSelection(grok, "medium").params).toEqual([
			context,
			{ id: "reasoning_effort", value: "medium" },
			fast,
		]);
		expect(grokBuildModelSelection(grok, "high").params).toEqual([
			context,
			{ id: "reasoning_effort", value: "high" },
			fast,
		]);
		expect(grokBuildModelSelection(grok, "xhigh").params).toEqual([
			context,
			{ id: "reasoning_effort", value: "xhigh" },
			fast,
		]);
		for (const level of ["off", "minimal", "max", undefined]) {
			expect(grokBuildModelSelection(grok, level).params).toEqual([context, fast]);
		}

		const composer = grokBuildModelFromListItem({
			id: "composer-2.5",
			displayName: "Composer 2.5",
			parameters: [parameter("fast", ["false", "true"])],
		});
		for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max", undefined]) {
			expect(grokBuildModelSelection(composer, level)).toEqual({
				id: "composer-2.5",
				params: [fast],
			});
		}
	});

	it("sends fast=false only when the catalog lists that value", () => {
		const fastOnly = grokBuildModelFromListItem({
			id: "composer-2.5",
			displayName: "Composer 2.5",
			parameters: [parameter("fast", ["true"])],
		});
		expect(grokBuildModelSelection(fastOnly, "high")).toEqual({ id: "composer-2.5" });

		const noFast = grokBuildModelFromListItem({
			id: "kimi-k3",
			displayName: "Kimi K3",
			parameters: [parameter("reasoning", ["low", "high"])],
		});
		expect(grokBuildModelSelection(noFast, "high")).toEqual({
			id: "kimi-k3",
			params: [{ id: "reasoning", value: "high" }],
		});
	});

	it("publishes the documented per-million token rates", () => {
		expect(grokBuildModelFromListItem({ id: "grok-4.6", displayName: "Grok 4.6" }).cost).toEqual({
			input: 2,
			output: 6,
			cacheRead: 0.5,
			cacheWrite: 0,
		});
		expect(grokBuildModelFromListItem({ id: "grok-4.5", displayName: "Grok 4.5" }).cost).toEqual({
			input: 2,
			output: 6,
			cacheRead: 0.5,
			cacheWrite: 0,
		});
		expect(grokBuildModelFromListItem({ id: "grok-4.7", displayName: "Grok 4.7" }).cost).toEqual({
			input: 4,
			output: 12,
			cacheRead: 1,
			cacheWrite: 0,
		});
		expect(
			grokBuildModelFromListItem({ id: "composer-2.5", displayName: "Composer 2.5" }).cost,
		).toEqual({
			input: 0.5,
			output: 2.5,
			cacheRead: 0.2,
			cacheWrite: 0,
		});
		expect(grokBuildModelFromListItem({ id: "kimi-k3", displayName: "Kimi" }).cost).toEqual({
			input: 3,
			output: 15,
			cacheRead: 0.3,
			cacheWrite: 0,
		});
		expect(
			grokBuildModelFromListItem({ id: "kimi-k2.7-code", displayName: "Kimi K2.7 Code" }).cost,
		).toEqual({
			input: 0.95,
			output: 4,
			cacheRead: 0.19,
			cacheWrite: 0,
		});
		expect(grokBuildModelFromListItem({ id: "glm-5p3", displayName: "GLM 5.3" }).cost).toEqual({
			input: 1.4,
			output: 4.4,
			cacheRead: 0.26,
			cacheWrite: 0,
		});
		expect(
			grokBuildModelFromListItem({ id: "glm-5p3-flash", displayName: "GLM 5.3 Flash" }).cost,
		).toEqual({
			input: 0.15,
			output: 0.5,
			cacheRead: 0.029,
			cacheWrite: 0,
		});
		expect(grokBuildModelFromListItem({ id: "glm-5.2", displayName: "GLM 5.2" }).cost).toEqual({
			input: 1.4,
			output: 4.4,
			cacheRead: 0.26,
			cacheWrite: 0,
		});
		expect(
			grokBuildModelFromListItem({ id: "deepseek-v41-flash-1017", displayName: "DeepSeek" }).cost,
		).toEqual({
			input: 0.3,
			output: 1.2,
			cacheRead: 0.006,
			cacheWrite: 0,
		});
		expect(
			grokBuildModelFromListItem({ id: "unknown-model", displayName: "Unknown" }).cost,
		).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		});
	});

	it("does not remember a failed list", async () => {
		const dir = tempDir();
		sdk.list.mockRejectedValue(new Error("offline"));
		await loadGrokBuildModels("test-key", dir);
		expect(rememberedGrokBuildModels("test-key", dir).map((item) => item.id)).toEqual([
			FALLBACK_CURSOR_MODEL_ID,
		]);
	});

	it("returns the cached catalog when a later list fails", async () => {
		const dir = tempDir();
		sdk.list.mockResolvedValue([
			{ id: "glm-5p3", displayName: "GLM 5.3" },
			{ id: "grok-4.7", displayName: "Grok 4.7" },
		]);
		await loadGrokBuildModels("test-key", dir);

		sdk.list.mockRejectedValue(new Error("offline"));
		const models = await loadGrokBuildModels("test-key", dir);
		expect(models.map((item) => item.id)).toEqual(["glm-5p3", "grok-4.7"]);
	});

	it("replaces the catalog's default entry with one Auto model per mode", async () => {
		sdk.list.mockResolvedValue([
			{ id: "grok-4.6", displayName: "Grok 4.6" },
			{ id: "default", displayName: "Auto" },
		]);
		const models = await loadGrokBuildModels("test-key");
		expect(models.map((model) => [model.id, model.name])).toEqual([
			["auto-smart-cost", "Auto (Cost)"],
			["auto-smart-balance", "Auto (Balance)"],
			["auto-smart-intelligence", "Auto (Intelligence)"],
			["grok-4.6", "Grok 4.6"],
		]);
	});

	it("keeps a catalog-listed auto-smart entry and restricts it to its listed modes", () => {
		const listed = {
			id: "auto-smart",
			displayName: "Auto",
			parameters: [parameter("optimize_for", ["cost", "intelligence"])],
		};
		const models = ensureGrokBuildAutoListItem([
			{ id: "default", displayName: "Auto" },
			listed,
		]).flatMap((item) => grokBuildModelsFromListItem(item));
		expect(models.map((model) => [model.id, model.name])).toEqual([
			["auto-smart-cost", "Auto (Cost)"],
			["auto-smart-intelligence", "Auto (Intelligence)"],
		]);
	});

	it("expands an auto-smart entry without optimize_for to every mode", () => {
		const models = grokBuildModelsFromListItem({ id: "auto-smart", displayName: "Auto" });
		expect(models.map((model) => model.id)).toEqual([
			"auto-smart-cost",
			"auto-smart-balance",
			"auto-smart-intelligence",
		]);
	});

	it("injects no Auto when the catalog lists neither default nor auto-smart", () => {
		const catalog = [{ id: "grok-4.6", displayName: "Grok 4.6" }];
		const items = ensureGrokBuildAutoListItem(catalog);
		expect(items).toEqual(catalog);
		expect(
			items.flatMap((item) => grokBuildModelsFromListItem(item)).map((model) => model.id),
		).toEqual(["grok-4.6"]);
	});

	it("sends optimize_for at every thinking level on every Auto model", () => {
		const models = grokBuildModelsFromListItem({
			id: "auto-smart",
			displayName: "Auto",
			parameters: [parameter("optimize_for", ["cost", "balanced", "intelligence"])],
		});
		const wireValue: Record<string, string> = {
			"auto-smart-cost": "cost",
			"auto-smart-balance": "balanced",
			"auto-smart-intelligence": "intelligence",
		};
		for (const model of models) {
			const value = wireValue[model.id];
			if (!value) throw new Error(`unexpected Auto model id ${model.id}`);
			for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max", undefined]) {
				expect(grokBuildModelSelection(model, level)).toEqual({
					id: "auto-smart",
					params: [{ id: "optimize_for", value }],
				});
			}
		}
	});

	it("maps a bare auto-smart id to the Router contract before any catalog load", () => {
		for (const [id, value] of [
			["auto-smart-cost", "cost"],
			["auto-smart-balance", "balanced"],
			["auto-smart-intelligence", "intelligence"],
		] as const) {
			for (const level of ["off", "low", "high", undefined]) {
				expect(grokBuildModelSelection({ id }, level)).toEqual({
					id: "auto-smart",
					params: [{ id: "optimize_for", value }],
				});
			}
		}
		expect(grokBuildModelSelection({ id: "auto-smart-bogus" }, undefined)).toEqual({
			id: "auto-smart-bogus",
		});
		// The SDK's wire spelling is not a Pi id.
		expect(grokBuildModelSelection({ id: "auto-smart-balanced" }, undefined)).toEqual({
			id: "auto-smart-balanced",
		});
		expect(grokBuildModelSelection({ id: "auto-smart" }, undefined)).toEqual({
			id: "auto-smart",
		});
		expect(grokBuildModelSelection({ id: "grok-4.7" }, undefined)).toEqual({ id: "grok-4.7" });
	});

	it("expands the remembered catalog's default entry", () => {
		const dir = tempDir();
		writeCachedGrokBuildModels(
			"test-key",
			[
				{ id: "default", displayName: "Auto" },
				{ id: "grok-4.7", displayName: "Grok 4.7" },
			],
			dir,
		);
		expect(rememberedGrokBuildModels("test-key", dir).map((model) => model.id)).toEqual([
			"auto-smart-cost",
			"auto-smart-balance",
			"auto-smart-intelligence",
			"grok-4.7",
		]);
	});

	it("expands the saved catalog's default entry when a later list fails", async () => {
		const dir = tempDir();
		writeCachedGrokBuildModels("test-key", [{ id: "default", displayName: "Auto" }], dir);
		sdk.list.mockRejectedValue(new Error("offline"));
		const models = await loadGrokBuildModels("test-key", dir);
		expect(models.map((model) => model.id)).toEqual([
			"auto-smart-cost",
			"auto-smart-balance",
			"auto-smart-intelligence",
		]);
	});
});
