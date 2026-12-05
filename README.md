# stillpoint

Contracts for agent work. A contract declares what a finished piece of work must contain and how
code checks it: its fields, each a Zod schema; its checks, each a blocker, a flag or info and
each naming the fields it covers; and the lookups it serves. An agent fills the contract and
code checks every offer it makes. A person settles what the checks can't, and every review
becomes an eval case.

The goal is convergence: people stop changing the output, field by field. Where a field can be
checked, that means wrong-but-valid values go to zero; where it can't, that means corrections
stop.

## Status

stillpoint is being built in six milestones ([roadmap](docs/roadmap.md)). This is the first:
contracts, validation, four example contracts and the check evals that prove their checks. The
MCP server, the run wrapper, the ledger and review come next. Nothing is published to npm yet.

## Quickstart

The donor thank-you letter ([`examples/donor-letter/`](examples/donor-letter/)) asks an agent
to look up a gift, copy its facts and write a letter. Its checks require the letter to name the
donor and the amount and, for a gift of $250 or more, to say what the donor received in return.
Here one lookup is recorded by hand and two offers are checked:

```ts
import { coverage, type Offer, offerJsonSchema, type RunContext, validate } from "stillpoint";
import { contract } from "./contract.ts";
import { findGift } from "./lookups.ts";

// An MCP server records each lookup an agent calls; here one is recorded by hand.
const args = { giftId: "gift-001" };
const run: RunContext = {
  input: args,
  startedAt: "2026-08-01T09:00:00Z",
  sources: [{ id: "gift", kind: "lookup", lookup: "find_gift", args, content: findGift.run(args) }],
};

const cite = (at?: string) => [at === undefined ? { source: "gift" } : { source: "gift", at }];
const letter = "Dear Alpha Sample,\n\nThank you for your gift of $500.00 to the Example Fund.";

// The agent's first offer: a $500.00 gift, but no goods-or-services statement.
const first: Offer = {
  values: {
    donorName: "Alpha Sample",
    giftCents: 50000,
    giftDate: "2026-03-14",
    goodsCents: 0,
    letter,
  },
  citations: {
    donorName: cite("donorName"),
    giftCents: cite("giftCents"),
    giftDate: cite("giftDate"),
    goodsCents: cite("received"),
    letter: cite(),
  },
};
export const firstTry = validate(contract, first, run);

// The findings say what to fix, and the second offer fixes it.
const second: Offer = {
  ...first,
  values: { ...first.values, letter: `${letter} You received no goods or services in return.` },
};
export const secondTry = validate(contract, second, run);

// What the agent's offer tool accepts, and which fields no check covers.
export const toolSchema = offerJsonSchema(contract);
export const { unchecked } = coverage(contract);
```

The first offer is `invalid`, with one finding:

```ts
{
  checkId: "goods_or_services_statement",
  checkKind: "contract",
  severity: "blocker",
  path: ["letter", "goodsCents"],
  message: "Say that the donor received no goods or services for the gift.",
}
```

The second is `valid` with no findings. Every finding names its check and that check's kind, so
an agent knows what to fix and the record shows which rule fired. `toolSchema` is the JSON
Schema of the agent's `offer` tool, generated from the same Zod fields the checks are typed
against. `unchecked` is empty: every field here is covered by some check, though only a person
can judge whether the letter's tone suits the donor. The file is
[`examples/donor-letter/quickstart.ts`](examples/donor-letter/quickstart.ts), and its test pins
both results.

## Writing a contract

```ts
const contract = defineContract({
  name: "donor_thank_you",
  version: 1,
  source: import.meta.url,
  description: "A thank-you letter for one gift, ready to send.",
  input: z.object({ giftId: z.string() }),
  lookups: [findGift],
  fields: {
    donorName: extracted(z.string()), // copied from a source
    giftCents: extracted(z.number().int().positive()),
    letter: derived(z.string()), // written by the agent from sources
  },
  checks: [
    {
      id: "names_donor",
      severity: "blocker",
      covers: ["letter", "donorName"],
      run: (v) =>
        v.letter.includes(v.donorName) ? [] : [{ path: "letter", message: "Name the donor" }],
    },
  ],
});
```

