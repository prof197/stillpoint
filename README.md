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

stillpoint is being built in six milestones ([roadmap](docs/roadmap.md)). The first two are
here: contracts and validation, four example contracts with the check evals that prove their
checks, the MCP tools and a server, the run wrapper, the ledger, and review from the CLI or a
library API. Every run waits for a person for now; stats, generated evals and promotion come
next. [DESIGN.md](DESIGN.md) explains the design. Nothing is published to npm yet: install from
the repository, which builds the package as it installs. `better-sqlite3` is an optional peer
dependency, needed only for the SQLite ledger (`stillpoint/sqlite`) and the CLI commands that
record or review runs.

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
  `version` didn't. An earlier version may stay exported beside the latest, frozen at the
  fingerprint it was replaced with, so its runs can be judged again by the same code. The fingerprint covers the contract's module and every module it reaches by
  relative import, as syntax trees, so formatting and comments don't move it. An import of a
  package, a workspace package or a Node builtin stops at the name: only the specifier is
  hashed, never the package's code or version, which your package lockfile pins. Data read at
  run time, such as a JSON file loaded with `fs`, is outside the fingerprint. An import the
  check can't follow, such as a path alias or a computed `import()`, fails it. A fulfiller's
  fingerprint is taken the same way, but stops at any module that defines a contract, since that
  contract carries its own version, and skips type-only imports, which load nothing at run time.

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

## Filling a contract

### Over MCP

`stillpoint serve` hosts contracts over stdio and records every run in a SQLite ledger. From a
clone, after `npm ci`:

```sh
npm run stillpoint -- serve examples/expense-split/contract.ts --db runs.db --label trial
```

An MCP client starts it as a command. In a client's JSON configuration, with your clone's path:

```json
{
  "mcpServers": {
    "stillpoint": {
      "command": "node",
      "args": [
        "--conditions=source",
        "--experimental-strip-types",
        "/path/to/stillpoint/src/cli/main.ts",
        "serve",
        "/path/to/stillpoint/examples/expense-split/contract.ts",
        "--db",
        "/path/to/runs.db",
        "--label",
        "trial"
      ]
    }
  }
}
```

Claude Code has been tried by hand: it filled the expense split end to end, and a person
settled the run from the CLI ([transcript](docs/trials/claude-code-expense-split.md)). Other MCP
clients speak the same protocol but haven't been tried yet.

Each contract gets five kinds of tool, named `<contract>__<tool>` so one server can host several:
`start_run`, one per lookup, `offer`, `submit` and `get_run`. Offers add up into one draft, and
`submit` decides: **blocked** on any blocker, or a missing field submitted `complete`; **review**
on a flag, an `as_is` submit, or a population still at assist; **settled** otherwise. The third
blocked submit suspends the run and sends it to review. Every population starts at assist, so
for now every run waits for a person. A run records the client's name and version from the MCP
handshake and the server's label, and groups with runs from the same client major version and
label.

### In your own MCP server

`mountContractTools` adds the contract tools to any `McpServer` from the MCP TypeScript SDK,
beside the server's own tools. Here they're served over Streamable HTTP with the SDK's
web-standard transport, so any HTTP framework that speaks `Request` and `Response` can route to
it. Each session gets its own server, because the tools record the client its handshake names:

```ts
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { type AnyContract, type MountOptions, mountContractTools, type RunApi } from "stillpoint";

/**
 * An app's own MCP server, with the contract tools mounted beside its tools, served over
 * Streamable HTTP. It answers web-standard Requests, so any HTTP framework can route to it.
 */
export function hostContractTools(
  api: RunApi,
  contracts: readonly AnyContract[],
  options: MountOptions = {},
): (request: Request) => Promise<Response> {
  // One server per session: the contract tools record the client that each session's handshake
  // names, so sessions can't share one.
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();

  function serverForSession(): McpServer {
    const server = new McpServer({ name: "host-app", version: "1.0.0" });
    server.registerTool("app_status", { description: "The app's own tool." }, () => ({
      content: [{ type: "text", text: "ok" }],
    }));
    mountContractTools(server, api, contracts, options);
    return server;
  }

  return async (request) => {
    const sessionId = request.headers.get("mcp-session-id");
    if (sessionId !== null) {
      const transport = sessions.get(sessionId);
      return transport?.handleRequest(request) ?? new Response("No such session", { status: 404 });
    }
    // A request without a session must initialize one; the transport refuses anything else.
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
      },
    });
    await serverForSession().connect(transport);
    return transport.handleRequest(request);
  };
}
```

`api` is the run API, from `createLoop({ ledger, contracts, now, newRunId })`, over
`SqliteLedger` from `stillpoint/sqlite` or any other `Ledger`. The file is
[`test/e2e/http-host.ts`](test/e2e/http-host.ts), and the end-to-end tests fill a run through
it.

### From your own code

The run wrapper fills a contract from a fulfiller: your function, with a name, a version and its
configuration (model, prompt, tools), so runs from different configurations never pool. stillpoint
never calls a model itself. `run` offers each attempt and submits it; when a submit is blocked,
it feeds the findings back for another attempt, until the run settles, waits for review or
reaches its limit. The expense split needs no model at all, since its receipts determine every
value:

```ts
import { createLoop, defineFulfiller, type FulfillContext, MemoryLedger, run } from "stillpoint";
import { contract } from "./contract.ts";
import { tripSchema } from "./data.ts";
import { expectedBalances } from "./split.ts";

// Plain code fills the expense split, with no model: the receipts determine every value.
export const splitter = defineFulfiller({
  name: "plain_splitter",
  version: 1,
  source: import.meta.url,
  config: { transfers: "largest debtor pays largest creditor" },
  fulfill: async ({ input, lookup }: FulfillContext<{ tripId: string }>) => {
    const { sourceId, result } = await lookup("get_expenses", { tripId: input.tripId });
    const balances = expectedBalances(tripSchema.parse(result));
    const cite = [{ source: sourceId }];
    return {
      values: { balances, transfers: settleUp(balances) },
      citations: { balances: cite, transfers: cite },
    };
  },
});

/** Fills one trip's split and has a person approve it, as every run waits for one at first. */
export async function splitTrip(tripId: string) {
  const api = createLoop({
    ledger: new MemoryLedger(),
    contracts: [contract],
    now: () => "2026-06-01T09:00:00Z",
    newRunId: () => `run-${tripId}`,
  });
  const filled = await run(contract, { tripId }, splitter, { api });
  const offerSeq = filled.attempts.at(-1)?.offerResult.offerSeq ?? 0;
  const approved = await api.approve(filled.runId, { by: "reviewer-one", offerSeq });
  return { submitted: filled.submit, approved };
}

/** At most one transfer fewer than the people with a balance: each one settles someone. */
function settleUp(balances: Readonly<Record<string, number>>) {
  const left = Object.entries(balances).filter(([, cents]) => cents !== 0);
  // A type, not the Transfer interface: offer values must be JSON, and an interface could be
  // extended with anything.
  const transfers: { from: string; to: string; cents: number }[] = [];
  for (;;) {
    left.sort(([, a], [, b]) => a - b);
    const debtor = left[0];
    const creditor = left.at(-1);
    if (debtor === undefined || creditor === undefined || debtor[1] >= 0) return transfers;
    const cents = Math.min(-debtor[1], creditor[1]);
    transfers.push({ from: debtor[0], to: creditor[0], cents });
    debtor[1] += cents;
    creditor[1] -= cents;
    for (let i = left.length - 1; i >= 0; i--) if (left[i]?.[1] === 0) left.splice(i, 1);
  }
}
```

