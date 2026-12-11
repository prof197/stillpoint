# Quickstart: one invoice step

The README's invoice step in full, written with the shorthands: a contract in `contract.ts`, a
fulfiller in `fulfiller.ts`, kept in two files so a change to one doesn't bump the other's
version. It illustrates the library, not invoicing: its one rule is below, and the proposals and
clients in `data/` are synthetic.

## Input

The proposal's id, a string such as `prop-123`.

## Fields

| Field        | Kind    | Meaning                                        |
| ------------ | ------- | ---------------------------------------------- |
| `taxCents`   | derived | The tax added at invoice time, in whole cents. |
| `totalCents` | derived | What the invoice bills, in whole cents.        |

## Lookups

- `proposal(id)` returns the proposal's client and its subtotal in cents.
- `client(id)` returns whether the client's proposals already include tax.

`db.ts` serves both from `data/`; an unknown id is an error.

## Checks

| Check         | Severity | Rule                                                                   |
| ------------- | -------- | ---------------------------------------------------------------------- |
| `taxIncluded` | flag     | The client's proposals already include tax, yet the invoice adds some. |

## The model call

`llm.ts` is a stub, so the example runs with no key: it adds 8% tax to every proposal, whatever
the client's terms. On `prop-124`, whose client includes tax, the check flags it.

## Running it

```sh
node examples/quickstart/fulfiller.ts       # drafts prop-123 into ./stillpoint.db, prints the run id and "review"
npx stillpoint review list                  # the run, waiting at assist
npx stillpoint serve examples/quickstart/contract.ts   # the same step, served to an agent over MCP
```

`test/quickstart.test.ts` runs each of these as written.
