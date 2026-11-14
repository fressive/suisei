import { defineConfig } from "vite-plus";

export default defineConfig({
	lint: {
		plugins: ["typescript"],
		options: {
			typeAware: true,
			typeCheck: true,
		},
		rules: {
			"no-console": ["error", { allow: ["warn", "error"] }],
		},
		overrides: [
			{
				files: ["packages/web/**"],
				plugins: ["react"],
			},
			{
				files: ["packages/core/**", "packages/cli/**"],
				env: { node: true },
			},
			{
				files: ["**/*.test.ts", "**/*.spec.ts"],
				plugins: ["vitest"],
				rules: {
					"typescript/no-explicit-any": "off",
					"vitest/no-disabled-tests": "error",
				},
			},
		],
	},
	fmt: {
		singleQuote: false,
		semi: true,
		overrides: [
			{
				files: ["**/*.md"],
				options: { proseWrap: "always" },
			},
		],
	},
});
