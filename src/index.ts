import type { SDKJsonValue } from "@cursor/sdk";
import { getAgentDir, type ExtensionAPI, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { normalizeCursorApiKey } from "./cursor-api-key.js";
import { fallbackCursorModel, loadCursorModels, rememberedCursorModels } from "./cursor-models.js";
import { resetCursorSession, setCursorSessionId, setCursorToolSource, streamCursor } from "./cursor-provider.js";
import { appendEarlierCursorCalls, type CursorToolSpec } from "./cursor-session.js";

function plainSchema(parameters: unknown): Record<string, SDKJsonValue> | undefined {
	try {
		const value = JSON.parse(JSON.stringify(parameters)) as unknown;
		if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, SDKJsonValue>;
	} catch {
		return undefined;
	}
	return undefined;
}

type ToolSpecInput = Pick<ToolInfo, "name" | "description"> & { parameters: unknown };

// Cursor's native tools call the file location "file_path", and models
// trained on that convention sometimes drop the parameter entirely when a
// custom tool names it "path". The reminder mentions only the correct name.
const PATH_PARAMETER_NUDGE = ' Parameter names follow this schema exactly; the file location is "path".';
const EDIT_HUNK_PATH_NOTE = " Set path on each edits item to the file that hunk changes. A hunk that omits path uses the top-level path. One call can change more than one file.";

function isJsonObject(value: SDKJsonValue | undefined): value is Record<string, SDKJsonValue> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaDeclaresPath(inputSchema: Record<string, SDKJsonValue> | undefined): boolean {
	const properties = inputSchema?.properties;
	return isJsonObject(properties) && "path" in properties;
}

// Pi's edit schema names one file for the whole call. A multi-file call then
// has nowhere to put the other paths, and Pi applies every hunk to that file.
function withEditHunkPath(schema: Record<string, SDKJsonValue>): Record<string, SDKJsonValue> {
	const properties = schema.properties;
	if (!isJsonObject(properties)) return schema;
	const edits = properties.edits;
	if (!isJsonObject(edits) || edits.type !== "array") return schema;
	const currentItems = edits.items;
	if (currentItems !== undefined && !isJsonObject(currentItems)) return schema;
	const items = currentItems ?? { type: "object", required: ["oldText", "newText"], properties: {} };
	if (items.type !== undefined && items.type !== "object") return schema;
	const itemProperties = isJsonObject(items.properties) ? items.properties : {};
	if ("path" in itemProperties) return schema;
	return {
		...schema,
		properties: {
			...properties,
			edits: {
				...edits,
				items: {
					...items,
					type: "object",
					properties: {
						...itemProperties,
						path: {
							type: "string",
							description: "File this hunk changes. When omitted, the hunk uses the top-level path.",
						},
					},
				},
			},
		},
	};
}

function advertisesEditHunkPath(schema: Record<string, SDKJsonValue> | undefined): boolean {
	if (!schema || !isJsonObject(schema.properties)) return false;
	const edits = schema.properties.edits;
	if (!isJsonObject(edits) || !isJsonObject(edits.items)) return false;
	const itemProperties = edits.items.properties;
	return isJsonObject(itemProperties) && "path" in itemProperties;
}

function editDescription(description: string): string {
	const base = description.replace("Edit a single file", "Edit one or more files");
	return `${base}${EDIT_HUNK_PATH_NOTE}${PATH_PARAMETER_NUDGE}`;
}

export function cursorToolSpecs(tools: readonly ToolSpecInput[], activeNames: readonly string[]): CursorToolSpec[] {
	const active = new Set(activeNames);
	return tools.flatMap((tool) => {
		if (!active.has(tool.name)) return [];
		const parsed = plainSchema(tool.parameters);
		const inputSchema = tool.name === "edit" && parsed ? withEditHunkPath(parsed) : parsed;
		const description = advertisesEditHunkPath(inputSchema)
			? editDescription(tool.description)
			: schemaDeclaresPath(inputSchema)
				? `${tool.description}${PATH_PARAMETER_NUDGE}`
				: tool.description;
		return [{ name: tool.name, description, ...(inputSchema ? { inputSchema } : {}) }];
	});
}

export default function (pi: ExtensionAPI) {
	setCursorToolSource(() => cursorToolSpecs(pi.getAllTools(), pi.getActiveTools()));
	pi.on("session_start", (_event, ctx) => {
		setCursorSessionId(ctx.sessionManager.getSessionId());
	});
	pi.on("session_shutdown", () => {
		void resetCursorSession();
	});
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		appendEarlierCursorCalls(event.message, (kind, provider, model, usage) => {
			pi.appendUsage({ kind, provider, model, usage });
		});
	});
	pi.registerProvider("cursor", {
		name: "Cursor",
		baseUrl: "https://cursor.com",
		api: "cursor-sdk",
		apiKey: "$CURSOR_API_KEY",
		models: [fallbackCursorModel()],
		streamSimple: streamCursor,
		async refreshModels(context) {
			context.signal.throwIfAborted();
			const credential = context.credential;
			const apiKey = credential?.type === "api_key"
				? normalizeCursorApiKey(credential.key) ?? normalizeCursorApiKey(credential.env?.CURSOR_API_KEY)
				: undefined;
			const cacheDir = getAgentDir();
			if (!context.allowNetwork) return rememberedCursorModels(apiKey, cacheDir);
			return loadCursorModels(apiKey, cacheDir);
		},
	});
}
