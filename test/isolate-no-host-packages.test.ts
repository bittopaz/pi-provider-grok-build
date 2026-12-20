import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const isolateDir = join(import.meta.dirname, "../src/isolate");

/** A module that runs inside the isolate child, or that only the parent loads lazily, cannot import a host-provided package: the child is a bare process and a lazy import escapes pi's extension module mapping, so both fail to resolve `@earendil-works/*` on a pi install, where no physical copy exists. The extension entry wires the agent directory in through `setGrokBuildIsolateAgentDir` instead. */
const HOST_PACKAGE = /@earendil-works\//;

describe("isolate module graph", () => {
	it("keeps host-provided packages out of the isolate family", () => {
		const offenders: string[] = [];
		for (const name of readdirSync(isolateDir)) {
			if (!name.endsWith(".ts")) continue;
			const text = readFileSync(join(isolateDir, name), "utf8");
			if (HOST_PACKAGE.test(text)) offenders.push(name);
		}
		expect(
			offenders,
			"src/isolate must not import @earendil-works packages. The isolate child loads this graph in a bare " +
				"process and the parent loads parts of it lazily, and neither resolves host-provided packages on a pi " +
				"install. Pass what the isolate needs, such as the agent directory, in through a setter wired by the " +
				"extension entry instead.",
		).toEqual([]);
	});
});
