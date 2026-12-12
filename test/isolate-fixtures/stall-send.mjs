// Ready on create. "stall" never replies to send. "wait" replies sent and never
// settles the run. Dispose acks and exits. Pings stay answered.
function reply(message, callback) {
	if (typeof process.send !== "function") return;
	if (callback) process.send(message, callback);
	else process.send(message);
}

function textOf(message) {
	if (typeof message === "string") return message;
	if (message && typeof message.text === "string") return message.text;
	return "";
}

process.on("message", (raw) => {
	if (raw && raw.kind === "ping") {
		reply({ kind: "pong", id: raw.id, seq: raw.seq });
		return;
	}
	if (raw && raw.kind === "create") {
		reply({ kind: "ready", id: raw.id });
		return;
	}
	if (raw && raw.kind === "send") {
		const text = textOf(raw.message);
		if (text === "stall") return;
		if (text === "wait") {
			reply({ kind: "sent", id: raw.id, runId: "run-wait", canSteer: false });
			return;
		}
		reply({ kind: "sent", id: raw.id, runId: "run-ok", canSteer: false });
		reply({
			kind: "run-settled",
			id: raw.id,
			runId: "run-ok",
			result: { id: "run-ok", status: "finished", result: "ok" },
		});
		return;
	}
	if (raw && raw.kind === "dispose") {
		reply({ kind: "disposed", id: raw.id }, () => process.exit(0));
	}
});

process.on("disconnect", () => {
	process.exit(0);
});
