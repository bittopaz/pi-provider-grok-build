import { afterEach, describe, expect, it } from "vitest";
import { normalizeGrokBuildApiKey, resolveGrokBuildApiKey } from "../src/api-key.js";

const SAVED_ENV: Array<[string, string | undefined]> = [];

function setEnv(name: string, value: string | undefined): void {
	SAVED_ENV.push([name, process.env[name]]);
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

afterEach(() => {
	for (const [name, value] of SAVED_ENV.splice(0)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

describe("normalizeGrokBuildApiKey", () => {
	it("drops blank values, env-var stand-ins, and placeholder sentinels", () => {
		expect(normalizeGrokBuildApiKey(undefined)).toBeUndefined();
		expect(normalizeGrokBuildApiKey("  ")).toBeUndefined();
		expect(normalizeGrokBuildApiKey("GROK_BUILD_API_KEY")).toBeUndefined();
		expect(normalizeGrokBuildApiKey("$GROK_BUILD_API_KEY")).toBeUndefined();
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the literal unexpanded form is the input under test
		expect(normalizeGrokBuildApiKey("${GROK_BUILD_API_KEY}")).toBeUndefined();
		expect(
			normalizeGrokBuildApiKey("pi-provider-grok-build-grok-build-api-key-placeholder"),
		).toBeUndefined();
	});

	it("returns a trimmed key", () => {
		expect(normalizeGrokBuildApiKey("  grk_test  ")).toBe("grk_test");
	});
});

describe("resolveGrokBuildApiKey", () => {
	it("uses the GROK_BUILD_API_KEY env key when the argument is a placeholder", () => {
		setEnv("GROK_BUILD_API_KEY", "env-key");
		expect(resolveGrokBuildApiKey("pi-provider-grok-build-grok-build-api-key-placeholder")).toBe(
			"env-key",
		);
	});

	it("ignores the pre-rename CURSOR_API_KEY env key", () => {
		setEnv("GROK_BUILD_API_KEY", undefined);
		setEnv("CURSOR_API_KEY", "legacy-key");
		expect(resolveGrokBuildApiKey(undefined)).toBeUndefined();
	});

	it("returns undefined when no key is set", () => {
		setEnv("GROK_BUILD_API_KEY", undefined);
		setEnv("CURSOR_API_KEY", undefined);
		expect(resolveGrokBuildApiKey(undefined)).toBeUndefined();
	});
});
