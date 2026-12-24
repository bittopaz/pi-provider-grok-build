import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const unreleased = "## [Unreleased]";

function firstChangelogHeading(changelog: string): string | undefined {
	for (const line of changelog.split("\n")) {
		if (line.startsWith("## ")) return line.trim();
	}
	return undefined;
}

function changelogHeadingError(
	heading: string | undefined,
	tagsAtHead: readonly string[],
): string | undefined {
	if (heading === unreleased) return undefined;
	const version = /^## \[(\d+\.\d+\.\d+)\]/.exec(heading ?? "")?.[1];
	if (version && tagsAtHead.includes(`v${version}`)) return undefined;
	return "CHANGELOG.md must open with ## [Unreleased]. A shipped version heading is allowed only on that version's tag. Put new notes under ## [Unreleased], not under a version that already shipped.";
}

function tagsAtHead(): string[] {
	const ref = process.env.GITHUB_REF ?? "";
	const fromRef = ref.startsWith("refs/tags/") ? [ref.slice("refs/tags/".length)] : [];
	try {
		const listed = execFileSync("git", ["tag", "--points-at", "HEAD"], { encoding: "utf8" });
		const fromGit = listed
			.split("\n")
			.map((tag) => tag.trim())
			.filter((tag) => tag.length > 0);
		return [...fromRef, ...fromGit];
	} catch {
		return fromRef;
	}
}

describe("CHANGELOG.md", () => {
	it("rejects a shipped heading when this commit is not that tag", () => {
		expect(changelogHeadingError("## [0.0.5] - 2026-12-02", [])).toMatch(
			/must open with ## \[Unreleased\]/,
		);
	});

	it("allows a shipped heading on that version's tag", () => {
		expect(changelogHeadingError("## [0.0.5] - 2026-12-02", ["v0.0.5"])).toBeUndefined();
	});

	it("allows an Unreleased heading", () => {
		expect(changelogHeadingError(unreleased, [])).toBeUndefined();
	});

	it("opens with Unreleased on this commit", () => {
		const heading = firstChangelogHeading(readFileSync("CHANGELOG.md", "utf8"));
		const error = changelogHeadingError(heading, tagsAtHead());
		expect(error, error).toBeUndefined();
	});
});
