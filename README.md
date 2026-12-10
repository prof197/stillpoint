# stillpoint

stillpoint tells you when it's safe to stop reviewing an AI step, and keeps proving it.

An AI step that drafts a record, a letter or an action usually starts with a person reading
every run, and often stays that way, because nothing says when it's safe to stop. Schema
validation says an answer has the right shape, and evals say how often a model is right on a
test set; neither says when this step, as configured, can go unread. stillpoint wraps the step
in a contract: the fields a finished piece of work holds, each value citing where it came from,
and checks that run before anyone looks. Every run a person reviews becomes a labeled case, and
a step moves to auto only when a named person decides so on that evidence; after that, spot
checks keep measuring it, and each new version is judged on its own.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/methodology-dark.svg">
  <img src="docs/assets/methodology-light.svg" alt="Illustrative chart, not measured data. One AI step across eight versions, each marked as an execution change (improved prompt, more reasoning, smaller model) or a validation change (added check, added judgment question). Before promotion, at assist, a person reviews all output; after it, at auto, a person reviews only flagged output. Unflagged output requiring correction falls from about 12 percent to near zero before promotion. Output flagged for review rises when checks are added and falls with execution changes, ending under 20 percent.">
</picture>

- **Output flagged for review** (blue): output a person has to look at. At auto, it's the only
  output a person sees, apart from spot checks of clean output.
- **Unflagged output requiring correction** (orange): output that passed every check but still
  needed a fix. Every correction becomes a test case. A person promotes the step to auto once
  this has stayed near zero across enough runs.
- **Validation changes** add a check or a judgment question. They usually raise the blue line and
  lower the orange: what reviewers used to catch now gets flagged first.
- **Execution changes** improve the step itself. Each one is tested against the cases earlier
  reviews captured before it ships, so the blue line keeps falling after auto.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/model-cost-dark.svg">
  <img src="docs/assets/model-cost-light.svg" alt="Illustrative chart, not measured data. Model cost per run for the same AI step and versions as the chart above, compared with the first version. Cost holds at 1 times through the first prompt change and the added check, rises to about 1.6 times with more reasoning and about 1.9 times with an added judgment question, holds through promotion to auto and the next prompt change, then falls to about 0.7 times when a smaller model takes over.">
</picture>

Execution changes also move cost. More reasoning and an added judgment question cost more per run
while the step is being proven. After auto, a smaller model takes over only once it reproduces
the accepted answers on the captured cases.

_Both charts are illustrative, not measured data. The measured results are in
[outcomes](docs/outcomes.md)._

## What a check catches

<!-- exhibit:freight:start -->
An agent drafts an invoice from a purchase order. The PO is $5,000.00 and includes freight; the estimate quotes $300.00 of freight.

| Passed the schema, still wrong                  | Stopped by code                                                    | Fixed in review |
| ----------------------------------------------- | ------------------------------------------------------------------ | --------------- |
| Freight $300.00, total $4,800.00, citing the PO | `freight_already_in_po`, a flag: “The PO already includes freight” | Freight $0.00   |

A flag sends the run to a person instead of back to the agent. This is a [committed eval run](evals/agent/ledgers/invoice_from_po/run-20261206T190816228Z-024-anthropic-job-004-first.jsonl), where an automated reviewer holding the labeled right values stands in for the person; `npm run replay` judges it again with no key.
<!-- exhibit:freight:end -->

## Adding it to a step

Install it beside Zod; `better-sqlite3` holds the ledger. Nothing is on npm yet, so install
from the repository, which builds the package as it installs.

<!-- Once it's on npm: npm install stillpoint zod better-sqlite3 -->

```sh
npm install git+https://github.com/prof197/stillpoint.git zod better-sqlite3
```

A contract names the fields a finished piece of work holds and the checks code runs on them.
`run()` wraps the step you already have, here plain code that reads one lookup and cites it:

<!-- quickstart:start -->
```ts
import { createLoop, defineContract, defineFulfiller, derived, lookup, run } from "stillpoint";
import { SqliteLedger } from "stillpoint/sqlite";
import { z } from "zod";

// What the step reads, served as a lookup: every call is recorded, so a value can cite it.
const order = z.object({ chargedCents: z.number().int(), refundedCents: z.number().int() });
const getOrder = lookup({
  name: "get_order",
  description: "One order: what was charged, and what was refunded already.",
  input: z.object({ orderId: z.string() }),
  output: order,
  run: () => ({ chargedCents: 12000, refundedCents: 2000 }),
});

// The contract: what a finished refund holds, and a rule code checks before anyone looks.
export const refund = defineContract({
  name: "refund",
  version: 1,
  source: import.meta.url,
  description: "The amount to refund on one order.",
  input: z.object({ orderId: z.string() }),
  lookups: [getOrder],
  fields: { refundCents: derived(z.number().int().positive()) },
  checks: [
    {
      id: "not_more_than_left",
      severity: "blocker",
      covers: ["refundCents"],
      run: (v, context) => {
        const found = context.recorded("get_order").at(-1)?.result;
        const left = found === undefined ? 0 : found.chargedCents - found.refundedCents;
        return v.refundCents <= left ? [] : [{ path: "refundCents", message: `${left} is left` }];
      },
    },
  ],
});

// Your existing step, wrapped: a model call, plain code, anything async.
const refundStep = defineFulfiller({
  name: "refund_step",
  version: 1,
  source: import.meta.url,
  config: { model: "your-model" },
  fulfill: async ({ input, lookup }) => {
    const { sourceId, result } = await lookup("get_order", input);
    const { chargedCents, refundedCents } = order.parse(result);
    const values = { refundCents: chargedCents - refundedCents };
    return { values, citations: { refundCents: [{ source: sourceId }] } };
  },
});

// Run as a script, it fills one refund; `stillpoint serve` imports it for the contract alone.
if (import.meta.main) {
  const api = createLoop({ ledger: SqliteLedger.open("runs.db"), contracts: [refund] });
  const filled = await run(refund, { orderId: "order-001" }, refundStep, { api });
  console.log(filled.runId, filled.submit.result);
}
```
<!-- quickstart:end -->

Run it, and review the run it leaves. A new contract starts at assist, so a person settles every
run until a promotion case says otherwise; `review show` names the offer to approve.

```sh
node quickstart.ts                         # prints the run id, and "review"
npx stillpoint review show <run id> --db runs.db
npx stillpoint approve <run id> --offer <n> --by <your name> --db runs.db
```

To have an agent fill it instead, add `npx stillpoint serve quickstart.ts --db runs.db` to any
MCP client as a stdio server. [Using stillpoint](docs/usage.md) covers the rest.

## Where it fits

Anything that ends in something a person can judge: records such as invoice lines or CRM
updates, drafts that must get their facts right, gated actions such as payments, and a cheaper
model or plain code taking over once it reproduces accepted work. It fits poorly where there's
no deliverable, where volume is high and stakes are low, or where no person can say what right
is. [How it works](docs/how-it-works.md) is the longer read for deciding.

## Results

Each example contract's agent evals: ten inputs run through six models, a mid and a cheap tier
from each of three providers, every run scored from the offer it was reviewed on.
`npm run replay` rebuilds the table from the committed ledgers with no key.

