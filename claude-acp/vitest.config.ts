import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    watch: false,
    globals: true,
    environment: "node",
    include: ["test/**/*.{test,spec}.ts", "src/**/*.{test,spec}.ts"],
    // The stdio smoke test spawns a real subprocess (node running the agent
    // source); give it headroom over the 5s default.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      // Coverage targets the shipped product code (src), not the test harness.
      // `all` forces every src file into the report even if a stage hasn't
      // exercised it yet. index.ts is a thin I/O shell that only runs in the
      // spawned subprocess, so v8 in-process coverage cannot see it; it is
      // validated end-to-end by the stdio smoke test instead.
      all: true,
      include: ["src/**/*.ts"],
      exclude: ["src/index.ts", "test/**", "**/*.test.ts", "**/*.spec.ts"],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },
});
