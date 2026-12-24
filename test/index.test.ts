import { describe, expect, it } from "vitest";
import { grokBuildToolSpecs } from "../src/index.js";

const objectSchema = { type: "object", properties: { prompt: { type: "string" } } };

describe("grokBuildToolSpecs", () => {
	it("forwards every active tool, including extension tools outside the former allowlist", () => {
		const specs = grokBuildToolSpecs(
			[
				{ name: "read", description: "Read file contents", parameters: objectSchema },
				{ name: "agent", description: "Launch a subagent", parameters: objectSchema },
				{ name: "lsp_definition", description: "Resolve a symbol", parameters: objectSchema },
			],
			["read", "agent", "lsp_definition"],
		);
		expect(specs.map((spec) => spec.name)).toEqual(["read", "agent", "lsp_definition"]);
		expect(specs[1]?.inputSchema).toEqual(objectSchema);
	});

	it("drops tools that are not active", () => {
		const specs = grokBuildToolSpecs(
			[
				{ name: "read", description: "Read file contents", parameters: objectSchema },
				{ name: "agent", description: "Launch a subagent", parameters: objectSchema },
			],
			["read"],
		);
		expect(specs.map((spec) => spec.name)).toEqual(["read"]);
	});

	it("omits the input schema when the parameters do not round-trip to a plain object", () => {
		const specs = grokBuildToolSpecs(
			[{ name: "noop", description: "No parameters", parameters: () => true }],
			["noop"],
		);
		expect(specs).toEqual([{ name: "noop", description: "No parameters" }]);
	});

	it("appends the path reminder when the schema declares a path property", () => {
		const pathSchema = { type: "object", properties: { path: { type: "string" } } };
		const specs = grokBuildToolSpecs(
			[{ name: "read", description: "Read files", parameters: pathSchema }],
			["read"],
		);
		expect(specs[0]?.description).toBe(
			'Read files Parameter names follow this schema exactly; the file location is "path".',
		);
	});

	it("gives each edit hunk a path so one call can name more than one file", () => {
		const editSchema = {
			type: "object",
			required: ["path", "edits"],
			properties: {
				path: { type: "string", description: "Path to the file to edit (relative or absolute)" },
				edits: {
					type: "array",
					items: {
						type: "object",
						required: ["oldText", "newText"],
						properties: {
							oldText: { type: "string" },
							newText: { type: "string" },
						},
					},
				},
			},
		};
		const specs = grokBuildToolSpecs(
			[
				{
					name: "edit",
					description:
						"Edit a single file using exact text replacement. Every edits[].oldText must match.",
					parameters: editSchema,
				},
			],
			["edit"],
		);
		expect(specs[0]?.description).toBe(
			'Edit one or more files using exact text replacement. Every edits[].oldText must match. Set path on each edits item to the file that hunk changes. A hunk that omits path uses the top-level path. One call can change more than one file. Parameter names follow this schema exactly; the file location is "path".',
		);
		expect(specs[0]?.inputSchema).toEqual({
			...editSchema,
			properties: {
				...editSchema.properties,
				edits: {
					...editSchema.properties.edits,
					items: {
						...editSchema.properties.edits.items,
						properties: {
							oldText: { type: "string" },
							newText: { type: "string" },
							path: {
								type: "string",
								description:
									"File this hunk changes. When omitted, the hunk uses the top-level path.",
							},
						},
					},
				},
			},
		});
	});

	it("leaves the description unchanged without a path property or without a schema", () => {
		const specs = grokBuildToolSpecs(
			[
				{ name: "read", description: "Read files", parameters: objectSchema },
				{ name: "noop", description: "No parameters", parameters: () => true },
			],
			["read", "noop"],
		);
		expect(specs[0]?.description).toBe("Read files");
		expect(specs[1]?.description).toBe("No parameters");
	});
});
