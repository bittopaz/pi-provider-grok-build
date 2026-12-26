import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import grokBuildExtension from "../src/index.js";
import { createChildIsolateHost, type IsolateLaunch } from "../src/isolate/child-host.js";
import { setGrokBuildIsolateHost } from "../src/isolate/index.js";
import { resetGrokBuildSession } from "../src/provider.js";

/**
 * End-to-end tree navigation through a real AgentSession.
 *
 * The session runs the grok-build provider with the fixture isolate host, so
 * the "Grok Build agent" is a child process that logs every prompt it
 * receives (test/isolate-fixtures/child.mjs, modes `tree` and `tree-park`).
 * The logged sends are exactly what the live agent was given, and the spawn
 * log says when a fresh agent was created, so these tests prove one fact:
 * after any /tree branch switch or rewind, what the Grok Build agent holds is
 * exactly pi's new root-to-leaf path, never the abandoned branch.
 */

const fixturePath = fileURLToPath(new URL("./isolate-fixtures/child.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const fast: IsolateLaunch["limits"] = {
	pingMs: 40,
	pongDeadlineMs: 60,
	confirmDeadlineMs: 30,
	bootMs: 4_000,
	gracefulMs: 80,
};

const grokModel: Model<"grok-build-sdk"> = {
	id: "grok-4.6",
	name: "Grok 4.6",
	api: "grok-build-sdk",
	provider: "grok-build",
	baseUrl: "https://cursor.com",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 16_384,
};

// The branch summary user message pi builds for the provider. Kept as a
// literal because pi-coding-agent does not re-export the constant.
const BRANCH_SUMMARY_MARKER = "The following is a summary of a branch";

type TreeLogLine = {
	pid: number;
	frame: string;
	send?: number;
	text?: string;
	callId?: string;
	error?: string | null;
};

type EchoGate = {
	promise: Promise<void>;
	resolve: () => void;
};

function deferred(): EchoGate {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

function echoTool(gate: EchoGate): ToolDefinition {
	return {
		name: "echo",
		label: "Echo",
		description: "Echo tool driven by the tree e2e fixture",
		parameters: {
			type: "object",
			properties: { text: { type: "string" } },
			required: ["text"],
		},
		// Signals the test that the parked call reached pi, then holds the
		// tool open until the turn is aborted, so the park stays dangling.
		execute: async (_toolCallId, _params, signal) => {
			gate.resolve();
			await new Promise<void>((settle) => {
				if (signal?.aborted) {
					settle();
					return;
				}
				const cap = setTimeout(settle, 10_000);
				signal?.addEventListener(
					"abort",
					() => {
						clearTimeout(cap);
						settle();
					},
					{ once: true },
				);
			});
			throw new Error("echo aborted");
		},
	};
}

function rewriteAnswerExtension(rewrite: { from: string; to: string }) {
	return (pi: ExtensionAPI) => {
		// Commits a context edit through the turn_end boundary, the way an
		// extension rewrite of the agent's own answer does.
		pi.on("turn_end", (event) => {
			if (event.message.role !== "assistant") return undefined;
			if (textOfContent(event.message.content) !== rewrite.from) return undefined;
			return {
				entries: [
					{
						type: "context_edit",
						targetId: event.messageEntryId,
						replacement: {
							content: [{ type: "text", text: rewrite.to }],
						},
					},
				],
			};
		});
	};
}

type TreeSession = {
	session: AgentSession;
	spawnLog: string;
	sendLog: string;
};

const sessions: AgentSession[] = [];
const tempDirs: string[] = [];

async function createTreeSession(options: {
	fixtureMode: "tree" | "tree-park";
	echoGate?: EchoGate;
	rewriteAnswer?: { from: string; to: string };
}): Promise<TreeSession> {
	const evidenceRoot = process.env.PI_GROK_BUILD_TREE_EVIDENCE_DIR;
	const testName = expect.getState().currentTestName ?? `session-${sessions.length + 1}`;
	const slug = testName.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "");
	const dir = evidenceRoot
		? join(evidenceRoot, slug)
		: mkdtempSync(join(tmpdir(), "grok-tree-e2e-"));
	if (!evidenceRoot) tempDirs.push(dir);
	// A rerun into the same evidence root starts each scenario fresh, so
	// logs from an earlier run never pad the counts this run asserts on.
	if (evidenceRoot) rmSync(dir, { recursive: true, force: true });
	mkdirSync(join(dir, "agent"), { recursive: true });

	process.env.GROK_BUILD_API_KEY = "test-key";
	process.env.PI_GROK_BUILD_ISOLATE_FIXTURE = options.fixtureMode;
	process.env.PI_GROK_BUILD_ISOLATE_SPAWN_LOG = join(dir, "spawns.log");
	process.env.PI_GROK_BUILD_TREE_SEND_LOG = join(dir, "sends.jsonl");
	setGrokBuildIsolateHost(createChildIsolateHost({ scriptPath: fixturePath, limits: fast }));

	const settings = SettingsManager.inMemory({ cacheWarming: "off" });
	const resourceLoader = new DefaultResourceLoader({
		cwd: repoRoot,
		agentDir: join(dir, "agent"),
		settingsManager: settings,
		extensionFactories: [
			grokBuildExtension,
			...(options.rewriteAnswer ? [rewriteAnswerExtension(options.rewriteAnswer)] : []),
		],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
	});
	const { session } = await createAgentSession({
		cwd: repoRoot,
		resourceLoader,
		modelRuntime,
		settingsManager: settings,
		model: grokModel,
		sessionManager: SessionManager.inMemory(),
		noTools: "builtin",
		customTools: options.echoGate ? [echoTool(options.echoGate)] : [],
	});
	sessions.push(session);
	return { session, spawnLog: join(dir, "spawns.log"), sendLog: join(dir, "sends.jsonl") };
}

function readLogLines(path: string): TreeLogLine[] {
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => line.trim().length > 0)
			.map((line) => JSON.parse(line) as TreeLogLine);
	} catch {
		return [];
	}
}

