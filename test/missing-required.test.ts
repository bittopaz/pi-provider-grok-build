import { beforeEach, describe, expect, it, vi } from "vitest";
import { model, transcript } from "./stream-harness.js";

const sdk = vi.hoisted(() => ({
	create: vi.fn(),
	storeDirs: [] as string[],
}));

vi.mock("@cursor/sdk", () => ({
	Agent: { create: sdk.create },
	JsonlLocalAgentStore: class {
		rootDir: string;
		constructor(rootDir: string) {
			sdk.storeDirs.push(rootDir);
			this.rootDir = rootDir;
		}
	},
}));

import { setGrokBuildIsolateHost } from "../src/isolate/index.js";
import { createInProcessIsolateHost } from "../src/isolate/inprocess.js";
import { resetGrokBuildSession, setGrokBuildToolSource, streamGrokBuild } from "../src/provider.js";

setGrokBuildIsolateHost(createInProcessIsolateHost());

type ToolResult = { content?: { type: string; text?: string }[]; isError?: boolean };
type Exec = (
	args: Record<string, unknown>,
	context: { toolCallId?: string },
) => Promise<ToolResult>;
type SendOptions = {
	local?: { customTools?: Record<string, { execute?: Exec }> };
};

const WRITE = {
	name: "write",
	description: "Create or overwrite files",
	inputSchema: {
		type: "object",
		properties: { path: { type: "string" }, content: { type: "string" } },
		required: ["path", "content"],
	},
};

const EDIT = {
	name: "edit",
	description: "Edit files",
	inputSchema: {
		type: "object",
		properties: { path: { type: "string" }, edits: { type: "array" } },
		required: ["path", "edits"],
	},
};

function finishedAgent(send: ReturnType<typeof vi.fn>) {
	sdk.create.mockResolvedValue({
		send,
		getUsage: async () => ({
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
			},
			runs: [],
		}),
		[Symbol.asyncDispose]: async () => undefined,
	});
}

function toolCalls(message: { content: readonly { type: string }[] }) {
	return message.content.filter((block) => block.type === "toolCall");
}

describe("missing required fields after translation", () => {
	beforeEach(async () => {
		sdk.create.mockReset();
		sdk.storeDirs.length = 0;
		setGrokBuildToolSource(() => []);
		await resetGrokBuildSession();
	});

	it("answers a write that has path and no content without sending the call to Pi", async () => {
		setGrokBuildToolSource(() => [WRITE]);
		let rejected: Promise<ToolResult> | undefined;
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.write?.execute;
			if (!execute) throw new Error("expected a write custom tool");
			rejected = execute({ path: "/tmp/x" }, { toolCallId: "call-write" });
			void rejected.catch(() => undefined);
			return {
				wait: async () => ({ status: "finished" as const, result: "ok" }),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "write the file", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect({ stopReason: message.stopReason, calls: toolCalls(message) }).toEqual({
			stopReason: "stop",
			calls: [],
		});
		const result = await rejected;
		expect(result?.isError).toBe(true);
		expect(result?.content?.[0]?.text).toBe(
			"The write tool call is missing required parameter: content. Call it again with every required parameter inside the arguments object.",
		);
	});

	it("parks an edit whose hunks carry path and delivers one call per file", async () => {
		setGrokBuildToolSource(() => [EDIT]);
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.edit?.execute;
			if (!execute) throw new Error("expected an edit custom tool");
			void execute(
				{
					edits: [
						{ path: "/tmp/session.ts", oldText: "one", newText: "two" },
						{ path: "/tmp/provider.test.ts", oldText: "three", newText: "four" },
					],
				},
				{ toolCallId: "call-edit" },
			).catch(() => undefined);
			return {
				wait: async () => ({ status: "finished" as const, result: "ok" }),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "edit both files", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("toolUse");
		expect(toolCalls(message)).toEqual([
			{
				type: "toolCall",
				id: "call-edit",
				name: "edit",
				arguments: {
					path: "/tmp/session.ts",
					edits: [{ oldText: "one", newText: "two" }],
				},
			},
			{
				type: "toolCall",
				id: "call-edit:1",
				name: "edit",
				arguments: {
					path: "/tmp/provider.test.ts",
					edits: [{ oldText: "three", newText: "four" }],
				},
			},
		]);
	});

	it("keeps the empty-delivery error that tells the model where to put the parameters", async () => {
		setGrokBuildToolSource(() => [WRITE]);
		let rejected: Promise<ToolResult> | undefined;
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.write?.execute;
			if (!execute) throw new Error("expected a write custom tool");
			rejected = execute({}, { toolCallId: "call-empty" });
			return {
				wait: () =>
					rejected?.then(
						(result) => ({ status: "finished" as const, result: `saw ${JSON.stringify(result)}` }),
						() => ({ status: "cancelled" as const }),
					),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "write the file", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("stop");
		expect(toolCalls(message)).toEqual([]);
		const result = await rejected;
		expect(result?.isError).toBe(true);
		expect(result?.content?.[0]?.text).toBe(
			"The write tool call arrived with no arguments. It requires path, content. Send the tool's parameters inside the arguments object of the tool call, not as fields beside the tool name.",
		);
	});

	it("parks a partial call when the schema lists no required fields", async () => {
		setGrokBuildToolSource(() => [
			{
				name: "note",
				description: "Leave a note",
				inputSchema: {
					type: "object",
					properties: { title: { type: "string" }, body: { type: "string" } },
				},
			},
		]);
		const send = vi.fn(async (_text: string, options: SendOptions) => {
			const execute = options.local?.customTools?.note?.execute;
			if (!execute) throw new Error("expected a note custom tool");
			void execute({ title: "later" }, { toolCallId: "call-note" }).catch(() => undefined);
			return {
				wait: async () => ({ status: "finished" as const, result: "ok" }),
				cancel: async () => undefined,
			};
		});
		finishedAgent(send);

		const message = await streamGrokBuild(
			model,
			transcript([{ role: "user", content: "note it", timestamp: 1 }]),
			{ apiKey: "test-key" },
		).result();

		expect(message.stopReason).toBe("toolUse");
		expect(toolCalls(message)).toEqual([
			{
				type: "toolCall",
				id: "call-note",
				name: "note",
				arguments: { title: "later" },
			},
		]);
	});
});
