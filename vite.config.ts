import { defineConfig } from "vite-plus";

/**
 * Root workspace config.
 *
 * "vp test" runs from here and scans the whole repository, so the include
 * pattern has to exclude the developer documentation — the plugin templates
 * under "docs/skills/" are copy-me starters, not runnable tests.
 *
 * Package-level configs narrow the scope further for their own package.
 *
 * Note: a glob like "packages/&ast;/vite.config.ts" cannot appear in this
 * comment — the "&ast;/" would close the block comment early.
 */
export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "docs/**"],
    environment: "node",
  },
});
