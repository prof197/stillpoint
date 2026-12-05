import { describeEvals } from "./suite.ts";
import { fakeValidate } from "./toy/fake-validate.ts";

// The whole suite, over the toy and the fake, as it runs over the real examples. The toy's
// report lives beside it, apart from the real examples' reports in evals/coverage/.
await describeEvals({
  root: new URL("./toy/examples/", import.meta.url),
  validate: fakeValidate,
  coverageDir: new URL("./toy/report/", import.meta.url),
});
