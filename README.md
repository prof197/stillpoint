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

## Usage

[docs/usage.md](docs/usage.md) covers writing, filling, reviewing and promoting contracts.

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
