// Re-model of the tool-flush machinery in src/session.ts. Every action maps
// to a handler, a timer body, or a stretch of runGrokBuildTurn in the source:
//   openTurn        - openSink (stepOpen = false, startedCallIds.clear(),
//                     scheduleFlush) plus the turn-deadline arm
//   listTools       - the tool-requests-listed handler
//   startStep       - the step-started handler
//   completeStep    - the step-completed handler, including the vanished-step
//                     split: a call the backend answered itself recovers
//                     (the sink stays open), one with no result fails the
//                     turn (failWithoutReply)
//   callStarted     - the tool-call-started handler
//   callAnswered    - the tool-call-completed handler carrying a result
//                     (modeled for c1 only; c2's answered shape is the
//                     symmetric mirror, and the mixed step still runs through
//                     c2 as the unanswered side)
//   execute         - the customTools execute path, with
//                     rejectionForMissingRequired reduced to "the modeled tool
//                     has one required field", so empty arguments reject and
//                     valid arguments park
//   piResult        - resolvePark, between turns
//   quietTick       - the FLUSH_QUIET_MS (100ms) timer body
//   stallTick       - the FLUSH_STALL_MS (8s) timer body
//   runFinishes     - the startDrive wait-end (tool delivery or the stop close)
//   turnEnds        - the turn-ended handler's expectedToolCount reset
//   deadlineTick    - fireGrokBuildTurnDeadline failing the open sink
//   disposeAgent    - dispose
// Not modeled: tail tearing (held text/thinking), split edits, steer and
// storm paths, the rewrite cut, usage pricing (costfooter.tla.ts), tracing,
// unnamed tool deliveries (they only disable the vanished-step close),
// completed updates without a result (the fail path is reachable through
// a started call that never completes).
// lastEvent is collapsed to three values and listTools(0) is left out, to
// bound the state space; neither changes what the invariants sample.
// lastStepOutcome is cleared beside lastEvent by every non-completeStep
// action for the same reason: it must multiply only the states a
// step-completed leaves behind.
// Timers fire as tick actions; the interleavings are the point.

type CallId = "c1" | "c2";
// 0 is left out: an announced count of 0 behaves like no announcement,
// because both the announced-set check and the flush guard require > 0.
type Count = 1 | 2 | 3;

type ParkState = { id: CallId; emitted: boolean };

let sinkOpen = false;
let parks: ParkState[] = [];
let expectedToolCount: number | null = null;
let stepOpen = false;
let rejectedIds: CallId[] = [];
let answeredIds: CallId[] = [];
let startedIds: CallId[] = [];
// Call ids whose completed update carried a result: the backend answered
// them server-side, so the run goes on without Pi.
let serverAnsweredIds: CallId[] = [];
// What the last completeStep did over vanished calls: stood down because
// the backend answered them, failed the turn, or nothing. Cleared beside
// lastEvent by every other action, so it multiplies only the states a
// step-completed leaves behind, not the whole space.
let lastStepOutcome: "none" | "recovered" | "failed" = "none";
let executedIds: CallId[] = [];
let flushArmed = false;
let stallArmed = false;
let deadlineArmed = false;
// Collapsed to three values: the invariants only sample states right
// after a step-completed or a run-finished, and a full event name would
// multiply every state by the number of actions.
let lastEvent: "step-completed" | "run-finished" | "other" = "other";
let shortQuietDelivery = false;

const fresh = () => parks.filter((park) => !park.emitted);

const announcedSetParked = (freshCount: number) =>
	expectedToolCount !== null && expectedToolCount > 0 && freshCount + rejectedIds.length >= expectedToolCount;

function clearFlushTimer(): void {
	flushArmed = false;
	stallArmed = false;
}

function doFlushParks(via: string): void {
	if (!sinkOpen) return;
	const pending = fresh();
	if (pending.length === 0) return;
	if (expectedToolCount !== null && expectedToolCount > 0 && pending.length + rejectedIds.length < expectedToolCount) return;
	if (via === "quiet" && stepOpen && !announcedSetParked(pending.length)) shortQuietDelivery = true;
	clearFlushTimer();
	expectedToolCount = null;
	rejectedIds = [];
	for (const park of pending) park.emitted = true;
	sinkOpen = false; // closeSink: the message ends with stopReason toolUse
	deadlineArmed = false;
}

