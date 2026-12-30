import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  // Same alias as electron.vite.config.ts, so unit tests can import the
  // electron-free src modules directly (they use @shared/*.js imports).
  resolve: {
    alias: { "@shared": resolve(root, "src/shared") }
  },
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