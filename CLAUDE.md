# CLAUDE.md

stillpoint is a TypeScript library for agent work contracts: a contract declares the fields a
finished piece of work must contain and the checks that judge it; any MCP client or the
developer's own code fills it; a person settles what the checks can't; and every review is kept
as an eval case. `docs/roadmap.md` lists the milestones and their acceptance boxes.

## Commands

```sh
npm ci                 # install the locked dependencies
npm run check          # typecheck, Biome, fingerprints, unit tests and evals: every commit passes this
npm run typecheck      # tsc, strict, no emit
npm run build          # emit dist/ (npm ci and git installs run it through prepare)
npm run lint           # Biome lint and format check, warnings included (npm run format fixes)
npm test               # the unit tests, once
npm run evals          # the check evals: golden offers, break-one-field, coverage reports
npm run replay         # the committed agent-eval runs scored again, each under its version's current checks, no key
npm run replay -- --write   # after a deliberate check change: rewrite results.json, README's table and its notes in docs/outcomes.md
npm run gates          # each committed run's first offer re-judged under schema, citations and stillpoint, no key
npm run gates -- --write    # after the runs or a check change: rewrite the gate comparison
npm run promotion      # each population's promotion case built from the committed eval ledgers, no key
npm run promotion -- --write   # after the runs, a check change or a change to the case: rewrite the report
npm run evidence       # the charts and evidence page built from the committed eval ledgers, no key
npm run evidence -- --write   # after the runs, a check change or a change to the charts: rewrite them
npm run fingerprints   # each example contract's and fulfiller's code against stillpoint.lock.json
npm run fingerprints -- --write   # record a new entry or a raised version
npm run stillpoint -- <command>   # the CLI from source: serve, review, approve, correct, reject, replay
npx vitest run evals -u   # rewrite evals/coverage/ after a deliberate change to checks or covers
npx vitest <pattern>   # one test file or folder, watching
npm run guard          # the text guard: private terms and home paths in tracked files and commit messages
npm run release -- <version> --title <words> --push   # tag a clean main HEAD that just passed the check

git config core.hooksPath .githooks          # run the guard and npm run check before each commit, once per clone
git config textguard.termsFile <path>        # the guard's local terms file, relative to the main checkout
```

The guard refuses personal and private terms, which are kept out of the repository, and any
absolute home-directory path; it reports where a match is, never the term. CI reads the terms
from the `TEXT_GUARD_TERMS` repository secret. Locally the guard reads the file that
`textguard.termsFile` names; git config is shared by every worktree of a clone. CI runs the
guard on every push and on pull requests from this repository. A pull request from a fork gets
no secrets, so the guard would have no terms: its job is skipped there, and the push to main
after a merge runs it on the merged commit.

## Layout

