import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const mode = process.env.PI_GROK_BUILD_ISOLATE_FIXTURE ?? "";
const spawnLog = process.env.PI_GROK_BUILD_ISOLATE_SPAWN_LOG;
if (spawnLog) appendFileSync(spawnLog, `${process.pid}\n`);
const pidFile = process.env.PI_GROK_BUILD_ISOLATE_PID_FILE;
if (pidFile) writeFileSync(pidFile, String(process.pid));

function send(message, callback) {
	if (typeof process.send !== "function") return;
	process.send(message, undefined, undefined, callback);
}

if (mode === "exit-before-ready") process.exit(1);

let rememberedSendId = "";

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
	if (raw.kind === "send") {
		if (mode === "crash") {
			process.exit(1);
			return;
		}
		onSend(raw);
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
		if (mode === "ignore-dispose" || mode === "spin" || mode === "storm" || mode === "session-wedge") return;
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
		writeFileSync(join(message.storeDir, "spawn.json"), JSON.stringify({
			argv: process.argv,
			env: process.env,
			apiKeyFromIpc: message.apiKey,
		}));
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
	return isRecord(value) && value.kind === "ping" && typeof value.id === "string" && typeof value.seq === "number";
}