- **Fields** are **extracted** (copied from a source) or **derived** (written from sources).
  A `list` field gives each part of its items its own kind, such as invoice lines with extracted
  quantities. Each field's Zod schema types the values in every check, parses offers at runtime,
  and becomes the offer tool's JSON Schema.
- **Checks** are plain objects. `covers` is typed against the field names, and only a blocker
  can `gate`, stopping the checks after it. `run` reads the offer's values and its context: the
  run's input, the lookups recorded in this run, and the run's start time. It never reads the
  clock or live data, so replaying a run gives the same findings.
- **Lookups** declare Zod arguments and a Zod result. Every call is recorded as a source that
  values can cite.
- **`source`** is the defining module's URL, `import.meta.url`. Nothing reads it while runs are
  filled: a run records the contract's name and `version`. `stillpoint check <modules...>` holds
  each version to a fingerprint in `stillpoint.lock.json`, and fails when the code changed but
  `version` didn't. The fingerprint covers the contract's module and every module it reaches by
  relative import, as syntax trees, so formatting and comments don't move it. An import of a
  package, a workspace package or a Node builtin stops at the name: only the specifier is
  hashed, never the package's code or version, which your package lockfile pins. Data read at
  run time, such as a JSON file loaded with `fs`, is outside the fingerprint. An import the
  check can't follow, such as a path alias or a computed `import()`, fails it.

Validation runs in fixed stages:

1. **Schema.** Each field present is parsed. Any issue blocks and stops validation; a field left
   out makes the offer incomplete.
2. **Built-in checks** on the fields present. Every citation names a source recorded in this
   run. An extracted value cites the field it was copied from (with `at`, unless the source is a
   single string) and equals it, or, when the field is text, appears in it as whole words or
   numbers, with nothing normalized: `3` isn't found in "13 bolts", nor `Ann` in "Annual". An
   empty value is refused. A derived value with no citation raises a flag, so an unsourced value
   always reaches a person.
3. **Contract checks**, on complete offers only, in the order written, until a gate fires.

The outcome is `invalid` on any blocker, otherwise `incomplete` if a field is missing, otherwise
`valid`. Fields no check covers come back as `unchecked`.

## Examples

Four contracts, from fully checkable to mostly judgment. Each README names the rules its contract
implements and nothing more; the examples illustrate the library and don't cover their domains.

| Example                                            | Checks can see                                                              | No check can see                     |
| -------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------ |
| [Group expense split](examples/expense-split/)     | Every value: balances and transfers follow from the receipts                | Nothing                              |
| [Donor thank-you letter](examples/donor-letter/)   | The donor, the amount, and the goods-or-services statement                  | Whether the tone suits the donor     |
| [Invoice from a purchase order](examples/invoice/) | Lines against the estimate, the subtotal and total, billing within the PO   | Whether this is the moment to bill   |
| [Meeting action items](examples/meeting-actions/)  | Owners attended, due dates follow the meeting, quotes are in the transcript | Whether every action item was caught |

## Evals

`npm run evals` runs the check evals over every example, with no model and no network:

- **Golden offers.** Each example has hand-written offers with the exact findings, outcome and
  route each must get, covering offers that settle, block and go to review.
- **Break-one-field.** For every check, fast-check changes one field of a golden offer at a time,
  within its schema. Some change to each field the check covers must make it fire, and no
  change to a field it doesn't cover may. This proves each `covers` claim in both directions.
- **Coverage reports.** [`evals/coverage/`](evals/coverage/) holds each contract's fields by
  checks as proven, and its unchecked fields. The offer tool's JSON Schema for each example is in
  [`evals/schemas/`](evals/schemas/). CI fails if either drifts from its committed copy.

## Development

```sh
npm ci
npm run check   # strict tsc, Biome, contract fingerprints, unit tests and evals
```

Node 22.18 or later on the 22 line, or 24.11 or later. See [CLAUDE.md](CLAUDE.md) for the
layout and conventions.

## License

[MIT](LICENSE)
