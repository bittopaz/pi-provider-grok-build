import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Agent,
	emptyFs,
	JsonlLocalAgentStore,
	type AgentUsage,
	type Run,
	type SDKAgent,
} from "@cursor/sdk";
import { withMutedSdkOutput } from "../output.js";
import { GROK_BUILD_TEMP_PREFIX } from "../temp-paths.js";
import {
	IsolateUnavailableError,
	type GrokBuildIsolate,
	type GrokBuildIsolateHost,
	type GrokBuildIsolateRun,
	type IsolateEvent,
	type SteerOutcome,
} from "./index.js";

export function createInProcessIsolateHost(): GrokBuildIsolateHost {
	return {
		acquire: async (init) => {
			const storeDir = await mkdtemp(join(tmpdir(), GROK_BUILD_TEMP_PREFIX));
			try {
				const agent = await withMutedSdkOutput(() => Agent.create({
					apiKey: init.apiKey,
					model: init.model,
					tools: init.mcp ? ["mcp"] : [],
					local: {
						cwd: init.cwd,
						fs: emptyFs(),
						store: new JsonlLocalAgentStore(storeDir),
						settingSources: [],
					},
				}));
				return wrapAgent(agent, storeDir);
			} catch (error) {
				await rm(storeDir, { recursive: true, force: true }).catch(() => undefined);
				throw error;
			}
		},
	};
}

function wrapAgent(agent: SDKAgent, storeDir: string): GrokBuildIsolate {
	let death: IsolateUnavailableError | undefined;
	let disposePromise: Promise<void> | undefined;
	let resolveExited: (status: { code: number | null; signal: NodeJS.Signals | null }) => void = () => undefined;
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		resolveExited = resolve;
	});
	const listeners: Array<(event: IsolateEvent) => void> = [];

	function dispose(): Promise<void> {
		if (disposePromise) return disposePromise;
		disposePromise = (async () => {
			await withMutedSdkOutput(() => agent[Symbol.asyncDispose]()).catch(() => undefined);
			await rm(storeDir, { recursive: true, force: true }).catch(() => undefined);
			resolveExited({ code: 0, signal: null });
		})();
		return disposePromise;
	}

	return {
		storeDir,
		exited,
		async send(message, options) {
			if (death) throw death;
			const run = await withMutedSdkOutput(() => agent.send(message, {
				model: options.model,
				onDelta: ({ update }) => options.onDelta(update),
				...(options.customTools ? { local: { customTools: options.customTools } } : {}),
			}));
			return wrapRun(run);
		},
		async getUsage(): Promise<AgentUsage | undefined> {
			if (death) return undefined;
			return withMutedSdkOutput(() => agent.getUsage());
		},
		dispose,
		kill(reason) {
			if (death) return;
			death = new IsolateUnavailableError("wedged", reason.endsWith(".") ? reason : `${reason}.`);
			const event: IsolateEvent = { kind: "wedged", detail: death.message };
			for (const listener of listeners) listener(event);
			void dispose();
		},
		onEvent(listener) {
			listeners.push(listener);
		},
	};
}

function wrapRun(run: Run): GrokBuildIsolateRun {
	const wrapped: GrokBuildIsolateRun = {
		id: run.id,
		wait: () => withMutedSdkOutput(() => run.wait()),
		cancel: async () => {
			await run.cancel().catch(() => undefined);
		},
	};
	const steer = run.steer;
	if (!steer) return wrapped;
	return {
		...wrapped,
		steer: async (text): Promise<SteerOutcome> => {
			const outcome = await withMutedSdkOutput(() => steer.call(run, text));
			if (outcome === "complete_delivered" || outcome === "revert_to_followup") return outcome;
			if (outcome.run) return { outcome: "queued", run: wrapRun(outcome.run) };
			return { outcome: "queued" };
		},
	};
}
