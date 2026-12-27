import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const unreleased = "## [Unreleased]";
const repo = "bittopaz/pi-provider-grok-build";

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

// The format pi keeps in packages/coding-agent/CHANGELOG.md: version headings
// "## [major.minor.patch] - YYYY-MM-DD", sections in a fixed order, entries
// led by their section's verb, and issue or PR references as full links.

const sectionOrder: readonly string[] = [
	"New Features",
	"Breaking Changes",
	"Added",
	"Changed",
	"Fixed",
	"Removed",
];

const sectionVerbs: Record<string, string> = {
	Added: "Added",
	Fixed: "Fixed",
	Removed: "Removed",
};

const releasedHeading = /^\[(\d+)\.(\d+)\.(\d+)\] - (\d{4})-(\d{2})-(\d{2})$/;

type ParsedSection = { name: string; entries: string[] };
type ParsedBlock = {
	label: string;
	version: readonly [number, number, number] | undefined;
	sections: ParsedSection[];
};

function validDate(year: number, month: number, day: number): boolean {
	if (month < 1 || month > 12 || day < 1) return false;
	const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
	const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	return day <= daysInMonth[month - 1];
}

function entryLeadError(section: string, entry: string): string | undefined {
	if (section === "New Features") {
		return /^\*\*\[[^\]]+\]\([^)]+\):\*\* /.test(entry)
			? undefined
			: 'New Features entries must open with a bold doc link, as in "- **[Name](docs.md#anchor):** description"';
	}
	const verb = sectionVerbs[section];
	if (verb !== undefined && !entry.startsWith(verb)) {
		return `${section} entries must start with "${verb}"`;
	}
	return undefined;
}

