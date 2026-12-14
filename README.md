# stillpoint

**stillpoint tells you when it's safe to stop reviewing an AI step, and keeps proving it.**

An AI step that drafts a record, a letter or an action usually starts with a person reviewing every output. You can add checks, but a check only catches what you thought of, and you can't measure what it misses, so you never know when you can rely on it and review never ends. stillpoint measures it: every review is recorded against the version that produced it, so you can see how often output that passed every check still needed a fix. When that holds near zero, a person promotes the step to run on its own, and stillpoint keeps measuring after that.

## How a step earns auto

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/methodology-dark.svg">
  <img src="docs/assets/methodology-light.svg" alt="Illustrative chart, not measured data. One AI step across eight versions, each marked as an execution change or a validation change. At assist a person reviews all output; at auto, only flagged output. Unflagged output requiring correction falls to near zero before promotion. Output flagged for review rises when checks are added and falls with execution changes.">
</picture>

- **Output flagged for review** (blue): what a person has to look at. At auto, it's all a person sees, apart from spot checks.
- **Unflagged output requiring correction** (orange): output that passed every check and still needed a fix. Each one is kept as a labeled case, ready to file as a test. A person promotes the step once this stays near zero.
- **Validation changes** add a check or a judgment question, so what reviewers used to catch gets flagged first. At assist, reviewers answer a judgment's questions too, which measures how often people agree with it.
- **Execution changes** improve the step itself. Each new version starts back at assist, and a person promotes it again once its runs on the captured cases convince them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/model-cost-dark.svg">
  <img src="docs/assets/model-cost-light.svg" alt="Illustrative chart, not measured data. Model cost per run for the same step, compared with the first version: it rises with more reasoning and an added judgment question, then falls below where it started when a smaller model takes over after auto.">
</picture>

More reasoning or a judgment question costs more while the step is being proven. Once a step is at auto, a smaller model can take over: it reproduces the accepted answers on the captured cases, and earns auto with its replays.

_Both charts are illustrative._

## Adding it to a step

Imagine an agent drafts invoices from proposals. For some clients, tax is already included in the proposal; for others, it's added at invoice time. Structured output guarantees each invoice has the right shape, not that it's right: an invoice that adds tax to a proposal that already includes it passes schema validation. You can add a check for that rule, but you can't measure what it misses.

<!-- Once it's on npm: npm install stillpoint zod better-sqlite3 -->

```sh
npm install git+https://github.com/prof197/stillpoint.git zod better-sqlite3
```

stillpoint is ES modules only, so your project needs `"type": "module"` in its `package.json`.

Your schema, your reads, your check and your model call all carry over. stillpoint wraps them in a contract, which declares what a finished invoice holds and how to check it, and a fulfiller, which produces it and cites the read each value came from:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/code-compare-dark.svg">
  <img src="docs/assets/code-compare-light.svg" alt="Two code blocks side by side, trimmed to what changes. Without stillpoint, in one file: a Zod schema for the invoice, reads of the proposal and the client, a model call that parses the invoice, and an if statement that sends invoices with tax already in the proposal to a review queue. With stillpoint, in two files: contract.ts holds the same schema and a contract whose fields are that schema and whose check is the same if statement, now returning a message; fulfiller.ts holds a fulfiller for that contract, whose fulfill function makes the same reads and model call and cites the reads each value came from, and one call that runs them. Comments stand in for each definition's name, version, source, description, input, lookups and model configuration.">
</picture>

The image trims each definition to what changes; [the full example](examples/quickstart/) shows everything and runs as written.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/outcome-dark.svg">
  <img src="docs/assets/outcome-light.svg" alt="Illustrative comparison of 150 invoice runs. Today: one check, then two; flags missed are unknown, so a person reviews all 150. With stillpoint: 2 flags missed in the first 50 runs became a second check, then none; after promotion to auto for runs 101 to 150, a person reviews only the 9 flagged runs and 2 spot checks, 111 in all.">
</picture>

A new step starts at assist, so a person approves each run until they promote it. To have an agent fill the same step over MCP, serve its contract from your project's folder with `npx stillpoint serve contract.ts`. [Using stillpoint](docs/usage.md#over-mcp) gives the MCP client's configuration and covers the rest.

## Where it fits

Any AI step that ends in something a person can judge: a record such as an invoice line or a CRM update, a draft that has to get its facts right, an action such as a payment. It fits poorly where there's no finished output, where volume is high and stakes are low, or where nobody can say what right is.

## Status and limits

<!-- status:start -->
Version 0.7.0, a reference implementation: tested, with no promise of support, and not on npm yet.
<!-- status:end -->

- Promotion and demotion are always a person's call. stillpoint builds the case; it never moves a step on its own.
- Checks catch only what they're written to catch. A wrong value no check covers gets through until a reviewer or a spot check finds it.
- Checks that are too eager cost reviewers time: every false alarm is a run a person reads for nothing.
- A reviewer's name is taken on trust, so an agent with a shell and the ledger could approve its own work. Keep that boundary outside stillpoint.
- Claude Code and Gemini CLI have each filled the expense split end to end over MCP; other clients haven't been tried.

CI runs the check evals on every push and scores the committed agent-eval runs again, with no model. The example contracts use synthetic inputs, and none has been promoted yet; [outcomes](docs/outcomes.md) has the measured results.

## Docs

- [How it works](docs/how-it-works.md): the loop, the two numbers, and what each piece is for.
- [Using stillpoint](docs/usage.md): the full API, the CLI and serving over MCP.
- [DESIGN.md](DESIGN.md): why each piece is built as it is, and what's out of scope.
- [Outcomes](docs/outcomes.md): measured results on the example contracts.
- [Roadmap](docs/roadmap.md): each milestone's acceptance boxes, with their evidence.

## Development

```sh
npm ci          # also builds dist/, as a git install does
npm run check   # strict tsc, Biome, fingerprints, unit, end-to-end, package and eval tests
```

Node 24.11 or later. See [CLAUDE.md](CLAUDE.md) for the layout and conventions.

## License

[MIT](LICENSE)