| Path               | Holds                                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/contract/`    | `defineContract`, field kinds, `lookup`, sources and citations, check and finding types, the `Validate` type, fixture and golden-offer formats                                                                                                                                                                                                          |
| `src/validate/`    | The validation stages, built-in checks, the gate, coverage                                                                                                                                                                                                                                                                                              |
| `src/schema/`      | The `offer` tool's JSON Schema, from the contract's Zod fields                                                                                                                                                                                                                                                                                          |
| `src/ledger/`      | The append-only `Ledger`: event schemas, the interface, the in-memory ledger, the conformance suite every ledger passes, population keys; SQLite under `sqlite/`                                                                                                                                                                                        |
| `src/loop/`        | The run and review API: its types, the submit route and rules, offer merging                                                                                                                                                                                                                                                                            |
| `src/server/`      | The MCP contract tools: their schemas and names, and the tools that mount onto any MCP server                                                                                                                                                                                                                                                           |
| `src/run/`         | The run wrapper and fulfiller identity; resuming a refilled run; replaying a labeled case offline and qualifying a fulfiller on the replays                                                                                                                                                                                                             |
| `src/judgment/`    | Judgment sources: the provider calls that answer a judgment, the answer cache, and what a call costs                                                                                                                                                                                                                                                    |
| `src/cli/`         | The `stillpoint` command, one file per command under `commands/`; not exported from the library                                                                                                                                                                                                                                                         |
| `src/cases/`       | Exported case files, the eval backlog and filing, agent-eval inputs from cases, judging and scoring a case again                                                                                                                                                                                                                                        |
| `src/stats/`       | The stats report, read from the ledger at an instant; the readings under `readings/`, which only read it                                                                                                                                                                                                                                                |
| `src/acts/`        | Irreversible acts: an approval bound to a hash of the exact payload, and the runner that performs an act only under one, once its inputs have settled                                                                                                                                                                                                   |
| `src/promotion/`   | Rung decisions and their rules; the promotion case under `case/`, built from the ledger at an instant                                                                                                                                                                                                                                                   |
| `examples/<name>/` | One example contract: `contract.ts`, its synthetic data and lookups, `fixtures/*.json`, `golden/*.json`, and a README naming the rules it implements                                                                                                                                                                                                    |
| `evals/`           | The golden runner, break-one-field and the coverage report (`evals/coverage/`); the agent-eval harness (`agent/`), replay (`replay/`), the gate comparison and its bar (`gates/`), the promotion cases (`promotion/`), the charts and evidence page (`evidence/`), the check-eval runner (`cases/`), the qualification eval and its report (`qualify/`) |
| `scripts/`         | The text guard and the release script                                                                                                                                                                                                                                                                                                                   |
| `test/e2e/`        | The scripted MCP client and scripted fulfillers                                                                                                                                                                                                                                                                                                         |
| `test/`            | The Vitest setup (no network, fixed seed) and repo-wide tests: layering, docs                                                                                                                                                                                                                                                                           |
| `docs/`            | The roadmap, how it works, the usage guide, outcomes, the client trials, and the charts and evidence page `npm run evidence` writes                                                                                                                                                                                                                     |

**main** is the default branch and whoever works on it; a **lane** is a parallel line of work on
its own branch, in its own git worktree. Only main edits `package.json`, the lockfile, `tsconfig.json`, CI and `src/contract/`. A
milestone opens with one step on main that fixes the interfaces in `src/contract/`; lanes then
build against them, each in its own worktree and folders.

## Conventions

- TypeScript strict with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`, ESM, Node
  24.11 or later.
  Relative imports carry their `.ts` extension, and only erasable syntax is used (no enums,
  namespaces or parameter properties), so Node runs any file by stripping types.
- Examples and evals import the library as `stillpoint`, the way a user would, never by a
  relative path into `src/`.
- Zod at every boundary: contract fields and inputs, lookup arguments and results, tool inputs,
  and every file format.
- The layering rule: `src/contract/` imports nothing else of ours; `src/validate/` and
  `src/schema/` import only `src/contract/`; `src/` never imports `examples/`, `evals/`,
  `scripts/` or `test/`; an example imports no other example. `test/layering.test.ts` enforces
  it; a new layer adds its row there in its milestone's main step.
- A change to a contract's code (its module or anything it imports relatively) raises its
  version, and so does a change to a fulfiller's code, up to the contract modules it imports.
  The fingerprint ignores formatting, comments and the synthetic data read from JSON.
- Checks are pure: they read the offer's values and their context (the run's input, recorded
  lookups and start time), never the clock, the network or a lookup called live.
- No LLM or agent framework (LangChain, LangGraph, agent SDKs).
- Never weaken a test, threshold or eval to get to green.
- The boxes in `docs/roadmap.md` change only when one is ticked with its evidence: the command
  and its result. Never reword, drop or weaken a box; propose the change instead.
- Every number in README.md, DESIGN.md or docs/outcomes.md comes from a committed eval output, with
  the command that reproduces it. A number drafted ahead of its measurement is written as the token
  `{{measured}}`; `test/docs.test.ts` fails while any remain, so a draft number can't ship.
- Tests never reach the network or a model; `test/setup.ts` fails any test that tries.
- Property tests run with a fixed fast-check seed (`test/setup.ts`), so the evals and the
  committed coverage report come out the same on every run. Set `FC_SEED` to explore others.
- Live model calls are opt-in and run by hand, only after the maintainer approves a dry-run estimate
  of their cost.
- Secrets come only from the environment. `.env` files are never committed.
- Fixtures that aren't real records are visibly synthetic: invented names, ids like `trip-001`,
  round amounts where precision doesn't matter.
- Dependencies are pinned exactly, with the lockfile committed, and added only after they're
  agreed. Zod is a peer dependency, so contracts and the library share one copy. better-sqlite3
  is an optional peer dependency: only `stillpoint/sqlite` and the CLI's ledger commands load it.
- The package ships `dist/`, built by `prepare` and never committed: Node won't strip types
  under `node_modules`.
- Comments explain why, not what.
- In a lane, edit only the files the lane owns. A change to a shared file is asked of main,
  which commits it on its own; the lanes then rebase.
- Conventional Commits (`feat`, `fix`, `test`, `docs`, `ci`, `chore`), one idea each, and every
  commit passes `npm run check`. The subject is imperative and at most 72 characters; the body
  gives the engineering reason: the tradeoff, the measurement, the alternative rejected.
- History stays linear: lanes rebase onto main, and main fast-forwards.
- A release is tagged only by `npm run release`, never by hand: it tags a clean HEAD on main
  whose declared versions match, after the full check passes on it.