<!-- agent-evals:start -->
| Contract             | Provider  | Model                               | Unflagged output requiring correction | Caught | False alarm | Good | Nothing scored | Unfinished | Runs | Cost (USD) |
| -------------------- | --------- | ----------------------------------- | ------------------------------------: | -----: | ----------: | ---: | -------------: | ---------: | ---: | ---------: |
| donor_thank_you@1    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| donor_thank_you@1    | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.40 |
| donor_thank_you@1    | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.07 |
| donor_thank_you@2    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| donor_thank_you@2    | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           0 |   19 |              0 |          1 |   20 |       0.68 |
| donor_thank_you@2    | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.08 |
| expense_split        | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| expense_split        | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.51 |
| expense_split        | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      0 |           1 |   19 |              0 |          0 |   20 |       0.06 |
| invoice_from_po@1    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      1 |           4 |    9 |              6 |          0 |   20 |       0.20 |
| invoice_from_po@1    | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           2 |    5 |              3 |         10 |   20 |       0.19 |
| invoice_from_po@1    | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      1 |           4 |    9 |              6 |          0 |   20 |       0.10 |
| invoice_from_po@2    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.20 |
| invoice_from_po@2    | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.61 |
| invoice_from_po@2    | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.12 |
| meeting_action_items | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      2 |           5 |   13 |              0 |          0 |   20 |       0.21 |
| meeting_action_items | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           6 |   14 |              0 |          0 |   20 |       0.69 |
| meeting_action_items | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      0 |           6 |   14 |              0 |          0 |   20 |       0.13 |
| **Total**            |           |                                     |                                     0 |      4 |          40 |  290 |             15 |         11 |  360 |       4.67 |

A full run of each contract's latest version, 240 runs in 263 attempts, cost $3.57 at the list prices it used, under the $40.00 spend cap. With the 120 runs of earlier versions, the table's 360 runs in 393 attempts cost $4.67.
<!-- agent-evals:end -->

Read from the same ledgers by `npm run evidence`:

<!-- outcomes-headline:start -->
- **Unflagged output requiring correction:** 0 of 291 clean runs, judged against labeled right values across 35 populations of live eval runs ([why that isn't enough to promote any of them](docs/outcomes.md#promotion-cases-on-the-eval-ledgers)).
- **Output flagged for review:** 58 of 349 finished runs, each with a finding that sends it to a person even at auto ([per population](docs/outcomes.md#the-two-numbers-on-the-eval-data)).
- **Passed the schema, still wrong:** 18 first offers, of which the checks beyond the schema stopped 18 ([the gate comparison](docs/outcomes.md#the-gate-comparison-against-its-bar)).
<!-- outcomes-headline:end -->

## Status and limits

<!-- status:start -->
Version 0.6.1, a reference implementation: it works and is tested, but comes with no promise of support, and nothing is published to npm yet.
<!-- status:end -->

The examples run on synthetic inputs, and none has enough runs to be promoted yet, because the
bar is set high on purpose; [outcomes](docs/outcomes.md) has the details. Claude Code and Gemini
CLI have filled a contract end to end; other MCP clients speak the same protocol but haven't
been tried. A reviewer's name is taken on trust, so an agent with a shell and the ledger could
approve its own work: [keep that boundary outside stillpoint](docs/usage.md#reviewing).

## Docs

- [How it works](docs/how-it-works.md): the loop, the two numbers, and where it fits.
- [Using stillpoint](docs/usage.md): the API and the commands.
- [DESIGN.md](DESIGN.md): why each piece is built as it is, and what's out of scope.
- [Outcomes](docs/outcomes.md): the measured results, with their caveats.
- [The evidence page](docs/evidence/index.html): every population's case and runs, to open
  from a clone, since GitHub shows a page's source.
- [The roadmap](docs/roadmap.md): each milestone's acceptance boxes, with their evidence.

## Development

```sh
npm ci          # also builds dist/, as a git install does
npm run check   # strict tsc, Biome, fingerprints, unit, end-to-end, package and eval tests
```

In the repository, the `source` export condition (`node --conditions=source`) loads the
TypeScript under `src/`, as the `npm run stillpoint` script does; everywhere else, the package
loads the JavaScript built into `dist/`.

Node 24.11 or later. See [CLAUDE.md](CLAUDE.md) for the
layout and conventions.

## License

[MIT](LICENSE)
