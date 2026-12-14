# Using stillpoint

How to write a contract, fill it, review its runs, promote it, chain it and gate what can't be
undone. [How it works](how-it-works.md) explains what each piece is for, and
[DESIGN.md](../DESIGN.md) why it's built the way it is.

## Installing

Nothing is published to npm yet. Install from the repository, which builds the package as it
installs:

```sh
npm install git+https://github.com/prof197/stillpoint.git zod better-sqlite3
```

Zod is a peer dependency, so your contracts and the library share one copy. `better-sqlite3` is
an optional peer dependency, needed for the SQLite ledger: `stillpoint/sqlite`, the CLI commands
that record or review runs, and `run()`'s default ledger, `./stillpoint.db`. Node 24.11 or later.

stillpoint is ES modules only, so your project must be too: set `"type": "module"` in its
`package.json`. Node then runs `.ts` files that import stillpoint by stripping their types, as
the examples run.

The commands below run the CLI your project installed, as `npx stillpoint`, from the project's
folder, and record to `./stillpoint.db` unless given `--db`. Run `npx` from that folder: the name
`stillpoint` on npm belongs to an unrelated package, which `npx` elsewhere would offer to fetch.

## Checking offers directly

The donor thank-you letter ([`examples/donor-letter/`](../examples/donor-letter/)) asks an agent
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
against. `unchecked` is empty: every field here is covered by some check. Whether the letter's
tone suits the donor is a judgment call: the contract's judgment puts it to a pinned model at
submit, and `validate` judges only when it's given that model's answers, so none appear here.
The file is [`examples/donor-letter/quickstart.ts`](../examples/donor-letter/quickstart.ts), and its
test pins both results.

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
- **`free`** names the fields, or parts of a list's items as `items.task`, that have no one right
  value, such as a letter or a set of transfers. Replay and qualification hold them to the checks
  rather than to the accepted value. An extracted value is copied from a source, so it can't be
  free.
- **Lookups** declare Zod arguments and a Zod result. Every call is recorded as a source that
  values can cite.
