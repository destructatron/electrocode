import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.{ts,mjs}"],
    // Real-model and UI tests can take minutes.
    testTimeout: 300_000,
    hookTimeout: 180_000,
    // Model + UI tests share one small local inference server; run the files
    // one at a time so they don't hammer it in parallel.
    fileParallelism: false
  }
});
