import { describe, expect, it } from "vitest";
import { createIsolateSupervisor } from "../src/isolate/supervisor.js";

type Timer = { at: number; fn: () => void; cleared: boolean };

function fakeClock() {
	let now = 0;
	const timers: Timer[] = [];
	return {
		setTimer(fn: () => void, ms: number) {
			const timer: Timer = { at: now + ms, fn, cleared: false };
			timers.push(timer);
			return {
				clear() {
					timer.cleared = true;
				},
			};
		},
		advance(ms: number) {
			const target = now + ms;
			for (;;) {
				const pending = timers
					.filter((timer) => !timer.cleared && timer.at <= target)
					.sort((a, b) => a.at - b.at);
				const next = pending[0];
				if (!next) break;
				now = next.at;
				next.cleared = true;
				next.fn();
			}
			now = target;
		},
	};
}

function setup(clocks: { pingMs: number; pongDeadlineMs: number; confirmDeadlineMs: number }) {
	const clock = fakeClock();
	const pings: number[] = [];
	let kills = 0;
	const supervisor = createIsolateSupervisor({
		...clocks,
		setTimer: clock.setTimer,
		sendPing(seq) {
			pings.push(seq);
		},
		onKill() {
			kills += 1;
		},
	});
	return {
		supervisor,
		clock,
		pings,
		kills: () => kills,
	};
}

const clocks = { pingMs: 100, pongDeadlineMs: 200, confirmDeadlineMs: 50 };

describe("isolate supervisor", () => {
	it("pings and treats a pong as liveness", () => {
		const { supervisor, clock, pings, kills } = setup(clocks);
		supervisor.start();
		clock.advance(99);
		expect(pings).toEqual([]);
		clock.advance(1);
		expect(pings).toEqual([1]);
		supervisor.received();
		clock.advance(100);
		expect(pings).toEqual([1, 2]);
		expect(kills()).toBe(0);
	});

	it("treats any child message after a ping as liveness", () => {
		const { supervisor, clock, pings, kills } = setup(clocks);
		supervisor.start();
		clock.advance(100);
		supervisor.received();
		clock.advance(200);
		expect(pings).toEqual([1, 2]);
		expect(kills()).toBe(0);
	});

	it("sends one confirm ping after a miss and continues when it is answered", () => {
		const { supervisor, clock, pings, kills } = setup(clocks);
		supervisor.start();
		clock.advance(100);
		clock.advance(200);
		expect(pings).toEqual([1, 2]);
		expect(kills()).toBe(0);
		supervisor.received();
		clock.advance(99);
		expect(pings).toEqual([1, 2]);
		expect(kills()).toBe(0);
	});

	it("kills once when the confirm ping is also missed", () => {
		const { supervisor, clock, pings, kills } = setup(clocks);
		supervisor.start();
		clock.advance(100);
		clock.advance(200);
		clock.advance(50);
		expect(kills()).toBe(1);
		expect(pings).toEqual([1, 2]);
		clock.advance(60_000);
		expect(kills()).toBe(1);
		expect(pings).toEqual([1, 2]);
	});

	it("disarms on dispose", () => {
		const { supervisor, clock, pings, kills } = setup(clocks);
		supervisor.start();
		clock.advance(100);
		supervisor.stop();
		clock.advance(60_000);
		expect(pings).toEqual([1]);
		expect(kills()).toBe(0);
	});

	it("does not kill a parked isolate that keeps answering for minutes", () => {
		const parked = { pingMs: 1_000, pongDeadlineMs: 2_000, confirmDeadlineMs: 200 };
		const { supervisor, clock, pings, kills } = setup(parked);
		supervisor.start();
		for (let cycle = 0; cycle < 600; cycle += 1) {
			clock.advance(1_000);
			expect(pings).toHaveLength(cycle + 1);
			supervisor.received();
		}
		clock.advance(999);
		expect(kills()).toBe(0);
		expect(pings).toHaveLength(600);
	});
});