- **`source`** is the defining module's URL, `import.meta.url`, which `stillpoint check` uses to
  find the code it fingerprints ([versions and fingerprints](#versions-and-fingerprints)).
  Nothing reads it while runs are filled: a run records the contract's name and `version`.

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

### Versions and fingerprints

A run records each contract's name and declared version, and each fulfiller's name, declared
version and configuration hash, never source code. `stillpoint check <modules...>` holds each
declared version to a fingerprint of its code in `stillpoint.lock.json`; run it where the source
exists, in a pre-commit hook and in CI.

- **What a fingerprint covers.** The contract's module and every module it reaches by relative
  import, parsed with `@babel/parser` and hashed as syntax trees with positions, comments and raw
  text stripped, so formatting and comments don't move it. An import of a package, a workspace
  package or a Node builtin stops at the name: only the specifier is hashed, never the package's
  code or version, which your package lockfile pins. Data read at run time, such as a JSON file
  loaded with `fs`, is outside it. An import the check can't follow, such as a path alias or a
  computed `import()`, fails the check.
- **A fulfiller's** fingerprint is taken the same way, but stops at any module that defines a
  contract, keeping only the contract's name, and skips type-only imports. The check refuses a
  module that defines both a contract and a fulfiller.
- **When it fails.** A fingerprint changed but the version didn't, or a version went down.
  `--write` records new entries and raised versions, and never a changed fingerprint at an
  unchanged version.
- **Earlier versions.** A raise keeps the version it replaced in the entry, frozen. A module may
  go on exporting an earlier version beside the latest; the check holds it to the fingerprint it
  was replaced with, and refuses an earlier version the lockfile never recorded.
- **Parser upgrades.** The lockfile records the parser and the fingerprint scheme. After an
  upgrade, `--rehash` recomputes every fingerprint, but only when no source byte changed since
  the lockfile was written, checked against a hash of every file each entry reaches.
  `--since <revision>` holds an upgrade to its own commit: when the lockfile's parser or scheme
  differs from the one at that revision, no entry's source may have changed and none may be new.
  In CI, `--since HEAD^` holds a pushed commit to its parent.

### The short forms

A contract can be written shorter. The quickstart's invoice step
([`examples/quickstart/`](../examples/quickstart/)) uses every short form, and builds the same
contract the full forms would:

```ts
import { defineContract, lookup } from "stillpoint";
import { z } from "zod";
import { Client, db, Proposal } from "./db.ts";

// Your schema, unchanged: what a finished invoice holds.
export const Invoice = z.object({
  taxCents: z.number().int(),
  totalCents: z.number().int(),
});

export const contract = defineContract({
  name: "draft_invoice",
  version: 1,
  source: import.meta.url,
  description: "An invoice for one proposal, with tax added unless the proposal includes it.",
  input: z.string().describe("The proposal's id."),
  // Your reads, declared once, so every call and result is recorded and a value can cite one.
  lookups: {
    proposal: lookup(z.string(), Proposal, db.proposal, "One proposal, by id."),
    client: lookup(z.string(), Client, db.client, "One client's billing terms, by id."),
  },
  fields: Invoice,
  // Your check, reading what the run recorded rather than calling the database again.
  checks: ({ flag }) => ({
    taxIncluded: flag(["taxCents"], ({ values, recorded }) => {
      if (recorded.client[0]?.taxIncluded && values.taxCents > 0) return "Tax already in proposal";
      return undefined;
    }),
  }),
});
```

- **`fields`** may be one `z.object`. Each of its keys is a derived field; list the keys copied
  from a source in `extracted: [...]` to make those extracted. Lists with parts of each kind
  still need the full form.
- **`lookups`** may be an object of `lookup(input, output, run, description?)`. Each lookup takes
  its name from its key, and its description defaults to that name, so a short contract still
  serves over MCP; a real description tells an agent more.
- **`checks`** may be a function that receives `flag` and `blocker` and returns checks keyed by
  id. `flag(covers, check)` sends the run to a person when `check` returns a message, and
  `blocker(covers, check)` sends the offer back to the agent; each takes `{ description }`, and
  `revise` or `gate` as the full form does. `check` gets `{ values, recorded, input, startedAt }`,
  where `recorded.<name>` lists the results of that lookup this run recorded, in call order. It
  returns a message, which becomes a finding at the fields it covers, a full finding, or
  nothing. Checks are written as a function rather than an object of `flag(...)` calls because
  TypeScript types a call inside the contract's definition before it knows the contract's
  fields; given `flag` by the contract, `values` and `recorded` are typed.
- Lookup names and check ids may be camelCase, as `taxIncluded` is.

The short and full forms of one contract give the same agent view, the same population and the
same findings, so changing a contract's form alone changes nothing a run records.

### Judgment

Some things no check can decide, such as whether a letter's tone suits its reader. A contract may
declare one judgment: questions a pinned model answers, each from a fixed set of answers, and a
judge, code that turns the answers into findings.

```ts
judgment: {
  model: { provider: "anthropic", id: "claude-sonnet-5-5" },
  questions: {
    warmth: {
      ask: "How warm is the letter toward this donor, on the scale from 1 to 5?",
      criteria: "Answer the highest level whose addition the letter has, along with every lower level's.",
      covers: ["letter"],
      answer: scale({
        from: 1,
        to: 5,
        levels: {
          1: "States the required facts, and no sentence thanks the donor.",
          2: "Thanks the donor, but names nothing the gift supports.",
          3: "Thanks the donor and says what the gift supports.",
          4: "Does all of level 3, and speaks to a detail particular to this donor.",
          5: "Does all of level 4, and replies to words the donor wrote.",
        },
        tolerance: 1,
      }),
    },
  },
  judge: (answers, values) => {
    const bar = values.giftCents >= 100_000 ? 4 : 3;
    return answers.warmth >= bar
      ? []
      : [{ severity: "flag", questions: ["warmth"], path: "letter", message: "Below the warmth bar" }];
  },
},
```

- **Answers** are yes or no (`z.boolean()`), one of a list of choices (`choice()`, each option
  with its definition), or a level on an integer scale (`scale()`, each level described, with a
  tolerance for agreement). Two answers agree exactly when equal, and within a scale's tolerance
  when at most that many levels apart; every other kind's tolerance is zero. Every question carries written criteria, and a choice's options must
  not overlap. The model is shown the questions, their criteria, what each answer means, the
  fields they cover and the sources those fields cite, and nothing else.
- **The judge** reads the answers and the offer's values together, so a threshold can depend on
  the work: here a gift of $1,000 or more needs a higher level. It returns flags or info, never a
  blocker.
- **When it runs.** At a submit with a complete offer and no blocker, and never on a person's
  correction. The answers come from one call made, and recorded in the ledger, before the judge
  reads them, so validation stays synchronous: `validate` judges only when it's given answers.
- **Answers are cached** by a key that hashes the model, the questions, the values read and the
  sources cited, so the same request is put to a model once, and replay and CI judge from the
  cache without calling one. A call that fails sends the run to a person.
- **Revising.** A question, like a flag check, may set `revise: true`: a finding resting on it
  goes back to the agent like a blocker, within the same try limit. By default it ends the
  agent's turn in review. A run that revised against a flag or a judgment finding always goes to
  a person, at any rung, and its review shows what fired and what changed.
- **Info findings** are recorded and shown but never route a run, so a new judgment can run in
  shadow until its agreement with people is known.
- **Agreement** comes from people answering the questions themselves. The cheapest time is while
  the step is at assist, when every run waits for a person anyway: answer in the same review, with
  `--answer` ([Reviewing](#reviewing)).

Fields a question covers count as judged, apart from code-checked and unchecked ones, in the
coverage report and the promotion case.

## Filling a contract

### Over MCP

`stillpoint serve` hosts contracts over stdio and records every run in a SQLite ledger:

```sh
npx stillpoint serve contract.ts                          # records to ./stillpoint.db
npx stillpoint serve contract.ts --db runs.db --label trial
```

An MCP client starts it as a command, from a working directory of its own, so its configuration
names the CLI your project installed and every file by its absolute path:

```json
{
  "mcpServers": {
    "stillpoint": {
      "command": "/path/to/your-project/node_modules/.bin/stillpoint",
      "args": [
        "serve",
        "/path/to/your-project/contract.ts",
        "--db",
        "/path/to/your-project/stillpoint.db"
      ]
    }
  }
}
```

In a clone of this repository, the repo's own script runs the CLI from source:
`npm run stillpoint -- serve examples/expense-split/contract.ts`. An MCP client starts that as
`node --conditions=source --experimental-strip-types /path/to/stillpoint/src/cli/main.ts serve …`.

For a contract with a judgment, `serve` answers from a cache, `stillpoint-answers.jsonl` by default
(`--answers <path>`). With `--live-judgment` it asks the pinned model on a miss (live calls reach
Anthropic's API only, for now), with the provider's key from the environment, and keeps the answers;
without it, a miss sends the run to a person.

Two clients have filled the expense split end to end, each with a person settling the run from
the CLI: Claude Code, by hand ([transcript](trials/claude-code-expense-split.md)), and Gemini
CLI, driven headless ([transcript](trials/gemini-cli-expense-split.md)). In headless mode,
Gemini CLI loads a workspace's MCP servers only with `GEMINI_CLI_TRUST_WORKSPACE=true` set before
it starts. Other MCP clients speak the same protocol but haven't been tried yet.

Each contract gets five kinds of tool, named `<contract>__<tool>` so one server can host several:

| Tool           | Takes                                                         | Returns                                                                                                                                  |
| -------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `start_run`    | The run's input, and the upstream runs it builds on, if any   | A run id; each field with its kind and description; each check with the fields it covers; the unchecked fields; the blocked-submit limit |
| One per lookup | The lookup's arguments                                        | The result, and the id of the source it was recorded as                                                                                  |
| `offer`        | Values for some or all fields, their citations, supplied text | The findings, and whether the draft is valid, invalid or incomplete                                                                      |
| `submit`       | `complete` or `as_is`                                         | Blocked, review or settled, with every reason                                                                                            |
| `get_run`      | The run id                                                    | Its status and reasons and, once settled, the settled values                                                                             |

Offers add up into one draft per run. Each offer is stored as sent; values and citations replace
per field, a list replaces as a whole, and replacing a value drops every citation at or under its
path. Checks and `submit` judge the combined draft, and `submit` decides: **blocked** on any blocker, or a missing field submitted `complete`; **review** on
a flag, an `as_is` submit, a population still at assist, or a spot check at auto; **settled**
otherwise. A blocked run stays open for the agent to revise and submit again; by default, the
third blocked submit suspends the run and sends it to review with its blockers. `submit` and
`get_run` give each reason with a sentence saying what it means; the ledger records the reason
alone. Every
population starts at assist, where every run waits for a person, until a person
[promotes](#promotion) it. A run records the client's name and version from the MCP handshake and
the server's label, and groups with runs from the same client major version and label.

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

`api` is the run API, from `createLoop({ ledger, contracts })`, over `SqliteLedger` from
`stillpoint/sqlite` or any other `Ledger`. It reads the system clock and draws a random run id
unless `now` and `newRunId` say otherwise, as tests do to fix both. The file is
[`test/e2e/http-host.ts`](../test/e2e/http-host.ts), and the end-to-end tests fill a run through
it.

### From your own code

The run wrapper fills a contract from a fulfiller: your function, with a name, a version and its
configuration (model, prompt, tools), so runs from different configurations never pool. The run
wrapper never calls a model itself; the only model stillpoint calls is a judgment's pinned one.
`run` offers each attempt and submits it; when a submit is blocked, it feeds the findings back for
another attempt, until the run settles, waits for review or reaches its limit. The expense split
needs no model at all, since its receipts determine every value:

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

The file is [`examples/expense-split/fulfiller.ts`](../examples/expense-split/fulfiller.ts), and its
test fills two trips.

### Your own step, wrapped

A fulfiller can also be written against its contract, which types its input, its reads and its
values. The quickstart's:

```ts
import { defineFulfiller, run } from "stillpoint";
import { contract, Invoice } from "./contract.ts";
import { llm } from "./llm.ts";

export const fulfiller = defineFulfiller(contract, {
  name: "invoice_drafter",
  version: 1,
  source: import.meta.url,
  config: { model: "your-model" },
  // Your reads and model call, unchanged, each value citing the read it came from.
  async fulfill(id, { read }) {
    const proposal = await read.proposal(id);
    const client = await read.client(proposal.clientId);
    const invoice = await llm.parse(Invoice, { proposal, client });
    return {
      values: invoice,
      cite: { taxCents: client, totalCents: proposal },
    };
  },
});

// Run as a script, it drafts one invoice into ./stillpoint.db; `stillpoint check` imports the
// module without running it.
if (import.meta.main) {
  const outcome = await run(contract, "prop-123", fulfiller);
  console.log(outcome.runId, outcome.submit.result);
}
```

- **`fulfill(input, { read })`** gets the run's parsed input first. `read.<name>(args)` calls
  the contract's lookup through the run, so the call and its result are recorded as a source, and
  returns the result its output schema parses. A failed lookup throws.
- **`cite`** cites a field by the very object `read` returned: `{ taxCents: client }` cites the
  whole `client` source. Only a whole result resolves, never an object nested inside one or an
  equal copy. A citation at a place inside a source, as an extracted value needs, goes through
  `citations` by source id, from the `lookup(name, args)` helper, which returns the id with the
  result; the two add up field by field. `lookup` returns the result as plain JSON, untyped, so
  export the lookup's result schema from the contract's module and parse the result with it, as
  below.
- **`run(contract, input, fulfiller)`**, given no `api`, records to `./stillpoint.db` in the
  working directory, opened on the first such run and not on import, so better-sqlite3 loads
  only then. `closeDefaultLedger()` closes it. A contract with judgment needs a loop given a
  judgment source, so it takes `{ api }`.
- **Citing extracted values.** A shipping label whose `recipient` and `city` are extracted
  from an order, with `Order`, the order lookup's result schema, exported beside the contract:

  ```ts
  import { defineFulfiller } from "stillpoint";
  import { contract, Order } from "./contract.ts";

  export const fulfiller = defineFulfiller(contract, {
    name: "label_maker",
    version: 1,
    source: import.meta.url,
    config: {},
    async fulfill(id, { lookup }) {
      const { sourceId, result } = await lookup("order", id);
      const order = Order.parse(result); // typed by the same schema the lookup declares
      const service: "standard" | "freight" = order.weightGrams > 30_000 ? "freight" : "standard";
      return {
        values: { recipient: order.customer.name, city: order.customer.city, service },
        citations: {
          recipient: [{ source: sourceId, at: "customer.name" }],
          city: [{ source: sourceId, at: "customer.city" }],
          service: [{ source: sourceId }],
        },
      };
    },
  });
  ```

  Each extracted value cites the place it was copied from with `at`, a path inside the result.
  `service` is derived, so it cites the whole source. It's typed before it goes into `values`:
  a string literal there widens to `string`, even written inline, and an enum field then fails
  to compile. Give such a value its type first, with a typed constant as here or with
  `as const`.
- **Keep the contract and the fulfiller in separate files.** A fingerprint covers a whole module,
  so in one file a change to either would raise both versions; `stillpoint check` refuses a file
  that defines both. A fulfiller of a few lines still gets a file of its own, beside the contract
  it imports. The script's own run sits behind `import.meta.main`, so `stillpoint check`
  and `stillpoint serve` can import the module without filling a run.

### Replaying a new version

A new version can be judged before it has any live runs. Every review keeps the run's input and what
each lookup returned, so `stillpoint replay` fills the captured cases again through a population's
fulfiller, offline, each lookup serving the result the case recorded for the same arguments:

```sh
npx stillpoint replay --contracts contract.ts --fulfiller fulfiller.ts --dry-run   # what a pass would record
npx stillpoint replay --contracts contract.ts --fulfiller fulfiller.ts             # record it
npx stillpoint replay waiting                     # replays with fields no case labeled
npx stillpoint replay judge <run> --by reviewer-one --right newField
```

- A new version has no runs, so nothing prints its population key yet. Given no key, `replay`
  works it out from the modules: the latest version of the one contract `--contracts` exports,
  filled by the one fulfiller `--fulfiller` exports. It prints the key and replays that
  population. When the modules export more than one of either, it asks for the key and lists the
  candidates. A population that already has runs can be named by its key, as `stats` and
  `review list` print it: `npx stillpoint replay "<population>" --contracts … --fulfiller …`.

- Cases of the population's contract version and every earlier one count. A case whose input
  doesn't parse under the new version, or that would call a lookup with arguments no run
  recorded, is reported as not replayable and never counted.
- The automated reviewer `replay` scores each field of the replay's offer against the case's
  accepted value: matched, differed, or new where the case accepted no value, as for a field the
  new version added. Free fields are held to the checks and the judgment instead. A replay with a
  new field waits for a person, who judges only that field: `replay judge` with `--right` and
  `--wrong`.
- Replays are recorded under their own population, the live key with ` replay` at the end, each
  marked with the case it fills again. They never settle and never count in stats, readings or spot
  checks. `promote show` gives the latest pass its own row: how many cases it replayed, from which
  versions and capture dates, and how they agreed.
- A judged contract's questions are answered from recorded answers. Answers it lacks come from
  the pinned model only with `--live`, after the dry-run estimate and within `--max-usd`, and are
  kept in the answers file. The same pass is available in code as `replayCases`, with
  `previewReplay` for the dry run.

### Taking over from the agent

Every review keeps what each lookup returned, so a labeled case can be replayed offline through any
fulfiller. `qualify(contract, cases, fulfiller, { ledger, at, by })` replays the settled cases of a
contract version and its earlier versions, and records whether the fulfiller reproduced the accepted
values of every one. Fields the contract declares `free`, because the input doesn't determine them,
count when they're given and no check raises anything at them. A fulfiller started as a swap,
`run(contract, input, fulfiller, { api, swap: true })`, is refused until its latest qualification
reproduced every case, then starts at assist, with the qualification in its promotion case. The
plain splitter above qualifies on every agent-eval case of the expense split
([outcomes](outcomes.md#plain-code-in-place-of-the-agent)).

## Chains

A contract can build on other runs' work. Settle-up nets several trips' expense splits:

```ts
dependsOn: { trips: { contract: "expense_split", fields: ["balances"], many: true } },
```

A run names its upstream runs when it starts, `startRun("settle_up", {}, { upstream: { trips:
[first, second] } })`, or `run(..., { api, upstream })` from your own code, or `upstream` on the
`start_run` tool. stillpoint fills `trips` from their balances and records each as a source the
offer cites. It starts from the trips' submitted offers once they have no blockers, and the runs
form one chain: when any of them needs a person, the chain gets one review, each correction lands
on the run that owns the field, and they settle together. A correction to a trip's balances
fills the netting's input again; its offer is stale, so it goes back to its fulfiller (`resume`)
or agent while the chain waits, or the person corrects it directly.

A dependency with `requirePriorSettlement: true` waits instead: payment requests start only from a
settled netting, and are refused with `upstream_waiting` until then. A step that writes to an
outside system should either wait like that or be declared an irreversible act.

## Reviewing

Every decision names a person, and each review is kept as a labeled case: the run's input, every
lookup and what it returned, the agent's values, the values the person accepted, and what changed.

```sh
npx stillpoint review list                     # runs waiting, by population, with why
npx stillpoint review show <run>               # values, findings, the source behind each value
npx stillpoint approve <run> --offer <n> --by <name>
npx stillpoint correct <run> <field>=<value> --by <name> --contracts <module>
npx stillpoint reject <run> --reason "<why>" --by <name>
npx stillpoint approve-rest <run> --by <name>  # every clean, undecided run in its chain
```

Each reads and writes `./stillpoint.db`; `--db <path>` names another ledger. An approval names the
offer the person saw, numbered within the run as `review show` prints it, so a newer offer needs a
new review, and it records a verdict, right or wrong, on each flag it clears (`--verdict
check=right`). A correction is stored as the person's own offer and validated like the agent's: an
extracted value needs a citation (`--cite donorName=find_gift-1@donorName`), and each change can
carry a note. A correction settles the run when nothing blocks it, or with `--override <reason>`
despite a blocker, and the override is recorded. A reject closes the run unsettled. In a chain,
`review show` lists the chain and what it waits on, and says when a run is back with its agent; a
correction there needs every contract of the chain in `--contracts`, and rejecting a run rejects the
runs downstream of it. `approve-rest` approves every clean, undecided run in the chain, each on its
own run, and lists the runs it left, saying what each needs: it never approves a run with a flag, a
blocker or a gap, nor one waiting for its agent. The CLI is a thin layer over the same review API in
the library (`waiting`, `show`, `approve`, `correct`, `reject`, `approveRest`), so an app can show
its own queue.

On a judged run, a person can give their own answers to the judgment's questions (`--answer
warmth=4`, with `--contracts` naming the contract's module), and a verdict on a judgment finding can
name the questions it rests on (`--verdict judgment:warmth@letter=wrong`). The answers are how
agreement with the model is measured: `stats` and the promotion case show, per question, how often a
person's answer matched the model's (for a scale, both exactly and within its tolerance), and flag a
question people often overrule for rewording or dropping. A verdict says only whether the flag was
right, and counts with the other flags' verdicts in `stats`. Until someone answers, the agreement is
reported as unmeasured. `review show <run> --contracts <module>` lists each question of the run's
own version with its criteria and what each answer means, a scale's levels or a choice's
definitions, and never the model's answers, so the person's stay their own.

While a step is at assist, answer the questions in every review of a judged run, clean runs
included. Every run waits for a person at assist anyway, so answering costs the seconds it takes to
read the levels, and it measures the judgment's agreement with people while the step builds its own
evidence:

```sh
npx stillpoint review show <run> --contracts <module>   # the questions, their criteria and levels
npx stillpoint approve <run> --offer <n> --by <name> --answer warmth=4 --contracts <module>
npx stillpoint correct <run> letter="<text>" --by <name> --answer warmth=2 --contracts <module>
```

`review show` prints the approve line for a judged run, with each question named. The answers rate
the agent's offer the person saw, a correction's included, since that's the offer the model
answered about. A question left out is left uncompared. An approval without answers measures
nothing: the judgment's agreement stays unmeasured, and the promotion case says so to whoever
decides. After promotion only flagged runs and spot checks reach a person, so assist is when this
data is cheapest to collect. So an approval or correction of a judged run at assist that gives no
answers ends with a one-line note naming the `--answer` flags to add; it's a reminder, never a
refusal, since a reviewer who can't judge a question shouldn't have to guess.

Answers given in review aren't blind: the person has seen the run's findings, and a judgment flag
says the model's answer fell short of the bar. A blind label file (`--labels`) is the complement: a
person answers a sample of recorded work, by request key, without seeing findings or the model's
answers, and the file is shown as its own row, never pooled with reviews.

> [!WARNING]
> **An agent with a shell can review its own work.** A decision's `--by` is the name the person
> types, taken on trust by the CLI and the review API, and the ledger is a file that anyone who
> can write it can append to. Over MCP an agent's tools can't decide a run, but an agent that also
> has a shell and can reach the ledger can run `stillpoint approve` itself and settle its own
> work. stillpoint can't close this from inside one account: a key or password the CLI could
> read, the agent could read too. Keep the boundary outside it: run the agent without a shell, or
> deny it the review commands and the ledger's path, or keep the ledger where only reviewers can
> write.

## Promotion

A population moves from assist to auto, where clean runs settle without review, only when a
person decides it on a case built from the ledger:

```sh
npx stillpoint promote show "<population>" --contracts <module>
npx stillpoint promote "<population>" --by <name> --reason "<why>" --case <hash> --contracts <module>
npx stillpoint keep "<population>" --by <name> --reason "<why>" --case <hash> --contracts <module>
npx stillpoint demote "<population>" --by <name> --reason "<why>" --case <hash> --contracts <module>
```

The case leads with one number: of the clean runs, those auto would have settled, how many were
approved unchanged, with a lower bound at 95% confidence. People's reviews and an automated
reviewer's are separate rows, never pooled. Under it come how many runs are live and how many
replayed from an earlier version, the runs replay moved, and the fields auto would settle unread
(a judged field among them while no person has answered its questions, as `judged, agreement
unmeasured`), then the detail: coverage, the rule-of-three table, recency, corrections and rejects, rates and
past decisions. `--contracts` takes every kept version of a contract, so earlier versions' runs
can be judged again.

A decision names the hash `promote show` printed and is refused if the case has changed since.
For a judged contract, the case reads the answer cache and any blind label files:
`stillpoint-answers.jsonl` and `stillpoint-labels.json` when they exist, or the files
`--answers` and `--labels` name, so `promote show` and a decision read the same inputs.
At auto, anything flagged, blocked or submitted `as_is` still waits, one clean run in 20 by
default still goes to a person as a spot check, and a settled run is final. `stats` gives the
readings that suggest where a contract might change, each linked to its runs; none changes a
contract by itself. For a judged contract it also gives what the judgment cost, in all and per
run, and how many calls the cache answered.

## Irreversible acts

An act does something that can't be taken back, such as sending payment requests. It is
declared as code, a name, a Zod payload and `perform`, and only the act runner calls it:

```sh
npx stillpoint act approve <run> --act send_payment_requests --acts <module> --payload requests.json --input <netting> --by <name>
npx stillpoint act show <run>
```

A person approves the act on a run once it and every run the payload draws on (`--input`) have
settled, bound to a hash of the exact payload. `createActRunner({ ledger, now }).perform(act, {
runId, approvalSeq, payload })` then runs it once: a payload that differs in any way, an unsettled
input or a used approval is refused, and nothing is called. Every attempt is recorded with its
receipt or error, and a failed one needs a new approval.

## Examples

Six contracts, from fully checkable to partly judged, two of them built on others' work, and the
quickstart's invoice step. Each README names the rules its contract implements and nothing more; the
examples illustrate the library and don't cover their domains.

| Example                                               | Checks can see                                                                      | No check can see                                                |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| [Group expense split](../examples/expense-split/)     | Every value: balances and transfers follow from the receipts                        | Nothing                                                         |
| [Donor thank-you letter](../examples/donor-letter/)   | The donor, the amount, and the goods-or-services statement                          | Whether the tone suits the donor                                |
| [Invoice from a purchase order](../examples/invoice/) | Delivered lines against the estimate, the subtotal and total, billing within the PO | A line billed twice, and freight when the PO doesn't include it |
| [Meeting action items](../examples/meeting-actions/)  | Owners attended, due dates follow the meeting, quotes are in the transcript         | Whether every action item was caught                            |
| [Settle up across trips](../examples/settle-up/)      | Every value: net balances and transfers follow from the trips' balances             | Nothing                                                         |
| [Payment requests](../examples/payment-requests/)     | One request per settled transfer, copied from it; each note names payee and amount  | Whether a note reads well                                       |
| [Quickstart invoice step](../examples/quickstart/)    | Tax added to a proposal that already includes it                                    | The total                                                       |

## Evals

`npm run evals` runs the check evals over every example, with no model and no network:

- **Golden offers.** Each example has hand-written offers with the exact findings, outcome and
  route each must get, covering offers that settle, block and go to review.
- **Break-one-field.** For every check, fast-check changes one field of a golden offer at a time,
  within its schema. Some change to each field the check covers must make it fire, and no
  change to a field it doesn't cover may. This proves each `covers` claim in both directions.
- **Coverage reports.** [`evals/coverage/`](../evals/coverage/) holds each contract's fields by
  checks as proven, and its unchecked fields. The offer tool's JSON Schema for each example is in
  [`evals/schemas/`](../evals/schemas/). CI fails if either drifts from its committed copy.
- **End to end.** `npx vitest run test/e2e` drives every route on the four single-contract
  examples through a scripted MCP client and scripted fulfillers, with no model, and the chain
  test carries the other two from expense-split runs to the sent payment requests.
- **Qualification.** The expense split's agent-eval cases are replayed offline through the plain
  splitter, and the result is committed in [`evals/qualify/report.md`](../evals/qualify/report.md),
  which CI rebuilds.
