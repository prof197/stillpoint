import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Examples and evals import the library by its package name, as a user would.
    alias: { stillpoint: fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
  },
  test: {
    include: ["{src,test,examples,evals,scripts}/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
  },
});
