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
every generated eval of the expense split ([Outcomes](#plain-code-in-place-of-the-agent)).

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

## Outcomes

What's measured, each number with the command that reproduces it.

- **Golden offers.** 121 hand-written offers across the six examples, each held to its exact
  findings, outcome and route: 32 for the donor letter, 16 for the expense split, 24 for the
  invoice, 23 for the meeting actions, 14 for settle-up and 12 for payment requests. Each example's offers settle, go to review and block.
  The counts are in each contract's coverage report under [`evals/coverage/`](evals/coverage/),
  which `npx vitest run evals` checks.
- **Proven coverage.** Break-one-field proves every `covers` claim on all six examples, and the
  same reports list the fields no check covers: none, on any of the six.
- **Scripted outcomes.** `npx vitest run test/e2e` drives the real server over stdio with a
  scripted MCP client, one server hosting all four examples. It replays every golden offer and
  gets the route it should at assist: blocked, review, or review for a person who then approves
  it and settles the run. It also exhausts a run on each example, reviews runs with the CLI on
  the ledger the server wrote, fills each example through the run wrapper with scripted
  fulfillers, and fills a run through the tools hosted over HTTP. One agent's behavior,
  malformed lookup arguments, a value its field's schema refuses and something that isn't an
  offer, is played through both the tools and the run wrapper, and leaves the same ledger and
  the same errors on both. And it promotes a population on its case's hash, then fills runs at
  auto: a clean run settles, flagged and `as_is` runs wait, the twentieth clean run waits as a
  spot check, a run settled with no person refuses review, and after a demotion a clean run
  waits again.
- **The example chain.** `npx vitest run test/e2e/chain.test.ts` fans two trips' expense splits
  into one settle-up, in process and over MCP with the CLI: at assist the chain gets one review, a
  correction to a trip refills the netting, which goes back to its fulfiller while approve-the-rest
  approves the other trip, a second approve-the-rest settles all three in one append, and payment requests wait for the netting to settle. Their
  send act is refused on a changed payload and on a used approval, and sends one request per
  transfer under the person's approval. A clean chain at auto settles unread.

### Agent evals

The agent-eval harness ran ten inputs per contract through the run wrapper with six models: a
mid and a cheap tier from each of three providers. Each run's own case was reviewed by an
automated reviewer against the input's right values and scored into the four cells from the
offer it reviewed, so an agent that fixed its offer after a finding can score good. The ledgers
are committed, and `npm run replay` rebuilds this table from them with no key, judging each run
under the contract version it ran under. A run whose input leaves no field scored, after its
labels were withdrawn, is counted apart from the cells.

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

- `donor_thank_you`: 11 (judgment ×11)
- `expense_split`: 3 (derived_has_citation ×3)
- `invoice_from_po`: none
- `meeting_action_items`: none

The blockers and flags behind the false alarms, each counted once per run it objected to:

- `expense_split`: 1 run (derived_has_citation ×1)
- `invoice_from_po@1`: 10 runs (closing_leaves_po_unbilled ×10)
- `invoice_from_po@2`: 12 runs (closing_leaves_po_unbilled ×12)
- `meeting_action_items`: 17 runs (at_most_ten_items ×11; item_has_due_date ×6)

Unfinished runs, by provider and reason:

- google: 11 unfinished, after 12 attempts (provider error: google: HTTP 402: RESOURCE_EXHAUSTED: Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing. Learn more at https://ai.google.dev/gemini-api/docs/billing#prepay. ×10; provider error: google: HTTP 503: UNAVAILABLE: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later. ×1; provider error: google: HTTP 503: UNAVAILABLE: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.; retried as run-20261207T131946221Z-025-google-gift-004 ×1); 32 finished on a later attempt (provider error: google: HTTP 402: RESOURCE_EXHAUSTED: Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing. Learn more at https://ai.google.dev/gemini-api/docs/billing#prepay. ×30; provider error: google: HTTP 503: UNAVAILABLE: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.; retried as run-20261207T131946221Z-029-google-gift-007 ×1; provider error: google: the request failed: fetch failed; retried as run-20261207T132319501Z-022-google-gift-001 ×1)

A full run of each contract's latest version, 240 runs in 263 attempts, cost $3.57 at the list prices it used, under the $40.00 spend cap. With the 120 runs of earlier versions, the table's 360 runs in 393 attempts cost $4.67.
<!-- agent-evals:end -->

Every false alarm in the table but one is a flag its input was written to raise: a closing
invoice that leaves part of its PO unbilled (job-001 and job-006), a meeting that agreed eleven
items (mtg-002), and an item with no due date (mtg-003). The other is a derived expense-split
value left without a citation. The 10 unfinished runs are Gemini 4 Neon's on invoice version 1,
left by a depleted prepaid credit; version 2's runs replace them. Across the milestone the runs
and a $0.0552 smoke check kept out of the table spent $3.8228 of the $40 cap, as the spend log
records and `npm run agent-evals -- --dry-run` reports.

#### The gate comparison, against its bar

`npm run gates` judges each run's first offer again under three gates: schema only, schema and
citations, and all of stillpoint ([report](evals/gates/report.md)). Its bar, committed before
the first full live run ([bar](evals/gates/README.md)), applies only once the schema accepts at
least 20 wrong first offers across all providers and tiers.

**Too few errors to judge; the inputs were too easy.** Of 274 first offers judged, the schema
refused 1 and accepted 18 whose scored values were wrong, short of the 20 the bar needs, so it
claims nothing. For the record, outside the bar: the gates beyond the schema stopped all 18, 3
by the citation checks and 15 by the contracts' checks, and 16 of those runs ended right after
the finding; they also objected to 61 of the 255 right first offers, far more than the 1 in 10
the bar would allow.

Those 61 false alarms, by cause, from the report's count by check:

- **Designed flag cases, 35:** `closing_leaves_po_unbilled` 20, `at_most_ten_items` 10 and
  `item_has_due_date` 5, the flags the inputs above were written to raise.
- **The citation-path habit, 23:** `cites_recorded_source` on right offers whose citations began
  `result.`, the wrapper clients show around a lookup's result; 22 of them were GPT-6 Luna's.
- **The rest, 3:** one each from `derived_has_citation`, `extracted_matches_source` and
  `goods_or_services_statement`.

#### What changed after the runs

- **Labels no input determined.** The rule adopted after the full run: a right value is scored
  only if the input determines it. An audit of every scored field of every input found the
  donor letter, expense split and meeting actions determined, and three gaps in invoice
  version 1. An invoice that doesn't close the job could bill any of the estimate's lines, and
  nothing said which invoice bills the quoted freight; and one closing invoice's earlier billing
  was given only as a subtotal that two sets of lines match. Those labels are withdrawn on 36
  version 1 runs, with the reasons listed under the table, leaving 15 runs with nothing scored.
  The one wrong-but-valid case of the full run, an agent billing two of five lines on a
  non-closing invoice, was among them, and replay moved it to good.
- **Invoice version 2 on the same jobs.** It adds which lines are delivered and what each
  earlier invoice billed, and states the rules in its field descriptions; its right values are
  computed from the data ([`right.ts`](examples/invoice/right.ts)). Its 60 runs on the same ten
  inputs replace the withdrawn labels: 48 good and 12 false alarms, every one the designed
  closing flag, and none wrong but valid. Version 1 is kept frozen so its runs are still judged
  by the code that ran them.
- **A scoring bug.** A finding outside every field, as when an agent put its citations among its
  values and the schema refused them, was excused like a finding at an unscored field, so that
  case scored wrong but valid though the checks had blocked it. Fixed after the run; replay moved
  exactly that one case, to caught.
- **The citation-path ambiguity.** Clients show a lookup's result as `{"sourceId", "result"}`,
  and the harness asked for a path "in that result", which some agents read as starting at
  `result.`. The offer tool now says a path starts inside the result, a finding on a `result.`
  path names the path meant, and the prompt says the same; such paths are still refused. The
  prompt change raised the agent fulfillers' versions, so it applies to future runs only; the
  committed runs above are the record.

#### Caveats

The offers came from agents asked to cite and shown the full tools, so an agent asked only for
schema-valid output might behave differently; the comparison measures what each gate catches in
the same offers, not what each setup would have produced. And the inputs and the checks were
both written for these examples.

### Judgment on the donor letter

The donor letter's judgment, answered by Claude Sonnet 5.5, ran live with version 2 on both
tiers: the table's 60 runs, each submit's answers put to the model under the same spend cap. It
flagged 11 letters (`judgment ×11` above), all for the two gifts of $1,000 or more, where the
contract allows no miss. Every one of those runs still scored good: no right value scores a
letter's tone, so a flag there stays out of the cells.

The 60 runs recorded under version 1 got their answers once, in a live backfill, committed in
[`evals/judgment/answers.jsonl`](evals/judgment/answers.jsonl), so replay and the promotion
cases judge them with no key; `npm run judgments` finds none left to answer. Judged again under
version 2, 9 of them draw the flag and stop counting as clean. The backfill, the 63 attempts and
their judgment calls brought the spend log to $4.9618 of the $40 cap, as
`npm run agent-evals -- --dry-run` reports.

A scoring bug, fixed after the run: the table first ignored judgment flags. Scoring judged each
run by its checks alone, so the table showed no flag at the letter. Runs are now scored with the
answers their ledgers recorded, and replay moved exactly the 11 flagged runs, each still good,
with its flag counted at an unscored field.

Versions 3 and 4 replace version 2's three questions with one warmth question on a scale from 1
to 5, each level written as what the letter does. A large gift's letter needs level 4, any other
gift's level 3, and a person's answer agrees with the model's within one level. Neither version
changes what the agent sees, so the recorded runs carry over through replay once they have
answers, and each version got its answers once, in a live pass under the cap, for the runs' 118
distinct judgment requests.

Version 3 put 115 of the 118 letters at level 2 and 3 at level 3. Its wording contradicted
itself: level 3 gave "its work" as an example of what a letter may say the gift supports, while
its criteria sent a letter that fell between two levels to the lower one, so a generic line such
as "your support helps us carry out our work" read as short of level 3. Under its bars nearly
every run drew the flag: its promotion report showed a clean run in 1 of 12 populations, and the
never-varies reading named warmth in 9 (`git show 2c3ffed:evals/promotion/report.md`).

Version 4 fixes the contradiction without lowering the bar. Level 3 says outright that a generic
mention of the Fund's work or mission counts, and the lower of two levels applies only when a
letter matches neither level's text; the bars don't change. It puts 61 letters at level 3, 56 at
level 2 and 1 at level 4 (`npm run judgments`, which tallies each version's answers from the
committed cache). The letters left at 2 thank the donor with a line such as "your support makes a
real difference", which names nothing the gift goes to. Ten of the 12 populations now have clean
runs. Both Claude Sonnet 5.5 populations still have none: the judge put all 10 of each one's
letters at level 2, and the never-varies reading names them, along with one Claude Haiku 5.5 and
one Gemini 4 Neon population whose letters all sit at level 3 (`npm run promotion`). Version 3
stays frozen under [`examples/donor-letter/v3/`](examples/donor-letter/v3/README.md), replayable
with its own answers. The two passes cost $0.6335 together, bringing the spend log to $5.5953 of
the $40 cap (`npm run agent-evals -- --dry-run`).

Only a gift with items or a donor's note gives a letter something particular to say, so a large
gift's letter rarely reaches level 4. Inputs that give the agent real material, such as the
Fund's programs and donors' notes, are left for the harder eval inputs before the public release.

The judge is an Anthropic model for every letter, including those Claude models wrote, Claude
Sonnet 5.5's own among them. A model may favor writing like its own, and nothing here measures
whether it does. The check on that is agreement with people, and it isn't measured yet: the
automated reviewer gives no answers to the questions and no person has reviewed these runs, so
every judged case reports its agreement as unmeasured until real reviews answer.

### Promotion cases on the eval ledgers

`npm run promotion` builds each population's promotion case from the committed agent-eval
ledgers, with no key, and CI fails if the committed [report](evals/promotion/report.md) is
stale. The report gives each case in full with its hash, and what it shows for and against
promotion; it weighs nothing, since a person decides.

Across the 42 cases, 41 with a clean run, all 342 clean runs were approved unchanged, so no case
is held back by a correction; the donor letter's 51 earlier runs still clean under version 2
count in both versions' cases. Each case shows why that isn't yet enough:

- **No person reviewed any of them.** The agreement is the automated reviewer's, against right
  values labeled before the runs, and sits in its own row.
- **The counts are small.** Each population with a reviewed run has 6 to 10 clean runs, so the lower bound on
  agreement is 60.7% to 74.1%; the case's table puts 95% at 59 clean runs, all agreed.
- **The donor letter's judgment is unmeasured.** Its 12 version 2 cases list the letter as
  judged by the model, apart from the code-checked fields, and count against promotion that no
  review has answered the judgment's questions yet.
- **Fields auto would settle unread.** The automated reviewer didn't judge the donor letter's
  `letter`, the expense split's `transfers` or the meeting actions' `items.task` and
  `items.quote`, and on invoice version 1 the labels withdrawn after the run leave `lines`,
  `freightCents`, `subtotalCents` and `totalCents` unjudged. Invoice version 2 is the only
  contract version with every field checked and judged.
- **Invoice version 1's evidence stays beside version 2's.** The agent's view changed between
  them, so version 1's runs don't carry over; judged again under version 2, 38 of its 50 reviewed
  runs move, since they never called the delivery lookup version 2 added. Its five corrections made
  against withdrawn labels are shown and not counted. Gemini 4 Neon's version 1 population has
  no case to read: all 10 of its runs were left unfinished.

### Plain code in place of the agent

`npx vitest run evals/qualify` replays every generated eval of the expense split, version 1,
offline through the plain splitter, with no key: the 60 labeled cases in the committed agent-eval
ledgers, all settled. It reproduced 60 of 60, so it qualifies and starts at assist as a swap. The
balances match exactly; the transfers have many right answers, so they count when the checks
raise nothing at them. Held value for value, the transfers would miss on 33 of the 60; as an
unordered set, they equal the accepted ones in 60 of 60, which is reported, not required. The
numbers are in [`evals/qualify/report.md`](evals/qualify/report.md).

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
