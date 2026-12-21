import { afterEach, describe, expect, it, vi } from "vitest";
import { scrubGrokBuildText, withMutedSdkOutput } from "../src/output.js";

describe("scrubGrokBuildText", () => {
	it("replaces the API key with [redacted]", () => {
		expect(scrubGrokBuildText("key sk-secret-123 in flight", "sk-secret-123")).toBe(
			"key [redacted] in flight",
		);
	});

	it("replaces a Bearer token with Bearer [redacted]", () => {
		expect(scrubGrokBuildText("Authorization: Bearer eyj.token.here", undefined)).toBe(
			"Authorization: Bearer [redacted]",
		);
	});

	it("redacts a bearer token whatever its case", () => {
		expect(scrubGrokBuildText("authorization: bearer eyj.token.here", undefined)).toBe(
			"authorization: Bearer [redacted]",
		);
		expect(scrubGrokBuildText("authorization: BEARER eyj.token.here", undefined)).toBe(
			"authorization: Bearer [redacted]",
		);
	});

	it("redacts the key and a Bearer token in the same text", () => {
		expect(scrubGrokBuildText("key sk-secret-123 and Bearer eyj.token.here", "sk-secret-123")).toBe(
			"key [redacted] and Bearer [redacted]",
		);
	});

	it("returns the text unchanged when it carries neither secret", () => {
		expect(scrubGrokBuildText("a plain error message", undefined)).toBe("a plain error message");
	});
});

describe("withMutedSdkOutput", () => {
	const trueStdout = process.stdout.write;
	const trueStderr = process.stderr.write;

	afterEach(() => {
		process.stdout.write = trueStdout;
		process.stderr.write = trueStderr;
		vi.restoreAllMocks();
	});

	it("drops plain stdout and stderr and mutes console while the call runs", async () => {
		const stdoutSeen: string[] = [];
		const stderrSeen: string[] = [];
		process.stdout.write = ((chunk: string | Uint8Array) => {
			stdoutSeen.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderrSeen.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

		await withMutedSdkOutput(async () => {
			process.stdout.write("plain-out");
			process.stderr.write("plain-err");
			console.log("console-out");
		});

		expect(stdoutSeen).toEqual([]);
		expect(stderrSeen).toEqual([]);
		expect(log).not.toHaveBeenCalled();

		process.stdout.write("after-out");
		console.log("after-log");
		expect(stdoutSeen).toEqual(["after-out"]);
		expect(log).toHaveBeenCalledWith("after-log");
	});

	it("passes a stdout chunk that contains an escape character through to the saved writer", async () => {
		const stdoutSeen: string[] = [];
		process.stdout.write = ((chunk: string | Uint8Array) => {
			stdoutSeen.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;

		await withMutedSdkOutput(async () => {
			process.stdout.write("redraw\u001b[2Kline");
			process.stdout.write("plain");
		});

		expect(stdoutSeen).toEqual(["redraw\u001b[2Kline"]);
	});

	it("restores the saved writers when the call throws", async () => {
		const stdoutSeen: string[] = [];
		process.stdout.write = ((chunk: string | Uint8Array) => {
			stdoutSeen.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;

		await expect(
			withMutedSdkOutput(async () => {
				throw new Error("sdk blew up");
			}),
		).rejects.toThrow("sdk blew up");

		process.stdout.write("restored");
		expect(stdoutSeen).toEqual(["restored"]);
	});

	it("calls back a dropped write so the writer does not stall", async () => {
		let settled = false;
		await withMutedSdkOutput(async () => {
			const passed = process.stdout.write("plain", () => {
				settled = true;
			});
			expect(passed).toBe(true);
		});
		expect(settled).toBe(true);
	});
});
