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

stillpoint is being built in seven milestones ([roadmap](docs/roadmap.md)). The first six are
here: contracts and validation, six example contracts with the check evals that prove their
checks, the MCP tools and a server, the run wrapper, the ledger, review from the CLI or a
library API, stats and their readings, evals generated from reviewed cases and from live agent
runs, promotion, where a person moves a population to auto on a case built from the ledger,
judgment, where a pinned model answers questions no check can and code decides from its answers,
chains of contracts reviewed as one, cheaper fulfillers that take over once they reproduce the
reviewed cases offline, and irreversible acts that run only under a person's approval of their
exact payload.
[DESIGN.md](DESIGN.md) explains the design. Nothing is published to npm yet: install from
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
against. `unchecked` is empty: every field here is covered by some check. Whether the letter's
tone suits the donor is a judgment call: the contract's judgment puts it to a pinned model at
submit, and `validate` judges only when it's given that model's answers, so none appear here.
The file is [`examples/donor-letter/quickstart.ts`](examples/donor-letter/quickstart.ts), and its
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
  tolerance for agreement). Every question carries written criteria, and a choice's options must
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

Fields a question covers count as judged, apart from code-checked and unchecked ones, in the
coverage report and the promotion case.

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

For a contract with a judgment, `serve` answers from a cache, `stillpoint-answers.jsonl` by
default (`--answers <path>`). With `--live-judgment` it asks the pinned model on a miss, with the
provider's key from the environment, and keeps the answers; without it, a miss sends the run to
a person.

Two clients have filled the expense split end to end, each with a person settling the run from
the CLI: Claude Code, by hand ([transcript](docs/trials/claude-code-expense-split.md)), and Gemini
CLI, driven headless ([transcript](docs/trials/gemini-cli-expense-split.md)). In headless mode,
Gemini CLI loads a workspace's MCP servers only with `GEMINI_CLI_TRUST_WORKSPACE=true` set before
it starts. Other MCP clients speak the same protocol but haven't been tried yet.

