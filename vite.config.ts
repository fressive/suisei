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
        // The CLI is a terminal program: writing to stdout is its job.
        files: ["packages/cli/**"],
        rules: {
          "no-console": "off",
        },
      },
      {
        files: ["**/*.test.ts", "**/*.spec.ts"],
        plugins: ["vitest"],
        rules: {
          "typescript/no-explicit-any": "off",
          "vitest/no-disabled-tests": "error",
          // Tests and scripts report their results on stdout.
          "no-console": "off",
        },
      },
      {
        // Standalone scripts (e2e verification) print their own report.
        files: ["**/*.script.ts"],
        rules: {
          "no-console": "off",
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
