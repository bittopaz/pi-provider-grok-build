import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: [".agents/skills/verify-context-percentage/percentage.test.ts"],
		fileParallelism: false,
		maxWorkers: 1,
	},
});
