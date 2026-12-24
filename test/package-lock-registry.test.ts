import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("package-lock.json registries", () => {
	it("records no registry host", () => {
		const lock: unknown = JSON.parse(readFileSync("package-lock.json", "utf8"));
		const packages =
			lock &&
			typeof lock === "object" &&
			"packages" in lock &&
			lock.packages &&
			typeof lock.packages === "object"
				? Object.values(lock.packages)
				: [];
		const offenders = packages
			.map((entry) =>
				entry && typeof entry === "object" && "resolved" in entry ? entry.resolved : undefined,
			)
			.filter((resolved): resolved is string => typeof resolved === "string");
		expect(
			offenders,
			"package-lock.json must record no `resolved` URLs so it stays registry-neutral. " +
				"The repo .npmrc sets omit-lockfile-registry-resolved=true; " +
				"if resolved URLs reappeared, regenerate the lockfile with npm install.",
		).toEqual([]);
	});
});