function entryReferenceError(entry: string): string | undefined {
	for (const match of entry.matchAll(/#(\d+)/g)) {
		const number = match[1];
		const fromLinkStart = entry.slice(Math.max(0, (match.index ?? 0) - 1));
		const linked = new RegExp(
			`^\\[#${number}\\]\\(https://github\\.com/${repo}/(?:issues|pull)/${number}\\)`,
		).test(fromLinkStart);
		if (!linked) {
			return `issue and PR references must be links, as in "[#${number}](https://github.com/${repo}/issues/${number})"`;
		}
	}
	return undefined;
}

function compareVersions(
	a: readonly [number, number, number],
	b: readonly [number, number, number],
): number {
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function changelogFormatErrors(changelog: string): string[] {
	const errors: string[] = [];
	const lines = changelog.split("\n");
	for (const [i, line] of lines.entries()) {
		if (!line.startsWith("#")) continue;
		const where = `line ${i + 1}: `;
		if (i > 0 && lines[i - 1].trim() !== "") {
			errors.push(`${where}heading "${line}" must be preceded by a blank line`);
		}
		if (i + 1 < lines.length && lines[i + 1].trim() !== "") {
			errors.push(`${where}heading "${line}" must be followed by a blank line`);
		}
	}
	const blocks: ParsedBlock[] = [];
	let block: ParsedBlock | undefined;
	let section: ParsedSection | undefined;

	for (const [i, line] of lines.entries()) {
		const where = `line ${i + 1}: `;
		if (line.startsWith("## ")) {
			const label = line.slice(3).trim();
			const match = releasedHeading.exec(label);
			block = {
				label,
				version: match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined,
				sections: [],
			};
			blocks.push(block);
			section = undefined;
			if (label !== "[Unreleased]") {
				if (!match) {
					errors.push(
						`${where}"## ${label}" must be "## [Unreleased]" or "## [major.minor.patch] - YYYY-MM-DD"`,
					);
				} else if (!validDate(Number(match[4]), Number(match[5]), Number(match[6]))) {
					errors.push(`${where}"## ${label}" names a date that does not exist`);
				}
			}
			continue;
		}
		if (line.startsWith("### ")) {
			if (!block) {
				errors.push(`${where}"${line}" appears before any version heading`);
				continue;
			}
			section = { name: line.slice(4).trim(), entries: [] };
			block.sections.push(section);
			continue;
		}
		if (line.startsWith("#")) {
			if (line !== "# Changelog") {
				errors.push(`${where}only the "# Changelog" heading is allowed, got "${line}"`);
			}
			continue;
		}
		if (line.trim() === "") continue;
		if (section) {
			if (line.startsWith("- ")) {
				section.entries.push(line.slice(2));
			} else {
				errors.push(`${where}entries under "### ${section.name}" must be "- " bullets`);
			}
		} else if (block) {
			errors.push(
				`${where}content under "## ${block.label}" must sit inside a "### Section" heading`,
			);
		}
	}

	for (const [index, current] of blocks.entries()) {
		if (current.label === "[Unreleased]" && index > 0) {
			errors.push('"## [Unreleased]" must be the first version heading');
		}
		const seen = new Set<string>();
		let highest = -1;
		for (const sect of current.sections) {
			const order = sectionOrder.indexOf(sect.name);
			if (order === -1) {
				errors.push(
					`"## ${current.label}": unknown section "### ${sect.name}"; expected one of ${sectionOrder.join(", ")}`,
				);
				continue;
			}
			if (seen.has(sect.name)) {
				errors.push(`"## ${current.label}": duplicate section "### ${sect.name}"`);
			}
			seen.add(sect.name);
			if (order < highest) {
				errors.push(
					`"## ${current.label}": "### ${sect.name}" comes after "### ${sectionOrder[highest]}"; the section order is ${sectionOrder.join(", ")}`,
				);
			}
			highest = Math.max(highest, order);
			if (sect.entries.length === 0) {
				errors.push(`"## ${current.label}": "### ${sect.name}" has no entries`);
			}
			for (const entry of sect.entries) {
				const lead = entryLeadError(sect.name, entry);
				if (lead) errors.push(`"## ${current.label}" > "### ${sect.name}": ${lead}`);
				const reference = entryReferenceError(entry);
				if (reference) {
					errors.push(`"## ${current.label}" > "### ${sect.name}": ${reference}`);
				}
			}
		}
	}

	const released = blocks.filter(
		(b): b is ParsedBlock & { version: readonly [number, number, number] } =>
			b.version !== undefined,
	);
	for (let i = 1; i < released.length; i++) {
		if (compareVersions(released[i].version, released[i - 1].version) >= 0) {
			errors.push(
				`"## ${released[i].label}": versions must descend; ${released[i].label} does not come after ${released[i - 1].label}`,
			);
		}
	}

	return errors;
}

describe("changelog format", () => {
	const wellFormed = [
		"# Changelog",
		"",
		"## [Unreleased]",
		"",
		"### Added",
		"",
		"- Added a setting.",
		"",
		"## [1.0.0] - 2026-01-01",
		"",
		"### New Features",
		"",
		"- **[Thing](docs/thing.md):** does stuff. ([#1](https://github.com/bittopaz/pi-provider-grok-build/issues/1))",
		"",
		"### Changed",
		"",
		"- The setting now defaults to on.",
		"",
		"### Fixed",
		"",
		"- Fixed a bug.",
		"",
	].join("\n");

	it("accepts a changelog that follows the format", () => {
		expect(changelogFormatErrors(wellFormed)).toEqual([]);
	});

	it("flags a duplicate section in one version", () => {
		const duplicated = wellFormed.replace(
			"### Fixed",
			"### Changed\n\n- The default is off.\n\n### Fixed",
		);
		expect(changelogFormatErrors(duplicated).join("\n")).toMatch(/duplicate section "### Changed"/);
	});

	it("flags sections outside the canonical order", () => {
		const outOfOrder = [
			"# Changelog",
			"",
			"## [1.0.0] - 2026-01-01",
			"",
			"### Fixed",
			"",
			"- Fixed a bug.",
			"",
			"### Changed",
			"",
			"- The bug is gone.",
			"",
		].join("\n");
		expect(changelogFormatErrors(outOfOrder).join("\n")).toMatch(
			/"### Changed" comes after "### Fixed"/,
		);
	});

	it("flags unknown section names", () => {
		const unknown = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Deprecated",
			"",
			"- Deprecated a thing.",
			"",
		].join("\n");
		expect(changelogFormatErrors(unknown).join("\n")).toMatch(/unknown section "### Deprecated"/);
	});

	it("flags a malformed version heading and a date that does not exist", () => {
		const malformed = "# Changelog\n\n## [1.0] - 2026-01-01\n\n### Fixed\n\n- Fixed a bug.\n";
		expect(changelogFormatErrors(malformed).join("\n")).toMatch(
			/must be "## \[Unreleased\]" or "## \[major/,
		);
		const impossible = "# Changelog\n\n## [1.0.0] - 2026-02-30\n\n### Fixed\n\n- Fixed a bug.\n";
		expect(changelogFormatErrors(impossible).join("\n")).toMatch(/date that does not exist/);
	});

	it("flags versions that do not descend", () => {
		const ascending = [
			"# Changelog",
			"",
			"## [1.0.0] - 2026-01-01",
			"",
			"### Fixed",
			"",
			"- Fixed a bug.",
			"",
			"## [1.0.1] - 2026-01-02",
			"",
			"### Fixed",
			"",
			"- Fixed another bug.",
			"",
		].join("\n");
		expect(changelogFormatErrors(ascending).join("\n")).toMatch(/versions must descend/);
	});

	it("flags entry lead verbs that drift from their section", () => {
		const drifted = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- New setting added.",
			"",
			"### Fixed",
			"",
			"- Removed the clip.",
			"",
			"### New Features",
			"",
			"- **Thing**: does stuff.",
			"",
		].join("\n");
		const errors = changelogFormatErrors(drifted).join("\n");
		expect(errors).toMatch(/Added entries must start with "Added"/);
		expect(errors).toMatch(/Fixed entries must start with "Fixed"/);
		expect(errors).toMatch(/New Features entries must open with a bold doc link/);
	});

	it("flags bare issue references", () => {
		const bare = "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Fixed a bug reported in #12.\n";
		expect(changelogFormatErrors(bare).join("\n")).toMatch(/issue and PR references must be links/);
	});

	it("flags content outside a section and non-bullet lines", () => {
		const stray = "# Changelog\n\n## [Unreleased]\n\nA note.\n\n### Added\n\nAdded a thing.\n";
		const errors = changelogFormatErrors(stray).join("\n");
		expect(errors).toMatch(/must sit inside a "### Section" heading/);
		expect(errors).toMatch(/must be "- " bullets/);
	});

	it("flags an empty section and a second Unreleased", () => {
		const empty =
			"# Changelog\n\n## [Unreleased]\n\n### Added\n\n## [1.0.0] - 2026-01-01\n\n### Fixed\n\n- Fixed a bug.\n";
		expect(changelogFormatErrors(empty).join("\n")).toMatch(/"### Added" has no entries/);
		const twice =
			"# Changelog\n\n## [1.0.0] - 2026-01-01\n\n### Fixed\n\n- Fixed a bug.\n\n## [Unreleased]\n\n### Added\n\n- Added a thing.\n";
		expect(changelogFormatErrors(twice).join("\n")).toMatch(
			/"## \[Unreleased\]" must be the first/,
		);
	});

	it("flags headings not surrounded by blank lines", () => {
		const cramped = "# Changelog\n## [Unreleased]\n### Added\n- Added a thing.\n";
		const errors = changelogFormatErrors(cramped).join("\n");
		expect(errors).toMatch(/"### Added" must be preceded by a blank line/);
		expect(errors).toMatch(/"### Added" must be followed by a blank line/);
	});

	it("follows the format", () => {
		const errors = changelogFormatErrors(readFileSync("CHANGELOG.md", "utf8"));
		expect(errors, errors.join("\n")).toEqual([]);
	});
});