Each contract gets five kinds of tool, named `<contract>__<tool>` so one server can host several:
`start_run`, one per lookup, `offer`, `submit` and `get_run`. Offers add up into one draft, and
`submit` decides: **blocked** on any blocker, or a missing field submitted `complete`; **review**
on a flag, an `as_is` submit, or a population still at assist; **settled** otherwise. The third
blocked submit suspends the run and sends it to review. Every population starts at assist, where
every run waits for a person, until a person [promotes](#promotion) it. A run records the client's name and version from the MCP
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

### Taking over from the agent

Every review keeps what each lookup returned, so a labeled case can be replayed offline through
any fulfiller. `qualify(contract, cases, fulfiller, { ledger, at, by, free })` replays a contract
version's settled cases and records whether the fulfiller reproduced the accepted values of every
one; `free` names the fields the input doesn't determine, which count when no check raises
anything at them. A fulfiller started as a swap, `run(contract, input, fulfiller, { api, swap:
true })`, is refused until its latest qualification reproduced every case, then starts at
assist, with the qualification in its promotion case. The plain splitter above qualifies on
every generated eval of the expense split ([outcomes](docs/outcomes.md#plain-code-in-place-of-the-agent)).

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

A dependency with `requirePriorSettlement: true` waits instead: payment requests start only from
a settled netting, and are refused with `upstream_waiting` until then. A step that writes to an
outside system either waits like that or is declared an irreversible act.

## Reviewing

Every decision names a person, and each review is kept as a labeled case: the run's input, every
lookup and what it returned, the agent's values, the values the person accepted, and what changed.

```sh
npm run stillpoint -- review list --db runs.db          # runs waiting, by population, with why
npm run stillpoint -- review show <run> --db runs.db    # values, findings, the source behind each value
npm run stillpoint -- approve <run> --offer <n> --by <name> --db runs.db
npm run stillpoint -- correct <run> <field>=<value> --by <name> --contracts <module> --db runs.db
npm run stillpoint -- reject <run> --reason "<why>" --by <name> --db runs.db
npm run stillpoint -- approve-rest <run> --by <name> --db runs.db   # every clean, undecided run in its chain
```

An approval names the offer the person saw, so a newer offer needs a new review, and it records a
verdict, right or wrong, on each flag it clears (`--verdict check=right`). A correction is stored
as the person's own offer and validated like the agent's: an extracted value needs a citation
(`--cite donorName=find_gift-1@donorName`), and each change can carry a note. A correction settles the
run when nothing blocks it, or with `--override <reason>` despite a blocker, and the override is
recorded. A reject closes the run unsettled. In a chain, `review show` lists the chain and what
it waits on, and says when a run is back with its agent; a correction there needs every
contract of the chain in `--contracts`, and rejecting a run rejects the runs downstream of it.
`approve-rest` approves every clean, undecided run in the chain, each on its own run, and lists
the runs it left, saying what each needs: it never approves a run with a flag, a blocker or a
gap, nor one waiting for its agent. The CLI is a
thin layer over the same review API in the library (`waiting`, `show`, `approve`, `correct`,
`reject`, `approveRest`), so an app can show its own queue.

On a judged run, a person can give their own answers to the judgment's questions
(`--answer warmth=4`, with `--contracts` naming the contract's module), and
a verdict on a judgment finding can name the questions it rests on
(`--verdict judgment:warmth@letter=wrong`). Those answers are how agreement with the model is
measured: `stats` and the promotion case show, per question, how often a person's answer matched
the model's (for a scale, both exactly and within its tolerance), and flag a question people often overrule for rewording or dropping. Until someone
answers, the agreement is reported as unmeasured. A person can also answer a sample blind, in a
label file (`--labels`), shown as its own row and never pooled with reviews.
`review show <run> --contracts <module>` lists each question of the run's own version with its
criteria and what each answer means, a scale's levels or a choice's definitions, and never the
model's answers, so the person's stay their own.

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
npm run stillpoint -- promote show "<population>" --contracts <module> --db runs.db
npm run stillpoint -- promote "<population>" --by <name> --reason "<why>" --case <hash> --contracts <module> --db runs.db
npm run stillpoint -- keep "<population>" --by <name> --reason "<why>" --case <hash> --contracts <module> --db runs.db
npm run stillpoint -- demote "<population>" --by <name> --reason "<why>" --case <hash> --contracts <module> --db runs.db
```

The case leads with one number: of the clean runs, those auto would have settled, how many were
approved unchanged, with a lower bound at 95% confidence. People's reviews and an automated
reviewer's are separate rows, never pooled. Under it come how many runs are live and how many
replayed from an earlier version, the runs replay moved, and the fields auto would settle unread,
then the detail: coverage, the rule-of-three table, recency, corrections and rejects, rates and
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
npm run stillpoint -- act approve <run> --act send_payment_requests --acts <module> --payload requests.json --input <netting> --by <name> --db runs.db
npm run stillpoint -- act show <run> --db runs.db
```

A person approves the act on a run once it and every run the payload draws on (`--input`) have
settled, bound to a hash of the exact payload. `createActRunner({ ledger, now }).perform(act, { runId, approvalSeq, payload })` then
runs it once: a payload that differs in any way, an unsettled input or a used approval is
refused, and nothing is called. Every attempt is recorded with its receipt or error, and a
failed one needs a new approval.

## Examples

Six contracts, from fully checkable to mostly judgment, two of them built on others' work. Each README names the rules its contract
implements and nothing more; the examples illustrate the library and don't cover their domains.

| Example                                            | Checks can see                                                                      | No check can see                          |
| -------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------- |
| [Group expense split](examples/expense-split/)     | Every value: balances and transfers follow from the receipts                        | Nothing                                   |
| [Donor thank-you letter](examples/donor-letter/)   | The donor, the amount, and the goods-or-services statement                          | Whether the tone suits the donor          |
| [Invoice from a purchase order](examples/invoice/) | Delivered lines against the estimate, the subtotal and total, billing within the PO | A line billed twice, and the freight rule |
| [Meeting action items](examples/meeting-actions/)  | Owners attended, due dates follow the meeting, quotes are in the transcript         | Whether every action item was caught      |
| [Settle up across trips](examples/settle-up/)      | Every value: net balances and transfers follow from the trips' balances             | Nothing                                   |
| [Payment requests](examples/payment-requests/)     | One request per settled transfer, copied from it; each note names payee and amount  | Whether a note reads well                 |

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
- **Qualification.** The expense split's generated evals are replayed offline through the plain
  splitter, and the result is committed in [`evals/qualify/report.md`](evals/qualify/report.md),
  which CI rebuilds.

## Results

Each contract's agent evals: ten inputs run through six models, a mid and a cheap tier from each of three providers, every run scored from the offer it was reviewed on. `npm run replay` rebuilds the table from the committed ledgers with no key; [outcomes](docs/outcomes.md) explains the cells and holds the rest of the record.

<!-- agent-evals:start -->
| Contract             | Provider  | Model                               | Passed the checks, still wrong | Caught | False alarm | Good | Nothing scored | Unfinished | Runs | Cost (USD) |
| -------------------- | --------- | ----------------------------------- | -----------------------------: | -----: | ----------: | ---: | -------------: | ---------: | ---: | ---------: |
| donor_thank_you@1    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                              0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| donor_thank_you@1    | google    | gemini-4-hydrogen, gemini-4-neon    |                              0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.40 |
| donor_thank_you@1    | openai    | gpt-6-luna, gpt-6.2-sol             |                              0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.07 |
| donor_thank_you@2    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                              0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| donor_thank_you@2    | google    | gemini-4-hydrogen, gemini-4-neon    |                              0 |      0 |           0 |   19 |              0 |          1 |   20 |       0.68 |
| donor_thank_you@2    | openai    | gpt-6-luna, gpt-6.2-sol             |                              0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.08 |
| expense_split        | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                              0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| expense_split        | google    | gemini-4-hydrogen, gemini-4-neon    |                              0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.51 |
| expense_split        | openai    | gpt-6-luna, gpt-6.2-sol             |                              0 |      0 |           1 |   19 |              0 |          0 |   20 |       0.06 |
| invoice_from_po@1    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                              0 |      1 |           4 |    9 |              6 |          0 |   20 |       0.20 |
| invoice_from_po@1    | google    | gemini-4-hydrogen, gemini-4-neon    |                              0 |      0 |           2 |    5 |              3 |         10 |   20 |       0.19 |
| invoice_from_po@1    | openai    | gpt-6-luna, gpt-6.2-sol             |                              0 |      1 |           4 |    9 |              6 |          0 |   20 |       0.10 |
| invoice_from_po@2    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                              0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.20 |
| invoice_from_po@2    | google    | gemini-4-hydrogen, gemini-4-neon    |                              0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.61 |
| invoice_from_po@2    | openai    | gpt-6-luna, gpt-6.2-sol             |                              0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.12 |
| meeting_action_items | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                              0 |      2 |           5 |   13 |              0 |          0 |   20 |       0.21 |
| meeting_action_items | google    | gemini-4-hydrogen, gemini-4-neon    |                              0 |      0 |           6 |   14 |              0 |          0 |   20 |       0.69 |
| meeting_action_items | openai    | gpt-6-luna, gpt-6.2-sol             |                              0 |      0 |           6 |   14 |              0 |          0 |   20 |       0.13 |
| **Total**            |           |                                     |                              0 |      4 |          40 |  290 |             15 |         11 |  360 |       4.67 |

A full run of each contract's latest version, 240 runs in 263 attempts, cost $3.57 at the list prices it used, under the $40.00 spend cap. With the 120 runs of earlier versions, the table's 360 runs in 393 attempts cost $4.67.
<!-- agent-evals:end -->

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
