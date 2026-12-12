export type IsolateSupervisor = {
	start(): void;
	/** A pong or any other child message proves the outstanding ping. */
	received(): void;
	/** Disarm. Later timers do not ping or kill. */
	stop(): void;
};

export type IsolateSupervisorOptions = {
	pingMs: number;
	pongDeadlineMs: number;
	confirmDeadlineMs: number;
	setTimer(callback: () => void, ms: number): { clear(): void };
	sendPing(seq: number): void;
	onKill(): void;
};

type Phase = "idle" | "awaiting" | "confirming" | "dead" | "stopped";

export function createIsolateSupervisor(options: IsolateSupervisorOptions): IsolateSupervisor {
	let phase: Phase = "idle";
	let seq = 0;
	let timer: { clear(): void } | undefined;

	function arm(ms: number, callback: () => void): void {
		timer?.clear();
		timer = options.setTimer(callback, ms);
	}

	function firePing(): void {
		if (phase === "stopped" || phase === "dead") return;
		seq += 1;
		phase = "awaiting";
		options.sendPing(seq);
		arm(options.pongDeadlineMs, onMiss);
	}

	function onMiss(): void {
		if (phase === "stopped" || phase === "dead") return;
		if (phase === "confirming") {
			phase = "dead";
			timer = undefined;
			options.onKill();
			return;
		}
		seq += 1;
		phase = "confirming";
		options.sendPing(seq);
		arm(options.confirmDeadlineMs, onMiss);
	}

	return {
		start() {
			if (phase === "stopped" || phase === "dead") return;
			arm(options.pingMs, firePing);
		},
		received() {
			if (phase !== "awaiting" && phase !== "confirming") return;
			phase = "idle";
			arm(options.pingMs, firePing);
		},
		stop() {
			phase = "stopped";
			timer?.clear();
			timer = undefined;
		},
	};
}
