# Roadmap

stillpoint is built in six milestones. Each ends with a review against its boxes, and every
milestone from M2 on ends with a release. A box is ticked only with its evidence: the command
that shows it and that command's result. Boxes marked "Build only" hold the build to its own
rules and aren't features.

"The call-out", where it appears below, is the note that a population run by a client we don't
control can regress unpredictably, because its model, prompt and tools can change without
notice.

## M1: Contracts and checks

- [x] `defineContract` with extracted and derived fields, checks as plain objects (`severity`,
      `covers`, `gate`, `run`), the `lookup` helper, the fixed validation stages and the two
      built-in checks

      Evidence: `npm test`: 21 files, 366 tests pass, among them `src/contract/` and
      `src/validate/`.
- [x] A contract's Zod fields produce the JSON Schema of its `offer` tool

      Evidence: `npm run evals`: 167 tests pass; `evals/offer-schemas.test.ts` matches each
      example's schema to `evals/schemas/<name>.json`.
- [x] All four example contracts exist, each with synthetic fixtures and at least 10 golden
      offers covering settled, blocked and review

      Evidence: `jq -r .expected.route examples/*/golden/*.json` per example: donor letter 24
      (5 settled, 4 review, 15 blocked), expense split 16 (3, 4, 9), invoice 20 (3, 5, 12),
      meeting actions 22 (3, 5, 14).
- [x] Check evals pass in CI: every golden offer gets its expected findings and outcome

      Evidence: CI run 47561851438 on `58ae9d2`, a push: the `evals` job runs `npm run evals` on
      Node 24.22.3, and 158 tests pass
      (https://github.com/prof197/stillpoint/actions/runs/47561851438).
- [x] Break-one-field tests prove every `covers` claim: each check fires on some break of every
      field it covers, and never on a field it doesn't

      Evidence: `npm run evals`: "break-one-field proves every covers claim" passes for all four
      examples; `evals/break-one-field.test.ts` shows a wrong claim caught in each direction.
- [x] Fields no check covers are reported as unchecked

      Evidence: `npm test`: `src/validate/validate.test.ts` passes, including the property that
      `unchecked` is exactly the fields no check covers; `npm run evals`:
      `evals/coverage.test.ts` passes, writing unchecked fields into the coverage report.
- [x] Every finding names its check and that check's kind (built-in or contract), so judgment
      joins in M5 without changing the finding's shape

      Evidence: `npm run evals`: the golden runner requires `checkKind` on every finding and
      passes; `examples/donor-letter/quickstart.test.ts` pins one finding's full shape.
- [x] CI runs tsc in strict mode, Biome and Vitest on every push, on the active and maintenance
      Node LTS lines (22, 24 and 26)

      Evidence: CI run 47561851438 on `58ae9d2`, a push: the `check` jobs on Node 22.23.5,
      24.22.3 and 26.13.1 each pass `npm run typecheck` (strict), `npm run lint` and `npm test`,
      410 tests.
- [x] A contract declares a Zod input, and checks get the run's start time, never the clock

      Evidence: `npm test`: `src/contract/checks.test.ts` pins the check context's keys to
      `input`, `startedAt`, `sources` and `recorded`.
- [x] Build only: the text guard passes on every file and commit message, and no test reaches
      the network

      Evidence: `npm run guard` exits 0 over every tracked file and commit message;
      `test/setup.test.ts` passes, failing any test that opens a socket or calls `fetch`; in CI
      run 47561851438 the `text-guard` job passes over the full history.
## M2: Wrapper, server, ledger, review and first release

- [ ] An MCP server hosting one or more contracts exposes, for each, `start_run`, one tool per
      lookup, `offer`, `submit` and `get_run`
- [ ] A run wrapper fills a contract from the developer's fulfiller (name, configuration,
      function), retries with findings fed back, and stores the fulfiller's configuration hash
      with every run
- [ ] The contract tools mount onto any MCP server, and the README shows hosting them in an
      off-the-shelf one
- [ ] Approve, correct (with override), reject, flag verdicts and change notes are a documented
      library API as well as CLI commands
- [ ] Every lookup result is recorded as a source, and a citation to an unknown source is
      rejected
- [ ] `submit` returns blocked, review or settled by the submit rules, with every reason
      recorded
- [ ] Every population starts at assist, so every run, even one with no findings, waits for a
      person
- [ ] The third blocked submit on a run (set per contract) suspends it for exhaustion and sends
      it to review
- [ ] The ledger refuses updates and deletes, and a run can settle only once (database
      constraint)
- [ ] A fast-check model-based test drives random offers, submits, reviews and corrections. It
      never settles a run twice, never settles over a blocker, never settles a newer offer on an
      older approval, never settles a run at assist without a person, and never lets a run pass
      its blocked-submit limit
- [ ] A scripted MCP client, with no model, reaches every outcome on all four examples in CI
- [ ] The CLI has `review list`, `review show`, `approve` and `correct`. A correction is stored
      as a person's offer, and every review as a labeled case
