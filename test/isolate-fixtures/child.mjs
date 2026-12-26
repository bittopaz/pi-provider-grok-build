import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const mode = process.env.PI_GROK_BUILD_ISOLATE_FIXTURE ?? "";
const spawnLog = process.env.PI_GROK_BUILD_ISOLATE_SPAWN_LOG;
if (spawnLog) appendFileSync(spawnLog, `${process.pid}\n`);
const treeSendLog = process.env.PI_GROK_BUILD_TREE_SEND_LOG;
const treeParkSend = Number(process.env.PI_GROK_BUILD_TREE_PARK_SEND ?? "2");
let treeSends = 0;

function logTree(entry) {
	if (!treeSendLog) return;
	appendFileSync(treeSendLog, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
}
const pidFile = process.env.PI_GROK_BUILD_ISOLATE_PID_FILE;
if (pidFile) writeFileSync(pidFile, String(process.pid));

function send(message, callback) {
	if (typeof process.send !== "function") return;
	process.send(message, undefined, undefined, callback);
}

if (mode === "exit-before-ready") process.exit(1);

let rememberedSendId = "";
let leakSends = 0;
let leakFirstId = "";
let steerLeakSends = 0;
let steerLeakFirstId = "";

process.on("message", (raw) => {
	if (isPing(raw)) {
		send({ kind: "pong", id: raw.id, seq: raw.seq });
		return;
	}
	if (!isRecord(raw) || typeof raw.kind !== "string") return;
	if (raw.kind === "create") {
		onCreate(raw);
		return;
	}
	if (raw.kind === "send" && (mode === "tree" || mode === "tree-park")) {
		onTreeSend(raw);
		return;
	}
	if (raw.kind === "send") {
		if (mode === "crash") {
			process.exit(1);
			return;
		}
		onSend(raw);
		return;
	}
	if (raw.kind === "tool-result" && mode === "tree-park") {
		// The parked run stays open: the turn must be aborted or branched away.
		logTree({ frame: "tool-result", callId: raw.callId, error: raw.error ?? null });
		return;
	}
	if (raw.kind === "cancel" && mode === "tree-park") {
		logTree({ frame: "cancel", id: raw.id });
		send({ kind: "cancel-ack", id: raw.id });
		send({
			kind: "run-settled",
			id: raw.id,
			runId: "run-park",
			result: { id: "run-park", status: "cancelled" },
		});
		return;
	}
	if (raw.kind === "tool-result" && mode === "tool") {
		send({
			kind: "sent",
			id: rememberedSendId,
			runId: "run-tool",
			canSteer: false,
		});
		send({
			kind: "run-settled",
			id: "settled-tool",
			runId: "run-tool",
			result: { id: "run-tool", status: "finished", result: "got-tool-result" },
		});
		return;
	}
	if (raw.kind === "steer" && mode === "steer") {
		send({ kind: "steer-ack", id: raw.id, outcome: "queued", runId: "run-b" });
		return;
	}
	if (raw.kind === "steer" && mode === "steer-leak") {
		// The server cannot land the injection: it hands the text back.
		send({ kind: "steer-ack", id: raw.id, outcome: "revert_to_followup" });
		return;
	}
	if (raw.kind === "cancel" && mode === "steer-leak") {
		// The run object settles as cancelled, but the generation it was
		// running keeps streaming its dying deltas afterwards.
		send({ kind: "cancel-ack", id: raw.id });
		send({
			kind: "run-settled",
			id: raw.id,
			runId: "run-steer-old",
			result: { id: "run-steer-old", status: "cancelled" },
		});
		return;
	}
	if (raw.kind === "get-usage") {
		send({
			kind: "usage",
			id: raw.id,
			usage: {
				usage: {
					inputTokens: 1,
					outputTokens: 1,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 2,
				},
				runs: [],
			},
		});
		return;
	}
	if (raw.kind === "dispose") {
		if (mode === "tree" || mode === "tree-park") logTree({ frame: "dispose" });
		if (
			mode === "ignore-dispose" ||
			mode === "spin" ||
			mode === "storm" ||
			mode === "session-wedge"
		)
			return;
		send({ kind: "disposed", id: raw.id }, () => process.exit(0));
	}
});

process.on("disconnect", () => {
	process.exit(0);
});

function onCreate(message) {
	if (mode === "boot-spin") {
		for (;;) {
			// Wedge before ready. The parent boot clock must kill this process.
		}
	}
	if (mode === "apikey" && typeof message.storeDir === "string") {
		writeFileSync(
			join(message.storeDir, "spawn.json"),
			JSON.stringify({
				argv: process.argv,
				env: process.env,
				apiKeyFromIpc: message.apiKey,
			}),
		);
	}
	if (mode === "never-ready") {
		setInterval(() => undefined, 1_000);
		return;
	}
	if (mode === "crash") {
		send({ kind: "ready", id: message.id });
		return;
	}
	send({ kind: "ready", id: message.id });
}

function onTreeSend(message) {
	treeSends += 1;
	const payload = message.message;
	const text =
		typeof payload === "string"
			? payload
			: payload && typeof payload === "object" && typeof payload.text === "string"
				? payload.text
				: "";
	logTree({ frame: "send", send: treeSends, text });
	if (mode === "tree-park" && treeSends === treeParkSend) {
		send({ kind: "sent", id: message.id, runId: "run-park", canSteer: false });
		send({
			kind: "tool-execute",
			id: "exec-tree",
			callId: "exec-tree",
			toolCallId: "tc-tree",
			name: "echo",
			args: { text: "hi" },
		});
		return;
	}
	const answer = `tree-ans-${treeSends}`;
	const runId = `run-tree-${treeSends}`;
	send({ kind: "delta", id: message.id, update: { type: "text-delta", text: answer } });
	send({ kind: "sent", id: message.id, runId, canSteer: false });
	send({
		kind: "run-settled",
		id: message.id,
		runId,
		result: { id: runId, status: "finished", result: answer },
	});
}

function onSend(message) {
	if (mode === "spin" || mode === "session-wedge") {
		const text = mode === "session-wedge" ? "wedge-partial" : "x";
		send({ kind: "delta", id: message.id, update: { type: "text-delta", text } });
		send({ kind: "sent", id: message.id, runId: "run-spin", canSteer: false });
		for (;;) {
			// Synchronous spin. The parent must keep scheduling timers.
		}
	}
	if (mode === "storm") {
		send({ kind: "delta", id: message.id, update: { type: "text-delta", text: "x" } });
		send({ kind: "sent", id: message.id, runId: "run-storm", canSteer: false });
		const storm = () => {
			queueMicrotask(storm);
		};
		storm();
		return;
	}
	if (mode === "bad-frame") {
		send({ kind: "not-a-real-frame", id: message.id });
		return;
	}
	if (mode === "tool") {
		rememberedSendId = typeof message.id === "string" ? message.id : "";
		send({
			kind: "tool-execute",
			id: "exec-1",
			callId: "exec-1",
			toolCallId: "tc-1",
			name: "echo",
			args: { text: "hi" },
		});
		return;
	}
	if (mode === "steer") {
		send({ kind: "sent", id: message.id, runId: "run-a", canSteer: true });
		return;
	}
	if (mode === "late-delta") {
		send({ kind: "delta", id: message.id, update: { type: "text-delta", text: "one" } });
		send({ kind: "delta", id: message.id, update: { type: "text-delta", text: "two" } });
		send({ kind: "sent", id: message.id, runId: "run-late", canSteer: false });
		return;
	}
	if (mode === "leak") {
		leakSends += 1;
		if (leakSends === 1) {
			leakFirstId = message.id;
			send({ kind: "delta", id: message.id, update: { type: "text-delta", text: "old-live" } });
			send({ kind: "sent", id: message.id, runId: "run-leak-old", canSteer: false });
			return;
		}
		// The second send starts while the first run is still streaming, so
		// frames for both sends are in flight at once.
		send({ kind: "delta", id: leakFirstId, update: { type: "text-delta", text: "old-debris" } });
		send({ kind: "delta", id: message.id, update: { type: "text-delta", text: "new-live" } });
		send({ kind: "sent", id: message.id, runId: "run-leak-new", canSteer: false });
		send({ kind: "delta", id: leakFirstId, update: { type: "text-delta", text: "old-late" } });
		send({
			kind: "run-settled",
			id: message.id,
			runId: "run-leak-new",
			result: { id: "run-leak-new", status: "finished", result: "new-live" },
		});
		send({
			kind: "run-settled",
			id: leakFirstId,
			runId: "run-leak-old",
			result: { id: "run-leak-old", status: "finished", result: "old-live" },
		});
		// Delivered after both runs settled: the run a steer queues streams
		// through the send that steered, so a send's handler outlives its run.
		send({
			kind: "delta",
			id: leakFirstId,
			update: { type: "text-delta", text: "old-after-settle" },
		});
		return;
	}
	if (mode === "steer-leak") {
		steerLeakSends += 1;
		if (steerLeakSends === 1) {
			steerLeakFirstId = message.id;
			send({ kind: "sent", id: message.id, runId: "run-steer-old", canSteer: true });
			send({ kind: "delta", id: message.id, update: { type: "step-started", stepId: 1 } });
			send({
				kind: "delta",
				id: message.id,
				update: { type: "thinking-delta", text: "I will run the tool." },
			});
			send({
				kind: "delta",
				id: message.id,
				update: { type: "thinking-completed", thinkingDurationMs: 1 },
			});
			send({
				kind: "delta",
				id: message.id,
				update: { type: "tool-requests-listed", callCount: 1 },
			});
			send({
				kind: "tool-execute",
				id: "exec-1",
				callId: "exec-1",
				toolCallId: "tc-1",
				name: "echo",
				args: { text: "hi" },
			});
			return;
		}
		// The follow-up send. The cancelled run's generation keeps streaming
		// beside it: its thinking lands before the new run's thinking, and its
		// next segment lands while the new answer is mid-sentence — the exact
		// shape that cut a live reply to its first four words.
		send({
			kind: "delta",
			id: steerLeakFirstId,
			update: { type: "thinking-delta", text: "Debris from the cancelled run." },
		});
		send({ kind: "delta", id: message.id, update: { type: "step-started", stepId: 2 } });
		send({
			kind: "delta",
			id: message.id,
			update: { type: "thinking-delta", text: "Fresh thinking." },
		});
		send({
			kind: "delta",
			id: message.id,
			update: { type: "thinking-completed", thinkingDurationMs: 1 },
		});
		send({ kind: "sent", id: message.id, runId: "run-steer-new", canSteer: false });
		send({ kind: "delta", id: message.id, update: { type: "text-delta", text: "The real " } });
		send({
			kind: "delta",
			id: steerLeakFirstId,
			update: { type: "thinking-delta", text: "Debris after the text begins." },
		});
		send({ kind: "delta", id: message.id, update: { type: "text-delta", text: "answer." } });
		send({
			kind: "run-settled",
			id: message.id,
			runId: "run-steer-new",
			result: { id: "run-steer-new", status: "finished", result: "The real answer." },
		});
		return;
	}
	if (mode === "session-ok") {
		send({ kind: "delta", id: message.id, update: { type: "text-delta", text: "fresh-ok" } });
		send({ kind: "sent", id: message.id, runId: "run-ok", canSteer: false });
		send({
			kind: "run-settled",
			id: message.id,
			runId: "run-ok",
			result: { id: "run-ok", status: "finished", result: "fresh-ok" },
		});
		return;
	}
	send({ kind: "sent", id: message.id, runId: "run-1", canSteer: false });
	send({
		kind: "run-settled",
		id: message.id,
		runId: "run-1",
		result: { id: "run-1", status: "finished", result: "ok" },
	});
}

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPing(value) {
	return (
		isRecord(value) &&
		value.kind === "ping" &&
		typeof value.id === "string" &&
		typeof value.seq === "number"
	);
}
