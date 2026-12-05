import { describeEvals } from "./suite.ts";
import { fakeValidate } from "./toy/fake-validate.ts";

// The whole suite, over the toy and the fake, as it runs over the real examples.
await describeEvals({
  root: new URL("./toy/examples/", import.meta.url),
  validate: fakeValidate,
});