function doScheduleFlush(): void {
	const pending = fresh();
	if (pending.length === 0) return;
	if (stepOpen && !announcedSetParked(pending.length)) {
		clearFlushTimer();
		stallArmed = true; // armStall
		return;
	}
	clearFlushTimer();
	flushArmed = true; // setTimeout(FLUSH_QUIET_MS)
}

function disposeState(): void {
	parks = [];
	expectedToolCount = null;
	rejectedIds = [];
	answeredIds = [];
	startedIds = [];
	serverAnsweredIds = [];
	executedIds = [];
	stepOpen = false;
	clearFlushTimer();
}

export const openTurn = () => {
	sinkOpen = true;
	stepOpen = false;
	startedIds = [];
	serverAnsweredIds = [];
	deadlineArmed = true;
	lastEvent = "other";
	lastStepOutcome = "none";
	doScheduleFlush();
};

export const listTools = (count: Count) => {
	if (!sinkOpen) return;
	expectedToolCount = count;
	lastEvent = "other";
	lastStepOutcome = "none";
	doScheduleFlush();
};

export const startStep = () => {
	if (!stepOpen) rejectedIds = [];
	stepOpen = true;
	lastEvent = "other";
	lastStepOutcome = "none";
	doScheduleFlush();
};

export const completeStep = () => {
	stepOpen = false;
	lastEvent = "step-completed";
	lastStepOutcome = "none";
	if (!sinkOpen) return;
	expectedToolCount = null;
	rejectedIds = [];
	if (fresh().length > 0) {
		doFlushParks("step-completed");
		return;
	}
	const vanished = startedIds.filter((id) => !executedIds.includes(id));
	const unanswered = vanished.filter((id) => !serverAnsweredIds.includes(id));
	if (unanswered.length > 0) {
		// failWithoutReply: the run can be waiting on a delivery that never
		// comes, so the turn fails with a retryable error
		lastStepOutcome = "failed";
		clearFlushTimer();
		sinkOpen = false;
		deadlineArmed = false;
		disposeState();
		return;
	}
	if (vanished.length > 0) {
		// The backend answered these calls itself, so the run goes on
		// without Pi: the sink stays open for a later step's deliveries or
		// the run's own finish.
		lastStepOutcome = "recovered";
		startedIds = startedIds.filter((id) => executedIds.includes(id));
		serverAnsweredIds = serverAnsweredIds.filter((id) => executedIds.includes(id));
	}
};

export const callAnswered = (id: "c1") => {
	// The tool-call-completed handler carrying a result: the backend finished
	// the call itself. The id lands in startedIds even without its started
	// frame, mirroring the source's startedCalls entry.
	if (!startedIds.includes(id)) startedIds.push(id);
	if (!serverAnsweredIds.includes(id)) serverAnsweredIds.push(id);
	lastEvent = "other";
	lastStepOutcome = "none";
};
export const callStarted = (id: CallId) => {
	if (!startedIds.includes(id)) startedIds.push(id);
	lastEvent = "other";
	lastStepOutcome = "none";
};

export const execute = (id: CallId, args: "valid" | "empty") => {
	if (!executedIds.includes(id)) executedIds.push(id);
	lastEvent = "other";
	lastStepOutcome = "none";
	const existing = parks.find((park) => park.id === id);
	if (existing) {
		doScheduleFlush();
		return;
	}
	if (args === "empty") {
		const answeredBefore = answeredIds.includes(id);
		if (!answeredBefore) {
			answeredIds.push(id);
			rejectedIds.push(id);
		}
		doScheduleFlush();
		return;
	}
	if (!sinkOpen) return; // late call: error result, no park
	rejectedIds = rejectedIds.filter((rejected) => rejected !== id);
	answeredIds = answeredIds.filter((answered) => answered !== id);
	parks.push({ id, emitted: false });
	doScheduleFlush();
};

