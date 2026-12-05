import { validate } from "stillpoint";
import { describeEvals } from "./suite.ts";

// The check evals over every example: golden offers, break-one-field and the coverage reports.
await describeEvals({
  root: new URL("../examples/", import.meta.url),
  validate,
  coverageDir: new URL("./coverage/", import.meta.url),
});
