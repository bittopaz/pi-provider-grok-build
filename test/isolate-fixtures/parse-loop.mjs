import "./register-ts-hooks.mjs";

const { parseParentMessage } = await import("../../src/grok-build-isolate.ts");

function reply(message, callback) {
	if (typeof process.send !== "function") return;
	if (callback) process.send(message, callback);
	else process.send(message);
}

function isPing(value) {
	return typeof value === "object"
		&& value !== null
		&& !Array.isArray(value)
		&& value.kind === "ping"
		&& typeof value.id === "string"
		&& typeof value.seq === "number";
}

let sendId = "";

process.on("message", (raw) => {
	if (isPing(raw)) {
		reply({ kind: "pong", id: raw.id, seq: raw.seq });
		return;
	}
	const message = parseParentMessage(raw);
	if (!message) {
		reply({ kind: "fail", id: "bad-frame", message: "unrecognized isolate frame" });
		return;
	}
	switch (message.kind) {
		case "create":
			reply({ kind: "ready", id: message.id });
			return;
		case "send":
			sendId = message.id;
			reply({ kind: "sent", id: message.id, runId: "run-1", canSteer: false });
			reply({
				kind: "tool-execute",
				id: "exec-1",
				callId: "exec-1",
				name: "echo",
				args: {},
			});
			return;
		case "tool-result":
			reply({
				kind: "run-settled",
				id: sendId,
				runId: "run-1",
				result: { id: "run-1", status: "finished", result: "got-tool-result" },
			});
			return;
		case "get-usage":
			if (process.env.PI_GROK_BUILD_ISOLATE_USAGE === "incomplete") {
				reply({
					kind: "usage",
					id: message.id,
					usage: {
						usage: {
							inputTokens: 1,
							outputTokens: 1,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
						},
						runs: [],
					},
				});
				return;
			}
			reply({
				kind: "usage",
				id: message.id,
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
		case "dispose":
			reply({ kind: "disposed", id: message.id }, () => process.exit(0));
			return;
		default:
			return;
	}
});

process.on("disconnect", () => {
	process.exit(0);
});