function readSpawnPids(path: string): number[] {
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => line.trim().length > 0)
			.map(Number);
	} catch {
		return [];
	}
}

// The fixture child logs some frames (a tool-result answered at cancel time,
// a dispose) shortly after the session reports idle, so a proof reads them
// through a bounded wait rather than an instant file read.
async function waitForLogLine(
	path: string,
	predicate: (line: TreeLogLine) => boolean,
	timeoutMs = 5_000,
): Promise<TreeLogLine> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const found = readLogLines(path).find(predicate);
		if (found) return found;
		if (Date.now() > deadline) throw new Error("timed out waiting for a fixture log line");
		await new Promise((settle) => setTimeout(settle, 25));
	}
}

function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) =>
			block && typeof block === "object" && "text" in block && typeof block.text === "string"
				? block.text
				: "",
		)
		.join("");
}

function messageEntries(session: AgentSession): Array<{ id: string; role: string; text: string }> {
	return session.sessionManager.getEntries().flatMap((entry) => {
		if (entry.type !== "message") return [];
		const message = entry.message;
		if (!("content" in message)) return [];
		return [{ id: entry.id, role: message.role, text: textOfContent(message.content) }];
	});
}

function entryIdFor(session: AgentSession, role: "user" | "assistant", text: string): string {
	const found = messageEntries(session).find((entry) => entry.role === role && entry.text === text);
	if (!found) throw new Error(`no ${role} entry with text ${JSON.stringify(text)}`);
	return found.id;
}

function branchSummaries(session: AgentSession): string[] {
	return session.sessionManager.getEntries().flatMap((entry) => {
		if (entry.type !== "branch_summary") return [];
		return [entry.summary];
	});
}