- [ ] Tried by hand in Claude Code or Claude Desktop, filling the expense split end to end, with
      the transcript in the repo
- [ ] First release: DESIGN.md, an OUTCOMES section, a license and version 0.1.0, tagged
- [ ] Build only: the in-memory and SQLite ledgers pass the same conformance suite; `get_run`
      returns status, reasons and settled values; one server hosts all four examples; reject
      and override are recorded; the run wrapper reaches every outcome with a scripted
      fulfiller; the contract tools run inside an off-the-shelf MCP server over HTTP; flag
      verdicts and before-and-after values are stored

## M3: Generated evals and stats

- [ ] `stats` reports every measure in the stats table, per population
- [ ] Stats from clients we don't control are grouped by client name, major version and label,
      and carry the call-out
- [ ] An agent-eval harness runs the golden inputs through the run wrapper with at least two
      model providers (or two vendors' CLIs, headless), and scores each case in the four cells
      (good settlement, wrong but valid, false alarm, caught)
- [ ] The README results table covers each contract and client, wrong-but-valid first, with the
      cost of a full run under the spend cap
- [ ] The agent-eval ledgers are committed. A CI replay job rebuilds the results table with no
      key, and fails when a check change moves a case
- [ ] Every labeled case is exported to a file in the repo, and each correction waits in the
      eval backlog until a person files it
- [ ] A correction filed as a check eval is committed with the check that catches it, and stays
      as that check's regression test
- [ ] Approved cases join the agent-eval inputs, so the agent evals grow with every review
- [ ] A release, with the agent-eval results table in OUTCOMES
- [ ] Build only: no test calls a model, and no run can pass the spend cap

## M4: Promotion

- [ ] Runs are grouped into populations by contract version and by client name, major version
      and label; a new contract version or major client version starts a new population at
      assist
- [ ] `promote show` builds the case from the ledger: coverage, then agreement on the runs with
      no findings with a Beta lower bound and the rule-of-three table, then recency and the
      corrections
- [ ] A case for a client we don't control carries the call-out and shows the previous major
      version's evidence beside its own, never pooled, and marks minor-version changes
- [ ] `promote`, `keep` and `demote` record a named person, their reason and the case they saw;
      no rung changes without one
- [ ] At auto, runs with no findings settle without review, and anything flagged, blocked or
      submitted `as_is` still waits for a person
- [ ] At auto, a per-contract share of clean runs (1 in 20 by default) still goes to review as a
      spot check; settlement is final, with no late corrections
- [ ] The model-based test covers rungs: no run at assist settles without a person, and no rung
      changes without a recorded decision
- [ ] Stats give the readings, each linked to its runs and none changing a contract by itself: a
      field corrected often with no check covering it, corrections citing facts the lookups
      lack, a flag reviewers mostly mark wrong, a blocker people often override, and rising
      corrections in spot checks at auto
- [ ] On the committed eval ledgers, the expense split's case supports promotion and the
      invoice's doesn't yet, because freight is still corrected, and each case shows why
- [ ] Tried by hand in a second vendor's client (Gemini CLI or Codex), filling the expense split
      end to end, with the transcript in the repo
- [ ] A release, with promotion in DESIGN.md and OUTCOMES

## M5: Judgment

- [ ] A contract can declare one judgment: questions with typed answers (yes/no or a short list
      of choices), one call to a model the contract pins, and a judge that turns the answers
      into findings
- [ ] The judge sees the answers and the judged values together, so it can score them or read
      them one by one, and a threshold can depend on the work; it returns flag or info findings
      and can't return a blocker
- [ ] Judgment runs only at a submit with no blockers, and never on a person's correction
- [ ] Answers are cached by the questions, the model and a hash of the values read, so replay
      and CI never call a model; each judge is tested with fixed answers
- [ ] Info findings are recorded and shown but never route a run, so a new judgment can run in
      shadow until its agreement with people is known
- [ ] The promotion case lists judged fields apart from code-checked and unchecked ones
- [ ] Labeled cases show how often each question's answer agreed with the person, and a
      question people often overrule is flagged for rewording or dropping
- [ ] The donor letter gains its judgment, with no slack for large gifts, and its case moves
      tone from unchecked to judged
- [ ] Each run records what its judgment cost, and `stats` reports it per population
- [ ] A release

## M6: Dependencies, fulfiller swaps and approved acts

- [ ] Contracts declare dependencies, and an offer on a contract whose dependencies haven't
      settled is refused
- [ ] A downstream run names its upstream run, and stillpoint fills that part of its input from
      the upstream settlement
- [ ] Downstream evidence counts only runs whose upstream fields were accepted unchanged
- [ ] A labeled case replays offline: its recorded lookup results are served again, so any
      fulfiller sees the same inputs
- [ ] A cheaper fulfiller fills a contract only after it reproduces the accepted values on the
      generated evals; it then starts at assist, with its replay result in its promotion case
- [ ] The expense split compiles down to plain code that reproduces every generated eval
- [ ] An irreversible act runs only with an approval bound to a hash of its exact payload, and
      removing that guard makes a test fail
- [ ] A release