The file is [`examples/expense-split/fulfiller.ts`](examples/expense-split/fulfiller.ts), and its
test fills two trips.

## Reviewing

Every decision names a person, and each review is kept as a labeled case: the run's input, every
lookup and what it returned, the agent's values, the values the person accepted, and what changed.

```sh
npm run stillpoint -- review list --db runs.db          # runs waiting, by population, with why
npm run stillpoint -- review show <run> --db runs.db    # values, findings, the source behind each value
npm run stillpoint -- approve <run> --offer <n> --by <name> --db runs.db
npm run stillpoint -- correct <run> <field>=<value> --by <name> --contracts <module> --db runs.db
npm run stillpoint -- reject <run> --reason "<why>" --by <name> --db runs.db
```

An approval names the offer the person saw, so a newer offer needs a new review, and it records a
verdict, right or wrong, on each flag it clears (`--verdict check=right`). A correction is stored
as the person's own offer and validated like the agent's: an extracted value needs a citation
(`--cite donorName=find_gift-1@donorName`), and each change can carry a note. A correction settles the
run when nothing blocks it, or with `--override <reason>` despite a blocker, and the override is
recorded. A reject closes the run unsettled. The CLI is a thin layer over the same review API in
the library (`waiting`, `show`, `approve`, `correct`, `reject`), so an app can show its own queue.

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

## Outcomes

What's measured so far, with no model; agent evals, which call models, come next.

- **Golden offers.** 82 hand-written offers across the four examples, each held to its exact
  findings, outcome and route: 24 for the donor letter, 16 for the expense split, 20 for the
  invoice and 22 for the meeting actions. Each example's offers settle, go to review and block.
  The counts are in each contract's coverage report under [`evals/coverage/`](evals/coverage/),
  which `npx vitest run evals` checks.
- **Proven coverage.** Break-one-field proves every `covers` claim on all four examples, and the
  same reports list the fields no check covers: none, on any of the four.
- **Scripted outcomes.** `npx vitest run test/e2e` drives the real server over stdio with a
  scripted MCP client, one server hosting all four examples. It replays every golden offer and
  gets the route it should at assist: blocked, review, or review for a person who then approves
  it and settles the run. It also exhausts a run on each example, reviews runs with the CLI on
  the ledger the server wrote, fills each example through the run wrapper with scripted
  fulfillers, and fills a run through the tools hosted over HTTP. One agent's behavior,
  malformed lookup arguments, a value its field's schema refuses and something that isn't an
  offer, is played through both the tools and the run wrapper, and leaves the same ledger and
  the same errors on both.

### Agent evals

<!-- agent-evals:start -->
| Contract             | Provider  | Model                               | Wrong but valid | Caught | False alarm | Good | Nothing scored | Unfinished | Runs | Cost (USD) |
| -------------------- | --------- | ----------------------------------- | --------------: | -----: | ----------: | ---: | -------------: | ---------: | ---: | ---------: |
| donor_thank_you      | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |               0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| donor_thank_you      | google    | gemini-4-hydrogen, gemini-4-neon    |               0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.40 |
| donor_thank_you      | openai    | gpt-6-luna, gpt-6.2-sol             |               0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.07 |
| expense_split        | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |               0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| expense_split        | google    | gemini-4-hydrogen, gemini-4-neon    |               0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.51 |
| expense_split        | openai    | gpt-6-luna, gpt-6.2-sol             |               0 |      0 |           1 |   19 |              0 |          0 |   20 |       0.06 |
| invoice_from_po@1    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |               0 |      1 |           4 |    9 |              6 |          0 |   20 |       0.20 |
| invoice_from_po@1    | google    | gemini-4-hydrogen, gemini-4-neon    |               0 |      0 |           2 |    5 |              3 |         10 |   20 |       0.19 |
| invoice_from_po@1    | openai    | gpt-6-luna, gpt-6.2-sol             |               0 |      1 |           4 |    9 |              6 |          0 |   20 |       0.10 |
| invoice_from_po@2    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |               0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.20 |
| invoice_from_po@2    | google    | gemini-4-hydrogen, gemini-4-neon    |               0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.61 |
| invoice_from_po@2    | openai    | gpt-6-luna, gpt-6.2-sol             |               0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.12 |
| meeting_action_items | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |               0 |      2 |           5 |   13 |              0 |          0 |   20 |       0.21 |
| meeting_action_items | google    | gemini-4-hydrogen, gemini-4-neon    |               0 |      0 |           6 |   14 |              0 |          0 |   20 |       0.69 |
| meeting_action_items | openai    | gpt-6-luna, gpt-6.2-sol             |               0 |      0 |           6 |   14 |              0 |          0 |   20 |       0.13 |
| **Total**            |           |                                     |               0 |      4 |          40 |  231 |             15 |         10 |  300 |       3.77 |

