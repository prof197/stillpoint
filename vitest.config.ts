import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Examples, evals and the end-to-end tests import the library by its package name and
    // entry points, as a user would. Exact matches, so one entry can't shadow another.
    alias: [
      {
        find: /^stillpoint$/,
        replacement: fileURLToPath(new URL("./src/index.ts", import.meta.url)),
      },
      {
        find: /^stillpoint\/sqlite$/,
        replacement: fileURLToPath(new URL("./src/ledger/sqlite/index.ts", import.meta.url)),
      },
    ],
  },
  test: {
    setupFiles: ["test/setup.ts"],
    // The evals are their own project so CI can run them once, in their own job, rather than on
    // every Node line; npm run check still runs both.
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["{src,test,examples,scripts}/**/*.test.ts"] },
      },
      { extends: true, test: { name: "evals", include: ["evals/**/*.test.ts"] } },
    ],
  },
});
