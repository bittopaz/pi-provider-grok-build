import { tmpdir } from "node:os";
import { join } from "node:path";

// Every temp artifact this package writes lives under one pi-grok-build-
// prefix, so the family is greppable, cleanable as one glob, and a package
// rename changes the prefix in one place. A store directory dies with its
// isolate. The debug dumps and the trace file live until the system clears
// the temp directory, and nothing rotates them.
export const GROK_BUILD_TEMP_PREFIX = "pi-grok-build-";

// A fixed artifact directory under the OS temp directory, such as a debug dump.
export function grokBuildTempDir(name: string): string {
	return join(tmpdir(), `${GROK_BUILD_TEMP_PREFIX}${name}`);
}
