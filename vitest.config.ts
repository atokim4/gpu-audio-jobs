import { join } from "node:path";
import { defineConfig } from "vitest/config";

/** PROJECT_DIR points the tests at a changed copy of the source; scripts/mutate.ts uses it. */
const project = process.env.PROJECT_DIR ?? import.meta.dirname;
export default defineConfig({
  resolve: { alias: { "#src": join(project, "src") } },
  test: { include: ["test/**/*.test.ts"], testTimeout: 40_000, hookTimeout: 60_000 },
  server: { fs: { strict: false } },
});