function lastAssistant(session: AgentSession): { stopReason?: string; errorMessage?: string } {
	const found = [...session.messages].reverse().find((message) => message.role === "assistant");
	if (found?.role !== "assistant") return {};
	return { stopReason: found.stopReason, errorMessage: found.errorMessage };
}

afterEach(async () => {
	for (const session of sessions) await session.dispose();
	sessions.length = 0;
	await resetGrokBuildSession();
	setGrokBuildIsolateHost(undefined);
	delete process.env.GROK_BUILD_API_KEY;
	delete process.env.PI_GROK_BUILD_ISOLATE_FIXTURE;
	delete process.env.PI_GROK_BUILD_ISOLATE_SPAWN_LOG;
	delete process.env.PI_GROK_BUILD_TREE_SEND_LOG;
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	tempDirs.length = 0;
});

describe("tree navigation e2e through the grok-build provider", () => {
	it("continues an unbranched session on the same agent", async () => {
		const { session, spawnLog, sendLog } = await createTreeSession({ fixtureMode: "tree" });
		await session.prompt("alpha-question");
		await session.prompt("beta-question");

		expect(readSpawnPids(spawnLog)).toHaveLength(1);
		const sends = readLogLines(sendLog).filter((line) => line.frame === "send");
		expect(sends).toHaveLength(2);
		expect(sends[0]?.text).toContain("alpha-question");
		// A continuation sends only the new user text: the agent already
		// holds the earlier path and its own answers.
		expect(sends[1]?.text).toBe("beta-question");
	}, 60_000);

	it("replays only the new path on a fresh agent after forking at an earlier assistant", async () => {
		const { session, spawnLog, sendLog } = await createTreeSession({ fixtureMode: "tree" });
		await session.prompt("alpha-question");
		await session.prompt("beta-question");

		const a1Id = entryIdFor(session, "assistant", "tree-ans-1");
		const nav = await session.navigateTree(a1Id, { summarize: true });
		expect(nav.cancelled).toBe(false);

		// The summary came through the provider's side stream: the throwaway
		// fixture agent answered with its first canned reply, wrapped in pi's
		// branch summary header.
		const summaries = branchSummaries(session);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toContain("tree-ans-1");

		await session.prompt("gamma-question");

		// Live agent, summary side agent, fresh live agent.
		expect(readSpawnPids(spawnLog)).toHaveLength(3);
		const sends = readLogLines(sendLog).filter((line) => line.frame === "send");
		const livePid = sends[0]?.pid;
		const gamma = sends.find((line) => line.text?.includes("gamma-question"));
		if (!gamma?.text || livePid === undefined) throw new Error("missing gamma send");
		expect(gamma.pid).not.toBe(livePid);
		expect(gamma.text).toContain("alpha-question");
		expect(gamma.text).toContain("tree-ans-1");
		expect(gamma.text).toContain(BRANCH_SUMMARY_MARKER);
		expect(gamma.text).toContain("gamma-question");
		expect(gamma.text).not.toContain("beta-question");
		expect(gamma.text).not.toContain("tree-ans-2");

		// The summarizer ran on its own agent and did see the abandoned
		// branch: that text must appear only there, never in a live replay.
		const summarySend = sends.find((line) => line.pid !== livePid && line.pid !== gamma.pid);
		expect(summarySend?.text).toContain("beta-question");
		expect(summarySend?.text).toContain("tree-ans-2");
	}, 60_000);

	it("drops the abandoned turn and answer when forking at the last user message with a summary", async () => {
		const { session, spawnLog, sendLog } = await createTreeSession({ fixtureMode: "tree" });
		await session.prompt("alpha-question");
		await session.prompt("beta-question");

		const u2Id = entryIdFor(session, "user", "beta-question");
		const nav = await session.navigateTree(u2Id, { summarize: true });
		expect(nav.cancelled).toBe(false);
		expect(nav.editorText).toBe("beta-question");

		await session.prompt("gamma-question");

		// The fork replaces the abandoned exchange, so the provider must not
		// continue the old agent: a fresh agent replays the new path.
		expect(readSpawnPids(spawnLog)).toHaveLength(3);
		const sends = readLogLines(sendLog).filter((line) => line.frame === "send");
		const livePid = sends[0]?.pid;
		const gamma = sends.find((line) => line.text?.includes("gamma-question"));
		if (!gamma?.text || livePid === undefined) throw new Error("missing gamma send");
		expect(gamma.pid).not.toBe(livePid);
		expect(gamma.text).toContain("alpha-question");
		expect(gamma.text).toContain("tree-ans-1");
		expect(gamma.text).toContain(BRANCH_SUMMARY_MARKER);
		expect(gamma.text).toContain("gamma-question");
		expect(gamma.text).not.toContain("beta-question");
		expect(gamma.text).not.toContain("tree-ans-2");
	}, 60_000);

	it("replays the new path on a fresh agent after a rewind without a summary", async () => {
		const { session, spawnLog, sendLog } = await createTreeSession({ fixtureMode: "tree" });
		await session.prompt("alpha-question");
		await session.prompt("beta-question");

		const u2Id = entryIdFor(session, "user", "beta-question");
		const nav = await session.navigateTree(u2Id, { summarize: false });
		expect(nav.editorText).toBe("beta-question");

		await session.prompt("beta-retyped");

		// No summary side agent this time: one live agent plus one fresh.
		expect(readSpawnPids(spawnLog)).toHaveLength(2);
		const sends = readLogLines(sendLog).filter((line) => line.frame === "send");
		const livePid = sends[0]?.pid;
		const retyped = sends.find((line) => line.text?.includes("beta-retyped"));
		if (!retyped?.text || livePid === undefined) throw new Error("missing retyped send");
		expect(retyped.pid).not.toBe(livePid);
		expect(retyped.text).toContain("alpha-question");
		expect(retyped.text).toContain("tree-ans-1");
		expect(retyped.text).toContain("beta-retyped");
		expect(retyped.text).not.toContain("beta-question");
		expect(retyped.text).not.toContain("tree-ans-2");
	}, 60_000);

	it("replays the active path on a fresh agent when a rewind is resent verbatim", async () => {
		const { session, spawnLog, sendLog } = await createTreeSession({ fixtureMode: "tree" });
		await session.prompt("alpha-question");
		await session.prompt("beta-question");

		const u2Id = entryIdFor(session, "user", "beta-question");
		await session.navigateTree(u2Id, { summarize: false });
		// The resent text matches the abandoned user message, but the live
		// agent still holds tree-ans-2, which is no longer on pi's path. The
		// provider replays the active path on a fresh agent.
		await session.prompt("beta-question");

		expect(lastAssistant(session).stopReason).not.toBe("error");
		expect(readSpawnPids(spawnLog)).toHaveLength(2);
		const sends = readLogLines(sendLog).filter((line) => line.frame === "send");
		const livePid = sends[0]?.pid;
		const resent = sends.find(
			(line) => line.pid !== livePid && line.text?.includes("beta-question"),
		);
		if (!resent?.text || livePid === undefined || resent.pid === undefined)
			throw new Error("missing resent send");
		expect(resent.pid).not.toBe(livePid);
		expect(resent.text).toContain("alpha-question");
		expect(resent.text).toContain("tree-ans-1");
		expect(resent.text).toContain("beta-question");
		expect(resent.text).not.toContain("tree-ans-2");

		// Read the path before gamma. The fresh agent's next answer is also
		// named tree-ans-2, so a later check could not tell the abandoned
		// answer from the new one.
		const pathAnswers = session.messages
			.filter((message) => message.role === "assistant")
			.map((message) => textOfContent(message.content));
		expect(pathAnswers).not.toContain("tree-ans-2");
		const rawAnswers = messageEntries(session)
			.filter((entry) => entry.role === "assistant")
			.map((entry) => entry.text);
		expect(rawAnswers).toContain("tree-ans-2");

		await session.prompt("gamma-question");
		expect(readSpawnPids(spawnLog)).toHaveLength(2);
		const sendsAfter = readLogLines(sendLog).filter((line) => line.frame === "send");
		const gamma = sendsAfter.find((line) => line.text?.includes("gamma-question"));
		expect(gamma?.pid).toBe(resent.pid);
		expect(gamma?.text).toBe("gamma-question");
	}, 60_000);

	it("abandons a parked tool call and replays only the new path when a branch replaces a tool run", async () => {
		const gate = deferred();
		const { session, spawnLog, sendLog } = await createTreeSession({
			fixtureMode: "tree-park",
			echoGate: gate,
		});
		await session.prompt("alpha-question");
		const run = session.prompt("delta-run-tool");
		// The fixture parked its echo call and pi started executing the
		// tool. Abort before the result exists. The isolate host answers the
		// child's pending tool promise as aborted, while the provider's park
		// stays dangling: pi's tool result landed on the branch being left.
		await gate.promise;
		await session.abort();
		await run.catch(() => undefined);
		const toolResult = await waitForLogLine(sendLog, (line) => line.frame === "tool-result");
		expect(toolResult.error).toContain("aborted");

		const a1Id = entryIdFor(session, "assistant", "tree-ans-1");
		await session.navigateTree(a1Id, { summarize: false });
		await session.prompt("epsilon-after-abort");

		// The parked call was abandoned, the old agent disposed, and a fresh
		// agent replayed exactly the new path.
		expect(readSpawnPids(spawnLog)).toHaveLength(2);
		const lines = readLogLines(sendLog);
		const sends = lines.filter((line) => line.frame === "send");
		const livePid = sends[0]?.pid;
		const epsilon = sends.find((line) => line.text?.includes("epsilon-after-abort"));
		if (!epsilon?.text || livePid === undefined) throw new Error("missing epsilon send");
		expect(epsilon.pid).not.toBe(livePid);
		expect(epsilon.text).toContain("alpha-question");
		expect(epsilon.text).toContain("tree-ans-1");
		expect(epsilon.text).toContain("epsilon-after-abort");
		expect(epsilon.text).not.toContain("delta-run-tool");
		await waitForLogLine(sendLog, (line) => line.pid === livePid && line.frame === "dispose");
	}, 60_000);

	it("replays the rewritten answer on a fresh agent when a context edit changes it", async () => {
		const { session, spawnLog, sendLog } = await createTreeSession({
			fixtureMode: "tree",
			rewriteAnswer: { from: "tree-ans-2", to: "EDITED-ANSWER" },
		});
		await session.prompt("alpha-question");
		await session.prompt("beta-question");
		// The turn_end boundary draft rewrote the agent's own last answer in
		// pi's context, the way an extension rewrite does. The agent still
		// holds tree-ans-2, so the next prompt replays the rewritten path.
		await session.prompt("gamma-question");

		expect(readSpawnPids(spawnLog)).toHaveLength(2);
		const sends = readLogLines(sendLog).filter((line) => line.frame === "send");
		const livePid = sends[0]?.pid;
		const gamma = sends.find((line) => line.text?.includes("gamma-question"));
		if (!gamma?.text || livePid === undefined) throw new Error("missing gamma send");
		expect(gamma.pid).not.toBe(livePid);
		expect(gamma.text).toContain("EDITED-ANSWER");
		expect(gamma.text).toContain("gamma-question");
		expect(gamma.text).not.toBe("gamma-question");

		const projected = session.messages
			.filter((message) => message.role === "assistant")
			.map((message) => textOfContent(message.content));
		expect(projected).toContain("EDITED-ANSWER");
		expect(projected).not.toContain("tree-ans-2");
		const raw = messageEntries(session)
			.filter((entry) => entry.role === "assistant")
			.map((entry) => entry.text);
		expect(raw).toContain("tree-ans-2");
	}, 60_000);
});
