// Models the SDK constraint the real child now waits out: send throws while a
// run is active, and cancel takes 300ms. The ack is sent only after cancel
// settles, matching grok-build-isolate-child.ts.
let active = 0;
let runs = 0;

function reply(message, callback) {
	if (typeof process.send !== "function") return;
	if (callback) process.send(message, callback);
	else process.send(message);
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
		if (active > 0) {
			reply({ kind: "fail", id: raw.id, message: "send() throws while this run is active" });
			return;
		}
		runs += 1;
		active += 1;
		reply({ kind: "sent", id: raw.id, runId: `run-${runs}`, canSteer: false });
		return;
	}
	if (raw && raw.kind === "cancel") {
		setTimeout(() => {
			active = 0;
			reply({ kind: "cancel-ack", id: raw.id });
		}, 300);
		return;
	}
	if (raw && raw.kind === "dispose") {
		reply({ kind: "disposed", id: raw.id }, () => process.exit(0));
	}
});

process.on("disconnect", () => {
	process.exit(0);
});