export const piResult = (id: CallId) => {
	const park = parks.find((candidate) => candidate.id === id && candidate.emitted);
	if (!park) return;
	parks = parks.filter((candidate) => candidate !== park);
	lastEvent = "other";
	lastStepOutcome = "none";
};

/** @fair */
export const quietTick = () => {
	if (!flushArmed) return;
	flushArmed = false;
	lastEvent = "other";
	lastStepOutcome = "none";
	const pending = fresh();
	if (pending.length === 0) return;
	if (stepOpen && !announcedSetParked(pending.length)) stallArmed = true;
	if (stepOpen && !announcedSetParked(pending.length)) return;
	if (!announcedSetParked(pending.length)) expectedToolCount = null;
	doFlushParks("quiet");
};

/** @fair */
export const stallTick = () => {
	if (!stallArmed) return;
	stallArmed = false;
	lastEvent = "other";
	lastStepOutcome = "none";
	const pending = fresh();
	if (pending.length === 0 || !stepOpen || announcedSetParked(pending.length)) return;
	expectedToolCount = null;
	doFlushParks("stall");
};

export const runFinishes = () => {
	lastEvent = "run-finished";
	if (!sinkOpen) return;
	if (fresh().length > 0) {
		expectedToolCount = null;
		doFlushParks("run-finished");
		return;
	}
	sinkOpen = false; // the stop close
	deadlineArmed = false;
};

export const turnEnds = () => {
	lastEvent = "other";
	lastStepOutcome = "none";
	if (!sinkOpen) return;
	if (fresh().length > 0) return;
	expectedToolCount = null;
};

/** @fair */
export const deadlineTick = () => {
	if (!deadlineArmed || !sinkOpen) return;
	lastEvent = "other";
	lastStepOutcome = "none";
	sinkOpen = false; // finishError
	deadlineArmed = false;
	disposeState();
};

export const disposeAgent = () => {
	lastEvent = "other";
	lastStepOutcome = "none";
	sinkOpen = false;
	deadlineArmed = false;
	disposeState();
};

// Turn progress: fresh parks under an open sink always have a pending timer,
// so the turn cannot sit on Working with nothing armed.
export const freshParksHaveAPendingTimer = () =>
	!(sinkOpen && fresh().length > 0 && !flushArmed && !stallArmed);

// A completed step delivers everything that parked while its sink is open.
export const stepCompletedDelivers = () =>
	lastEvent !== "step-completed" || !sinkOpen || fresh().length === 0;

// A step whose vanished calls the backend answered itself leaves the sink
// open: the run continues without Pi and a later step delivers or the run
// finishes.
export const recoveredStepLeavesSinkOpen = () =>
	lastEvent !== "step-completed" || lastStepOutcome !== "recovered" || sinkOpen;

// A step that fails over an unanswered vanished call closes the sink: the
// run can be waiting on a delivery that never comes.
export const failedStepClosesSink = () =>
	lastEvent !== "step-completed" || lastStepOutcome !== "failed" || !sinkOpen;

// A finished run delivers or closes.
export const runFinishDelivers = () =>
	lastEvent !== "run-finished" || !sinkOpen || fresh().length === 0;

// Only calls that reached the executor are ever delivered to Pi.
export const emittedCallsReachedTheExecutor = () =>
	parks.every((park) => !park.emitted || executedIds.includes(park.id));

// The quiet timer never delivers a short set while the step is open; the
// stall timer is the only force that may.
export const quietNeverDeliversAShortOpenSet = () => !shortQuietDelivery;

// An open sink always has its turn deadline armed: openTurn arms it and only
// a close (which sets sinkOpen false) disarms it.
export const openSinkHasArmedDeadline = () => !sinkOpen || deadlineArmed;

const sinkClosed = () => !sinkOpen;

// Every opened turn closes: the deadline timer always fires (setTimeout),
// so its tick is fair, and an armed deadline under an open sink closes it.
/** @leadsTo sinkClosed */
export const turnIsOpen = () => sinkOpen;
