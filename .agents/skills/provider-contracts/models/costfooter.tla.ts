// Re-model of the cost-footer arithmetic in src/session.ts: settleCalls, the
// billing block in startDrive's wait-end, dispose, and resetGrokBuildSession.
// The catalog dollars of a message are a parameter; the split arithmetic that
// produces them is checked in usage.tla.ts. Maps to the source:
//   closeMessage  - settleCalls at a toolUse / error / cut close
//                   (flushParks, finishSink, cutRegeneratedAnswer,
//                   failWithoutReply)
//   finishRun     - the startDrive wait-end: settleCalls for the stop message,
//                   then the getUsage billing block on that message
//   disposeAgent  - dispose (catalogDollarsUnbilled += catalogDollarsEmitted,
//                   rawCentsApplied = 0)
//   resetSession  - resetGrokBuildSession at session_start, where a new Pi
//                   session starts with an empty message list
// Not modeled: the driveToken race that rolls a settle back, and a bill that
// lands after the sink closed.
// Contract (AGENTS.md, verify-turn-cost skill):
// - The bill is the increase in the server's raw cost cents; raw cents only
//   move up within an agent's life, and a later reading below the applied
//   cents, including zero, does not lower the footer.
// - A reported raw cost of zero is a cost of zero and replaces the catalog
//   estimate.
// - A missing cost leaves the catalog estimate.
// - An agent replacement carries the catalog dollars it strands; a later raw
//   cost of zero cancels them, a positive reading does not.
// - The footer (the sum of message totals) always equals what was billed plus
//   the catalog dollars not yet replaced, including stranded ones.
// All arithmetic is in integer cents. The first version used float dollars
// and its invariant compared two paths to the same value, which float
// equality rejects (1 + (0.01 - 1) !== 0.01).
// The raw-cents reading is per agent: dispose resets the mark because the
// next agent's getUsage starts from its own zero, so the invariant follows
// billedCents, the sum of every agent's increases, not the last mark.

type Catalog = 0 | 1 | 2 | 3;
// The bill is a raw-cents reading or a missing report. Two parameters, not
// one mixed union: tla-ts skips a function whose parameter is a union of
// string and number, and the first version of this model passed vacuously
// with finishRun never called.
type RawCents = -3 | -2 | -1 | 0 | 1 | 2 | 3;

type MessageTotal = { totalCents: number; fromProvider: boolean };

let messages: MessageTotal[] = [];
let emitted = 0; // catalogDollarsEmitted, in cents
let unbilled = 0; // catalogDollarsUnbilled, in cents
let applied = 0; // rawCentsApplied
let appliedHigh = 0; // high-water mark within an agent's life
let onMessage = 0; // catalog cents settleCalls added for the last message
let billedCents = 0; // every cent the provider ever billed, across agents

const sum = () => messages.reduce((acc, message) => acc + message.totalCents, 0);

export const closeMessage = (catalog: Catalog) => {
	if (messages.length >= 3) return; // bound the state space
	messages.push({ totalCents: catalog * 100, fromProvider: false });
	emitted += catalog * 100;
	onMessage = catalog * 100;
};

export const finishRun = (catalog: Catalog, rawCents: RawCents, missing: boolean) => {
	if (messages.length >= 3) return; // bound the state space
	messages.push({ totalCents: catalog * 100, fromProvider: false });
	emitted += catalog * 100;
	onMessage = catalog * 100;
	const last = messages[messages.length - 1]!;
	if (missing) return;
	const zeroRaw = rawCents === 0 && applied === 0;
	if (!(rawCents > applied || zeroRaw)) return;
	const deltaCents = rawCents - applied;
	applied = rawCents;
	appliedHigh = Math.max(appliedHigh, applied);
	billedCents += deltaCents;
	const priorCatalog = emitted - onMessage + (zeroRaw ? unbilled : 0);
	last.totalCents = deltaCents - priorCatalog;
	last.fromProvider = true;
	emitted = 0;
	if (zeroRaw) unbilled = 0;
};

export const disposeAgent = () => {
	unbilled += emitted;
	emitted = 0;
	applied = 0;
	appliedHigh = 0;
	onMessage = 0;
};

export const resetSession = () => {
	messages = [];
	emitted = 0;
	unbilled = 0;
	applied = 0;
	appliedHigh = 0;
	onMessage = 0;
	billedCents = 0;
};

// The footer equals the billed cents plus every catalog cent not yet replaced
// by a bill, stranded ones included.
export const footerMatchesBurn = () => sum() === billedCents + emitted + unbilled;

// Raw cents only move up within an agent's life; a dispose resets the mark.
export const rawCentsNeverFall = () => applied >= appliedHigh;

export const catalogNeverNegative = () => emitted >= 0 && unbilled >= 0;
