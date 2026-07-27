import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Every test is mocked; no test may open a socket. A short timeout keeps a
    // stray real network call from hanging CI.
    testTimeout: 10_000,
    restoreMocks: true,
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "lcov"],
      reportsDirectory: "coverage",
      // Only the shipped library/server code. examples/ is documentation and
      // public/app.js is browser SPA code exercised by hand, so including
      // either would make the thresholds measure the wrong thing.
      include: ["src/**/*.ts"],
      // index.ts is a re-export barrel: it has no logic to cover, and its
      // statement count would otherwise dilute the real numbers.
      exclude: ["src/index.ts"],
      // Floors sit just under today's measured numbers, so this fails on a
      // regression rather than on an aspiration. Raise them as coverage grows;
      // never lower them to make a build green.
      thresholds: {
        statements: 80,
        branches: 78,
        functions: 84,
        lines: 80,
      },
    },
  },
});