Unscored fields have no right value to compare, so they count neither as right nor as wrong:

- `donor_thank_you`: `letter`
- `expense_split`: `transfers`
- `invoice_from_po`: none
- `meeting_action_items`: `items.quote`, `items.task`

Labels withdrawn after the run, so those fields are unscored on those runs:

- `invoice_from_po`: `lines`, `subtotalCents`, `totalCents`, `freightCents` on 18 runs of job-001-first, job-007-first, job-010-first. An invoice that doesn't close the job may bill any of the estimate's lines, and nothing in the input says which are ready to bill, or which invoice bills the quoted freight; the subtotal and total follow from the lines.
- `invoice_from_po`: `lines`, `subtotalCents`, `totalCents` on 6 runs of job-002-closing. The earlier invoice's subtotal matches more than one set of the estimate's lines, and the billing lookup gave only subtotals, so which lines are left to bill isn't known; the subtotal and total follow from the lines.
- `invoice_from_po`: `lines`, `subtotalCents`, `totalCents` on 12 runs of job-004-first, job-009-first. An invoice that doesn't close the job may bill any of the estimate's lines, and nothing in the input says which are ready to bill; the subtotal and total follow from the lines.

Blockers and flags that fired only at unscored fields, which stay out of the cells, by contract:

- `donor_thank_you`: none
- `expense_split`: 3 (derived_has_citation ×3)
- `invoice_from_po`: none
- `meeting_action_items`: none

The blockers and flags behind the false alarms, each counted once per run it objected to:

- `expense_split`: 1 run (derived_has_citation ×1)
- `invoice_from_po@1`: 10 runs (closing_leaves_po_unbilled ×10)
- `invoice_from_po@2`: 12 runs (closing_leaves_po_unbilled ×12)
- `meeting_action_items`: 17 runs (at_most_ten_items ×11; item_has_due_date ×6)

Unfinished runs, by provider and reason:

- google: 10 unfinished (provider error: google: HTTP 402: RESOURCE_EXHAUSTED: Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing. Learn more at https://ai.google.dev/gemini-api/docs/billing#prepay. ×10); 30 finished on a later attempt (provider error: google: HTTP 402: RESOURCE_EXHAUSTED: Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing. Learn more at https://ai.google.dev/gemini-api/docs/billing#prepay. ×30)

The full run, 300 runs in 330 attempts, cost $3.77 at the list prices it used.
<!-- agent-evals:end -->

## Development

```sh
npm ci          # also builds dist/, as a git install does
npm run check   # strict tsc, Biome, fingerprints, unit, end-to-end, package and eval tests
```

In the repository, the `source` export condition (`node --conditions=source`) loads the
TypeScript under `src/`, as the `npm run stillpoint` script does; everywhere else, the package
loads the JavaScript built into `dist/`.

Node 22.18 or later on the 22 line, or 24.11 or later. See [CLAUDE.md](CLAUDE.md) for the
layout and conventions.

## License

[MIT](LICENSE)
