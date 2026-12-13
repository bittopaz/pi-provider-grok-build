import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: [".agents/skills/verify-context-percentage/percentage.test.ts"],
		fileParallelism: false,
		maxWorkers: 1,
		// One full generated pass over every published window. The catalog grew
		// past the Vitest default of 5s; the pass needs the room.
		testTimeout: 180_000,
	},
});
