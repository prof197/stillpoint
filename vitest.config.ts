import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Examples and evals import the library by its package name, as a user would.
    alias: { stillpoint: fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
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
