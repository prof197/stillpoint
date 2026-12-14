# Roadmap

stillpoint is built in eight milestones. Each ends with a review against its boxes, and every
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

- [x] An MCP server hosting one or more contracts exposes, for each, `start_run`, one tool per
      lookup, `offer`, `submit` and `get_run`

      Evidence: `npx vitest run test/e2e`: `stdio.test.ts` "hosts every example's tools on one
      server" passes, listing each example's `start_run`, lookup tools, `offer`, `submit` and
      `get_run` over stdio; `npm test`: `src/server/mount.test.ts` "lists every tool of two
      contracts hosted on one server" passes.
- [x] A run wrapper fills a contract from the developer's fulfiller (name, configuration,
      function), retries with findings fed back, and stores the fulfiller's configuration hash
      with every run

      Evidence: `npm test`: `src/run/run.test.ts` passes 21 tests, among them "feeds a blocked
      submit's findings back, then settles"; `test/e2e/fulfillers.test.ts` "records the
      fulfiller's identity and configuration hash on run_started" passes on all four examples.
- [x] The contract tools mount onto any MCP server, and the README shows hosting them in an
      off-the-shelf one

      Evidence: `npm test`: `test/e2e/http.test.ts` "fills a run to settled at review over
      HTTP" passes, with the tools mounted onto the MCP SDK's own server; `test/readme.test.ts`
      "quotes test/e2e/http-host.ts exactly as the tested file has it" passes, so the README's
      hosting example is the code that test runs.
- [x] Approve, correct (with override), reject, flag verdicts and change notes are a documented
      library API as well as CLI commands

      Evidence: `npm test`: `src/loop/loop.test.ts` passes its approve, correct and reject
      tests, among them "records a verdict on each flag the person cleared" and "settles over a
      standing blocker with an override, and records it"; `src/cli/decide.test.ts` passes 20
      tests of `approve`, `correct` (notes, verdicts, `--override`, `--cite`) and `reject`.
      README's Reviewing section documents both, and names the library's review API
      (`waiting`, `show`, `approve`, `correct`, `reject`) that the CLI is a thin layer over.
- [x] Every lookup result is recorded as a source, and a citation to an unknown source is
      rejected

      Evidence: `npm test`: `src/loop/loop.test.ts` "records each result whole as a numbered
      source and returns it" and "blocks a citation to a source the run never recorded" pass;
      `test/e2e/stdio.test.ts` routes the expense split's `blocked-unrecorded-source` golden
      offer as blocked.
- [x] `submit` returns blocked, review or settled by the submit rules, with every reason
      recorded

      Evidence: `npm test`: `src/loop/loop.test.ts` passes its 7 submit tests, among them
      "gives every flag its own reason, beside as is and assist";
      `src/loop/reasons.test.ts` passes; `test/e2e/stdio.test.ts` routes all 82 golden offers
      over stdio as each expects.
- [x] Every population starts at assist, so every run, even one with no findings, waits for a
      person

      Evidence: `npm test`: the conformance test "starts every population at assist" passes for
      the in-memory and SQLite ledgers; `src/loop/loop.test.ts` "sends a clean run to a person
      at assist, and the run takes no more work" passes.
- [x] The third blocked submit on a run (set per contract) suspends it for exhaustion and sends
      it to review

      Evidence: `npm test`: `src/loop/loop.test.ts` passes "sends the run to a person on the
      blocked submit that reaches the limit" and "takes each contract's own limit";
      `test/e2e/stdio.test.ts` "suspends a run for exhaustion at its blocked-submit limit"
      passes on all four examples.
- [x] The ledger refuses updates and deletes, and a run can settle only once (database
      constraint)

      Evidence: `npm test`: `src/ledger/sqlite/schema.test.ts` passes "refuses to update or
      delete an event" and "refuses a second settlement, whatever the conflict clause", both
      written with raw SQL; `src/ledger/sqlite/ledger.test.ts` "can't be rewritten with raw SQL
      beneath the class" passes.
- [x] A fast-check model-based test drives random offers, submits, reviews and corrections. It
      never settles a run twice, never settles over a blocker, never settles a newer offer on an
      older approval, never settles a run at assist without a person, and never lets a run pass
      its blocked-submit limit

      Evidence: `npm test`: `src/loop/model.test.ts` "never breaks the five rules" passes with
      the fixed seed, checking each rule against the ledger's history and failing if any outcome
      it guards was never reached.
- [x] A scripted MCP client, with no model, reaches every outcome on all four examples in CI

      Evidence: CI run 47671732735 on `1246c98`, a push: the `check` jobs on Node 22.23.5,
      24.22.3 and 26.13.1 each pass `test/e2e/stdio.test.ts`, 89 tests: every golden offer
      routed blocked, review or settled on approval, and an exhausted run on each example; 758
      tests in all (https://github.com/prof197/stillpoint/actions/runs/47671732735).
- [x] The CLI has `review list`, `review show`, `approve` and `correct`. A correction is stored
      as a person's offer, and every review as a labeled case

      Evidence: `npm test`: `test/e2e/review-cli.test.ts` passes 8 tests on the ledger the
      server wrote, among them "settles an exhausted run by a correction that overrides its
      blocker" and "keeps every review as a labeled case"; `src/loop/loop.test.ts` "stores the
      person's values as their offer, records each change, and settles" passes.
- [x] Tried by hand in Claude Code or Claude Desktop, filling the expense split end to end, with
      the transcript in the repo

      Evidence: [docs/trials/claude-code-expense-split.md](trials/claude-code-expense-split.md):
      Claude Code 2.1.337 fills trip-001 over MCP, a person approves it with `stillpoint
      approve`, and `get_run` reads it back settled; the same transcript shows a malformed
      lookup, an exhausted run and a schema finding on trip-002.
- [x] First release: DESIGN.md, an OUTCOMES section, a license and version 0.1.0, tagged

      Evidence: [DESIGN.md](../DESIGN.md), the README's Outcomes section and the MIT
      [LICENSE](../LICENSE); `package.json` and `STILLPOINT_VERSION` are 0.1.0, which
      `test/version.test.ts` holds equal; `git tag v0.1.0` marks this commit, pushed with it
      (`git ls-remote --tags origin v0.1.0`).
- [x] Build only: the in-memory and SQLite ledgers pass the same conformance suite; `get_run`
      returns status, reasons and settled values; one server hosts all four examples; reject
      and override are recorded; the run wrapper reaches every outcome with a scripted
      fulfiller; the contract tools run inside an off-the-shelf MCP server over HTTP; flag
      verdicts and before-and-after values are stored

      Evidence: `npm test`: the 14 conformance tests pass for `MemoryLedger`, `SqliteLedger` in
      a file and `SqliteLedger` in memory, among them "writes a settled correction with its
      changes, notes, verdicts and override"; `src/loop/loop.test.ts` "shows a run's view,
      latest draft and whole history" and "closes a run in review without settling it" pass;
      `test/e2e/stdio.test.ts` "hosts every example's tools on one server" and
      `test/e2e/fulfillers.test.ts` (20 tests, every outcome on all four examples) pass;
      `test/e2e/http.test.ts` passes over HTTP.
## M3: Generated evals and stats

- [x] `stats` reports every measure in the stats table, per population

      Evidence: `npm test`: `src/stats/stats.test.ts` passes 25 tests, one or more per
      measure, among them "puts each run in one place, and tells abandoned from open at the
      instant read" (outcome mix), "judges each run by its first agent offer, and counts only
      agent offers made" (first-offer pass rate and offers per settlement), "lists every declared
      check at each field it can fire on when the contract is given" (findings by check and
      field), "gives each field a person-corrected rate per contract version, by source" (review
      and correction rates, the convergence curve), "counts a settled value whose citations at or
      under its path all name supplied text" (supplied-only values), "keeps automated reviews
      apart from persons' in every count" (labeled cases and flag verdicts), "reports the rung and
      leaves spot checks undefined until promotion" and "tells numbers, text, lists, filled values
      and other changes apart" (kinds of change); `src/cli/stats.test.ts` "prints each
      population's block from the ledger it opens, the client's as labeled" passes.
- [x] Stats from clients we don't control are grouped by client name, major version and label,
      and carry the call-out

      Evidence: `npm test`: `src/stats/stats.test.ts` "groups by client name, major version and
      label, each with the call-out", "counts the minor version as major while the major is 0",
      "warns when one population pools several full client versions, naming them" and "shows a
      client population with the call-out, as labeled, and rates as n of m" pass.
- [x] An agent-eval harness runs the golden inputs through the run wrapper with at least two
      model providers (or two vendors' CLIs, headless), and scores each case in the four cells
      (good settlement, wrong but valid, false alarm, caught)

      Evidence: `npm run replay`: "No case moved." over 300 committed runs from three
      providers (Anthropic, OpenAI and Google, a mid and a cheap model each), ten inputs per
      contract, each run's case scored in the four cells; `npm run evals`:
      `evals/agent/harness.test.ts` "runs, reviews and scores each input, and writes what replay
      reads back" passes; `npm test`: `src/cases/score.test.ts` passes a test for each cell.
- [x] The README results table covers each contract and client, wrong-but-valid first, with the
      cost of a full run under the spend cap

      Evidence: README's Agent evals table has a row per contract (per version where there are
      two) and provider, with Wrong but valid as its first cell, and ends "A full run of each
      contract's latest version, 240 runs in 270 attempts, cost $3.28 at the list prices it used,
      under the $40.00 spend cap"; `npm run evals`: `evals/replay/replay.test.ts` "rebuilds
      README.md's results table exactly" passes.
- [x] The agent-eval ledgers are committed. A CI replay job rebuilds the results table with no
      key, and fails when a check change moves a case

      Evidence: the 330 run ledgers are under [`evals/agent/ledgers/`](../evals/agent/ledgers/);
      CI run 47702219651 on 8494613: the replay job, which has no key, prints "No case moved.";
      `npm run evals`: `evals/replay/moved.test.ts` "fails the check, naming the moved case" and
      "lists every case an added check newly objects to, a case staying in its cell included"
      pass.
- [x] Every labeled case is exported to a file in the repo, and each correction waits in the
      eval backlog until a person files it

      Evidence: `npm test`: `src/cli/evals.test.ts` "writes every case of the contracts given and
      says what it wrote" and "holds a person's correction until it's filed, then drops it" pass;
      `src/cases/folder.test.ts` "writes each case beside its contract's module as sorted,
      two-space JSON" and "lists unfiled corrections oldest first, judging each by the checks as
      they stand" pass. No example has a case file yet: every committed run was reviewed by the
      automated reviewer, and no person has reviewed one.
- [x] A correction filed as a check eval is committed with the check that catches it, and stays
      as that check's regression test

      Evidence: `npm test`: `src/cases/folder.test.ts` "files a check eval only once a check of
      the current contract catches the case" passes; `npm run evals`:
      `evals/cases/regression.test.ts` "passes a check eval while its check still catches the
      case" and "fails, naming the case and its check, once a change stops the check catching it"
      pass, and "the committed cases" holds each example's cases folder to its contract.
- [x] Approved cases join the agent-eval inputs, so the agent evals grow with every review

      Evidence: `npm test`: `src/cli/evals.test.ts` "from a person's approval, and from a
      correction once it's filed as an agent eval" passes, exporting cases and reading them back
      as inputs with the two calls the harness's `readInputs` makes on each example's `cases/`;
      `src/cases/inputs.test.ts` passes 7 tests, among them "takes nothing from an automated
      approval, an unfiled correction or a reject".
- [x] Each committed run's first offer is re-judged under schema only, schema plus citations, and
      full stillpoint. For each contract and provider, the report shows the wrong first offers each
      gate stops and the false alarms it adds, and the runs that were wrong at first, drew a
      finding and ended right. CI rebuilds it with no key.

      Evidence: [`evals/gates/report.md`](../evals/gates/report.md), from `npm run gates`: 274
      first offers by contract, provider and model, each gate's wrong offers stopped and false
      alarms added, and 16 runs fixed after a finding; CI run 47702219651 on 8494613: the replay
      job, which has no key, runs `npm run gates`, which fails on a stale report (`npm run evals`:
      `evals/gates/gates.test.ts` "fails on a stale report and --write rewrites it" passes).
- [x] OUTCOMES states the comparison against the bar committed before the first live run,
      whichever way it comes out.

      Evidence: README's "The gate comparison, against its bar" states the bar's verdict, "too
      few errors to judge; the inputs were too easy", with 18 wrong first offers the schema
      accepted against the 20 it needs; the [bar](../evals/gates/README.md) was committed in
      99a9de8 at 18:04 UTC, before the first full run's ledgers, stamped from 18:55 UTC.
- [x] A release, with the agent-eval results table in OUTCOMES

      Evidence: the results table is in README's Outcomes, under Agent evals; `package.json` and
      `STILLPOINT_VERSION` are 0.2.0, which `test/version.test.ts` holds equal; `git tag v0.2.0`
      marks this commit, pushed with it (`git ls-remote --tags origin v0.2.0`).
- [x] Build only: no test calls a model, and no run can pass the spend cap

      Evidence: `npm test`: `test/setup.test.ts` "refuses fetch" and "refuses sockets, which
      http clients use" pass, and every test runs behind that block; `npm run evals`:
      `evals/agent/budget.test.ts` passes 10 tests, among them "allows a call whose worst case
      fits, and refuses one that could pass the cap" and "refuses before the request is sent:
      fetch is never called", and `evals/agent/harness.test.ts` "never retries the spend cap, and
      sends nothing past it" passes. The live runs spent $3.8228 of the $40 cap
      ([`evals/agent/spend.jsonl`](../evals/agent/spend.jsonl)).
## M4: Promotion

- [x] Runs are grouped into populations by contract version and by client name, major version
      and label; a new contract version or major client version starts a new population at
      assist

      Evidence: `npm test`: `src/cli/rungs.test.ts` "a promotion holds for its population alone:
      a new contract version or client major starts at assist", "counts a 0.x client's minor
      version as its major" and "starts a fulfiller's new version or configuration at assist"
      pass.
- [x] `promote show` builds the case from the ledger: coverage, then agreement on the runs with
      no findings with a Beta lower bound and the rule-of-three table, then recency and the
      corrections

      Evidence: `npm test`: `src/promotion/case/bound.test.ts` passes 7 tests, among them
      "matches the reference values" and "takes 149 clean runs, all agreed, to claim 98%";
      `src/promotion/case/build.test.ts` "counts each reviewer kind on its own row, never pooled,
      naming the approvers", "names the fields nothing checks and the checks on the rest",
      "reads the ledger as it stood at the instant given" and "formats the case in the order
      it's read" pass; `src/cli/case.test.ts` "prints the case read now, then the hash a
      decision names" passes, and `test/e2e/promotion.test.ts` "shows the case read now and
      promotes on its hash, and only on that hash" runs it on a ledger a real server wrote.
- [x] A case for a client we don't control carries the call-out and shows the previous major
      version's evidence beside its own, never pooled, and marks minor-version changes

      Evidence: `npm test`: `src/promotion/case/build.test.ts` "carries the call-out, marks minor
      versions and shows the previous major beside" passes.
- [x] `promote`, `keep` and `demote` record a named person, their reason and the case they saw;
      no rung changes without one

      Evidence: `npm test`: `src/promotion/decide.test.ts` passes 13 tests, among them "records
      the named person, their reason and the case they read, and moves the rung" and its
      refusals ("when the hash named isn't the case's now", "when another decision is recorded
      between reading the rung and deciding"); `src/cli/rungs.test.ts` "leaves every population
      at assist through any runs, reviews and settlements" passes; the ledger conformance suite
      holds both ledgers to the decision rules; `test/e2e/promotion.test.ts` "demotes on a fresh
      case, after which a clean run waits for a person again" reads the two decisions back from
      SQLite.
- [x] At auto, runs with no findings settle without review, and anything flagged, blocked or
      submitted `as_is` still waits for a person

      Evidence: `npm test`: `src/loop/loop.test.ts` "settles a clean run at auto, info findings
      and all" and "still sends flagged, as is and exhausted runs to a person, and doesn't count
      them" pass; `test/e2e/promotion.test.ts` "settles clean runs at auto, while flagged and
      as_is runs still wait" passes through the server over stdio.
- [x] At auto, a per-contract share of clean runs (1 in 20 by default) still goes to review as a
      spot check; settlement is final, with no late corrections

      Evidence: `npm test`: `src/loop/loop.test.ts` "sends every 20th clean run to a person, with
      its reason explained, and settles the rest", "takes each contract's own share", "picks one
      spot check when two runs of a population submit at once" and "is final: a run that settled
      on its own takes no review" pass; `test/e2e/promotion.test.ts` "sends one clean run in 20
      at auto to a person as a spot check" and "holds settlement final at auto: a run settled
      with no person can't be approved or rejected" pass.
- [x] The model-based test covers rungs: no run at assist settles without a person, and no rung
      changes without a recorded decision

      Evidence: `npm test`: `src/loop/model.test.ts` "never breaks the rules, at either rung"
      passes over 300 sequences, with promote, keep and demote among its commands; each of 13
      deliberate bugs, among them a run settling at assist and a rung read from the first
      decision instead of the last, was put in alone and caught.
- [x] Stats give the readings, each linked to its runs and none changing a contract by itself: a
      field corrected often with no check covering it, corrections citing facts the lookups
      lack, a flag reviewers mostly mark wrong, a blocker people often override, and rising
      corrections in spot checks at auto

      Evidence: `npm test`: `src/stats/readings/readings.test.ts` passes 23 tests, one that
      fires and one that doesn't for each reading, each checking the runs it links; "never
      reaches a ledger's append or decide, from readings or from stats" and "runs on a view
      whose methods are only the read ones" pass, and "puts each population's readings in its
      stats and its block, each with its runs" shows them in `stats`.
- [x] On the committed eval ledgers, each example's case shows why it does or doesn't support
      promotion, with no outcome assumed in advance

      Evidence: `npm run promotion` exits 0 locally and in CI run 47713053772, building all 30
      populations' cases into the committed [report](../evals/promotion/report.md), each with
      what it shows for and against promotion; `npm run evals`:
      `evals/promotion/promotion.test.ts` passes 6 tests. Every clean run was approved
      unchanged, and every case shows what holds it back: no person's review, 6 to 10 clean
      runs (a bound of 60.7% to 74.1%), and on all but invoice version 2, fields auto would
      settle unread. The correction made against the withdrawn invoice label is shown and not
      counted.
- [x] A bump keeps its evidence through replay when what the agent sees is unchanged; otherwise
      the previous version's evidence shows beside the new one, never pooled

      Evidence: `npm test`: `src/schema/agent-view.test.ts` "stays the same across a bump that
      changes only the version or the checks" and "changes with a field, a field's description,
      a lookup or the input" pass; `src/promotion/case/build.test.ts` "replays an earlier
      version's runs after a check-only change and lists the moved", "shows a version whose
      agent view changed beside, never pooled, with replay's moved count" and "explains a view
      it can't work out, and carries nothing over" pass. On the eval ledgers, invoice version
      2's cases show version 1 beside, with 38 of its 50 reviewed runs moved.
- [x] The promotion case names every unscored or unchecked field, so whoever promotes knows what
      auto will settle unread

      Evidence: `npm test`: `src/promotion/case/build.test.ts` "names the fields nothing checks
      and the checks on the rest" and "marks withdrawn corrections and counts their fields as
      unjudged on that run" pass; in the [report](../evals/promotion/report.md), each case
      lists what auto would settle unread: `letter`, `transfers`, `items.task` and
      `items.quote` unjudged by the automated reviewer, and invoice version 1's withdrawn
      fields.
- [x] A release, with promotion in DESIGN.md and OUTCOMES

      Evidence: DESIGN.md's Promotion section and README's Promotion section and "Promotion cases
      on the eval ledgers" under Outcomes; `package.json` and `STILLPOINT_VERSION` are 0.3.0,
      which `test/version.test.ts` holds equal; `git tag v0.3.0` marks this commit, pushed with
      it (`git ls-remote --tags origin v0.3.0`).
## M5: Judgment

- [x] A contract can declare one judgment: questions with typed answers (yes/no or a short list
      of choices), one call to a model the contract pins, and a judge that turns the answers
      into findings

      Evidence: `npm test`: `src/contract/judgment.test.ts` passes 12 tests, among them "types
      the judge's answers by each question's schema", "recognizes yes or no and a list of
      choices, and nothing else yet" and "shows the model the questions, the judged values and
      the sources they cite"; `src/judgment/live.test.ts` "asks for the answers as structured
      output, one call, without the key" passes.
- [x] The judge sees the answers and the judged values together, so it can score them or read
      them one by one, and a threshold can depend on the work; it returns flag or info findings
      and can't return a blocker

      Evidence: `npm test`: `src/validate/judgment-stage.test.ts` "records each finding under
      the judgment, naming its questions" and "turns a judge that reports a blocker into a flag,
      never a blocker" pass; `examples/donor-letter/contract.test.ts` "counts a gift of exactly
      $1,000.00 as large, and $999.99 as small" and "records a casual register as info, beside
      any flag" pass.
- [x] Judgment runs only at a submit with no blockers, and never on a person's correction

      Evidence: `npm test`: `src/loop/judged.test.ts` "never judges over a blocker or a gap, and
      never calls the model for them", "doesn't judge an incomplete draft submitted as is" and
      "never judges a correction" pass; `src/validate/judgment-stage.test.ts` "doesn't judge an
      offer a blocker stopped or one missing a field" passes.
- [x] A flag or judgment question can let the agent revise against it; a run that did always
      goes to a person, and the model-based test checks it

      Evidence: `npm test`: `src/loop/rules.test.ts` "sends a revisable judgment flag back the
      same way" and "sends a flag the agent may not revise against to a person" pass;
      `src/loop/judged.test.ts` "goes back to the agent on a revisable judgment flag, then to a
      person at auto" passes; `src/loop/model.test.ts` "never breaks the rules, at either rung,
      judged or not" passes over 300 sequences, holding every run that revised to the `revised`
      reason and a person.
- [x] Answers are cached by the questions, the model and a hash of the values read, so replay
      and CI never call a model; each judge is tested with fixed answers

      Evidence: `npm test`: `src/contract/judgment.test.ts` "keeps its key across a version, and
      changes it with the model, a question or a value" and `src/judgment/caches.test.ts`
      "answers a hit from the cache, at no cost and without a call" pass; `test/setup.ts` fails
      any test that reaches the network, and `test/e2e/judgment.test.ts` answers the judged
      golden offers from their own answers; each judge is tested with fixed answers in
      `examples/donor- letter/contract.test.ts`. CI run 47834445176 passed with no key.
- [x] Recorded runs get their judgment answers once, in a live run under the cap, and the cached
      answers are committed so replay can judge them; a run without answers isn't counted

      Evidence: commit 563c14f committed `evals/judgment/answers.jsonl`, answering the 60
      recorded donor- letter runs live for $0.1212 under the cap, as `evals/agent/spend.jsonl`
      records; `npm run judgments` reports "60 cached, 0 to answer"; `npm test`:
      `src/promotion/case/judgment.test.ts` "judges earlier runs again with recorded answers,
      and doesn't count those without" and `npm run evals`: `evals/promotion/promotion.test.ts`
      "doesn't count earlier runs no answers were given for, and says so" pass.
- [x] Info findings are recorded and shown but never route a run, so a new judgment can run in
      shadow until its agreement with people is known

      Evidence: `npm test`: `src/loop/rules.test.ts` "never routes on info, from a check or the
      judgment" and `src/loop/judged.test.ts` "settles a clean judged run at auto when the
      judgment finds only info" pass.
- [x] The promotion case lists judged fields apart from code-checked and unchecked ones

      Evidence: `npm test`: `src/promotion/case/judgment.test.ts` "lists judged fields apart
      from code- checked and unchecked ones" passes; each donor_thank_you@2 case in the
      [report](../evals/promotion/report.md) shows "judged by the model, not by a check: letter
      (thanksThisGift, readsWarm, register)".
- [x] Labeled cases show how often each question's answer agreed with the person, and a
      question people often overrule is flagged for rewording or dropping

      Evidence: `npm test`: `src/stats/judgment.test.ts` "compares each answer one question at a
      time, people and automated apart", "calls agreement unmeasured, not zero, while no review
      has answered" and "flags a question people overrule at least as often as the default
      threshold" pass; `src/promotion/case/judgment.test.ts` "shows each question's agreement,
      reviews and blind labels on rows of their own" passes; `test/e2e/review-cli.test.ts`
      "takes a person's answers to a judged run only with its contract" records a reviewer's
      answers from the CLI.
- [x] The donor letter gains its judgment, with no slack for large gifts, and its case lists the
      letter as judged, apart from code-checked

      Evidence: `npm test`: `examples/donor-letter/contract.test.ts` "pins its model and asks
      three questions about the letter, none revisable", "counts a gift of exactly $1,000.00 as
      large, and $999.99 as small" and "settles a large gift's letter with no miss" pass;
      [`evals/coverage/donor_thank_you.md`](../evals/coverage/donor_thank_you.md) lists `letter`
      as judged; `npm run promotion` builds the 12 donor_thank_you@2 cases, each listing the
      letter as judged, apart from code-checked.
- [x] Each run records what its judgment cost, and `stats` reports it per population

      Evidence: `npm test`: `src/loop/judged.test.ts` "records the error and its cost, and sends
      the run to a person even at auto" and `src/stats/judgment.test.ts` "adds up each
      population's judged events: calls, cache hits, failures and cost" pass; each of the 59
      judged live runs in `evals/agent/ledgers/donor_thank_you/` records its call's `costUsd`.
- [x] A release

      Evidence: DESIGN.md's Judgment section, README's Judgment section and "Judgment on the
      donor letter" under Outcomes; `package.json` and `STILLPOINT_VERSION` are 0.4.0, which
      `test/version.test.ts` holds equal; `git tag v0.4.0` marks this commit, pushed with it
      (`git ls-remote --tags origin v0.4.0`).
## M6: Dependencies, fulfiller swaps and approved acts

- [x] Contracts declare dependencies; a dependency may set `requirePriorSettlement`, which
      defaults to false

      Evidence: `npm test`: `src/contract/dependencies.test.ts` passes 11 tests, among them "is
      kept on the contract, and resolves with its defaults in the order declared" and "types its
      keys against the input".
- [x] A downstream run names one or more upstream runs. Without `requirePriorSettlement` it
      starts from their offers once they have no blockers, and the linked runs form one chain:
      one review if any run needs a person, each correction on the run that owns the field, one
      settlement for the chain. With it, the downstream run waits for each upstream settlement

      Evidence: `npm test`: `src/loop/chain.test.ts` passes 15 tests, among them "fills the
      input from each run's values, records each as a source, and returns them", "is reviewed as
      one, and settles together once every run is decided", "refills the run downstream of a
      correction, sends it back to its agent, and settles after" and "waits for a run a
      dependency must see settled, and starts from its settlement after";
      `src/loop/chain-model.test.ts` "never settles part of a chain, a stale draft or a run before
      its upstream" passes; `test/e2e/chain.test.ts` "reviews two trips and their netting as one,
      refills on a correction, and settles together" and "starts a netting from two trips' runs
      over start_run, and approves the rest from the CLI" pass, fanning two trips into one
      settle-up in process and over MCP.
- [x] Downstream evidence counts only runs whose upstream fields were accepted unchanged

      Evidence: `npm test`: `src/promotion/case/upstream.test.ts` "counts only runs whose
      upstream fields settled as given, and lists the rest with why" and `test/e2e/chain.test.ts`
      "counts a netting whose trip transfers were corrected, but not one whose trip balances
      were" pass.
- [x] A labeled case replays offline: its recorded lookup results are served again, so any
      fulfiller sees the same inputs

      Evidence: `npm test`: `src/run/replay.test.ts` passes 10 tests, among them "serves the
      case's recorded results again, calling nothing live", "fails a call the case never made,
      and records it as a failed lookup" and "judges from the recorded answers for the request's
      key".
- [x] A cheaper fulfiller fills a contract only after it reproduces the accepted values on the
      generated evals; it then starts at assist, with its replay result in its promotion case

      Evidence: `npm test`: `src/run/qualify.test.ts` "lets a swap fill the contract only while
      its latest replay missed nothing" and `examples/expense-split/swap.test.ts` "is refused
      until a replay reproduces every case, then starts at assist" pass; `npm run evals`:
      `evals/qualify/qualify.test.ts` "then fills the contract as a swap, starting at assist, with
      its replay in its case" passes. With the swap guard taken out of `src/loop/loop.ts` by
      hand, 3 tests fail.
- [x] The expense split compiles down to plain code that reproduces every generated eval

      Evidence: `npm run evals`: `evals/qualify/qualify.test.ts` "reproduces every case" and
      "matches the committed report" pass; [the report](../evals/qualify/report.md) shows
      `plain_splitter`, plain code with no model, reproducing 60 of 60 cases of expense_split
      version 1.
- [x] An irreversible act runs only with an approval bound to a hash of its exact payload, never
      before its inputs settle, and removing either guard makes a test fail

      Evidence: `npm test`: `src/acts/runner.test.ts` "runs an approved act on settled inputs
      once, and records the approval and the attempt", "refuses a payload changed since it was
      approved, calling nothing" and "refuses to perform before every input settles, calling
      nothing" pass on the in-memory and SQLite ledgers, and "the payload's hash is what keeps a
      changed payload from running" and "settlement is what keeps an act from running before its
      inputs settle" build the runner without each guard and see it fail;
      `test/e2e/acts.test.ts` "performs once, on the exact payload approved, and shows the
      record" passes. With the payload guard taken out of the runner by hand, 5 tests fail; with
      the settlement guard taken out, 10 fail.
- [x] A release

      Evidence: DESIGN.md's Chains, Taking over from the agent and Irreversible acts sections;
      README's Chains and Irreversible acts sections, and "The example chain" and "Plain code in
      place of the agent" under Outcomes; `package.json` and `STILLPOINT_VERSION` are 0.5.0,
      which `test/version.test.ts` holds equal; `npm run release -- 0.5.0 --push` tags this
      commit `v0.5.0` after the full check passes on it, and pushes main and the tag together
      (`git ls-remote --tags origin v0.5.0`).
## M7: Judgment questions

- [x] A judgment question can take a scale answer, such as 1 to 5, with a written description for
      each level; agreement with a person counts answers within a stated tolerance

      Evidence: `npm test`: `src/contract/judgment.test.ts` passes 32 tests, among them "refuses
      a scale without a description for every level, or with a tolerance that spans it" and
      "agrees within a scale's tolerance, and exactly for every other kind";
      `src/stats/judgment.test.ts` "counts exact matches and matches within the tolerance, and
      overrules only beyond it" and "reads a scale question as overruled only by answers beyond
      its tolerance", and `src/promotion/case/judgment.test.ts` "shows a scale question's
      agreement exactly and within its tolerance" pass.
- [x] Every judgment question carries written criteria, and a choice question's options are
      mutually exclusive

      Evidence: `npm test`: `src/contract/judgment.test.ts` "refuses a choice with fewer than two
      options, or an option without a definition", "names the criteria and choice definitions a
      current version must give" and "shows the model each question's criteria and what each
      answer means" pass; `src/cli/check.test.ts` "refuses a current version's question without
      criteria or choice definitions, never a frozen one's" passes, and `npm run fingerprints`
      runs that check on every example in the pre-commit hook and CI. DESIGN.md's Judgment
      section says a question's options must not overlap.
- [x] A reading flags a judgment question whose answers never vary

      Evidence: `npm test`: `src/stats/judgment.test.ts` "flags a question answered the same in
      exactly 10 runs, linking every one" and `src/promotion/case/judgment.test.ts` "names a
      question whose answers never vary, earlier runs' cached answers included" pass. On the
      committed runs, `npm run promotion` names warmth in four of donor letter version 4's
      twelve cases.
- [x] The donor letter's questions are rewritten: thanksThisGift is dropped, and readsWarm and
      register become one warmth scale from 1 to 5, compared within 1

      Evidence: `npm test`: `examples/donor-letter/contract.test.ts` passes 101 tests, among them
      "asks it on a scale from 1 to 5, within 1, with every level described", "keep version 3's
      bars, changing only what the warmth question says" and "show an agent the same contract as
      version 4"; `npm run fingerprints`: "10 contracts and 4 fulfillers match
      stillpoint.lock.json", versions 2 and 3 frozen at their fingerprints; `npm run judgments`:
      118 of 118 requests answered for version 4, warmth 2 ×56, 3 ×61, 4 ×1.
- [x] Stats report runs that settled with their chain apart from runs settled without review

      Evidence: `npm test`: `src/stats/stats.test.ts` "counts a clean run held for its chain
      apart, once another run of the chain was reviewed" passes.
- [x] A release

      Evidence: DESIGN.md's Judgment and Readings sections; README's Judgment section, and
      "Judgment on the donor letter" under Outcomes; `package.json` and `STILLPOINT_VERSION` are
      0.6.0, which `test/version.test.ts` holds equal; `npm run release -- 0.6.0 --push` tags this
      commit `v0.6.0` after the full check passes on it, and pushes main and the tag together
## M8: Replay and shorthands

Replay

- [x] A new version replays earlier versions' captured cases offline: each case's input and
      recorded lookup results are served again by lookup name and arguments. A case whose input
      doesn't parse, or that calls a lookup with arguments no run recorded, is reported as not
      replayable and not counted

      Evidence: `npm test`: `src/run/replay.test.ts` "serves the case's recorded results again,
      calling nothing live", "matches arguments as canonical JSON, after the lookup's schema
      parses them", "fills an earlier version's case under this one, from what the case
      recorded", "reports a case whose input doesn't parse under this version, running nothing"
      and "reports a case the fulfiller called a lookup on with arguments it never recorded"
      pass, and `src/run/replays.test.ts` "records a case it can't replay only in the pass's
      record, with why" passes.
- [x] Replays are recorded in the ledger under their own population, each marked with the case
      it replays. They never settle, and they are left out of every live count: stats, readings,
      spot checks, the evidence charts and the headline

      Evidence: `npm test`: `src/run/replays.test.ts` "records each replay under the fulfiller's
      replay population, marked with its case", `src/stats/stats.test.ts` "counts no replay run,
      whatever population is asked for", `src/stats/readings/readings.test.ts` "lists no replay
      population: a replay is never reviewed, so it suggests nothing",
      `evals/evidence/evidence.test.ts` "counts live runs once, leaving out a version that
      replays them" and `evals/promotion/replays.test.ts` "leaves the measured rows and the
      headline as they were without it" pass.
- [x] An automated reviewer scores each replay against the case's accepted values, exactly or by
      the contract's free fields, in its own agreement row, never pooled with people's. A replay
      of a version that adds fields waits for a person, who judges only those fields

      Evidence: `npm test`: `src/run/replays.test.ts` "scores every field matched, or differed
      with the accepted value, as the replay reviewer", "holds the contract's free fields to its
      checks, not word for word" and "sends a field no case had a value for to a person, who
      judges only those fields" pass, and `evals/promotion/replays.test.ts` "shows the pass as
      its own row of its population's case" passes.
- [x] A contract declares its free fields, and qualification reads them from it

      Evidence: `npm test`: `src/contract/contract.test.ts` "keeps a frozen copy of the free
      fields and parts it names", and `src/run/qualify.test.ts` "compares free text by the checks
      rather than word for word" and "refuses a free field whose values are copied from a source,
      or that isn't a field" pass. The donor letter (version 5), expense split (version 2) and
      meeting actions (version 3) declare theirs; `npm run fingerprints`: "14 contracts and 5
      fulfillers match stillpoint.lock.json".
- [x] Replay judges from recorded answers. Answers it lacks come from the model only with
      `--live`, after a dry-run estimate and under a spending limit, and are cached

      Evidence: `npm test`: `src/run/replay.test.ts` "judges from the recorded answers for the
      request's key", "fails the judgment, calling no model, when no answers are recorded for the
      request" and "asks the source given only for a request the recorded answers lack" pass, and
      `src/cli/replay.test.ts` "estimates the model calls a pass needs with --dry-run, asking no
      model", "asks the pinned model with --live within --max-usd, keeping its answers in the
      cache" and "sends no call whose worst case could pass the limit" pass.
- [x] `stillpoint replay` replays a population's captured cases through its fulfiller, and
      `promote show` gains a replay row that names its case count, the versions and the dates the
      cases were captured

      Evidence: `npm test`: `src/cli/replay.test.ts` "replays the population's cases through its
      fulfiller and records them, printing the counts", "works the population out from the
      modules when no key is given, and prints it" and "lists the replays waiting on a person,
      records their judgment, and promote show prints the row" pass, and
      `src/promotion/case/replay.test.ts` "is printed under the lead, as its own row" passes,
      requiring the row's versions and capture dates.
- [x] DESIGN.md states replay's limits: compiled path only, lookups called with new arguments,
      one sample per replay, skew in the cases captured at auto, and overfitting to the captured
      cases

      Evidence: DESIGN.md's Replay section lists the five, and adds that an extracted field is
      held word for word, so an equally valid alternative source counts as a disagreement.
- [x] A live replay of the agent fulfillers' current versions on the captured cases, under an
      approved dry-run estimate, with its result in outcomes

      Evidence: `npm run agent-replays -- --dry-run --tier cheap --providers anthropic,openai`:
      598 runs, $5.11 expected, approved; `npm run agent-replays -- --live --tier cheap
      --providers anthropic,openai`: 598 replayed, none unreplayable, $1.15, committed in
      `evals/agent/replays/` (ceee2f2, CI run 48821653037 green). docs/outcomes.md's "Replaying
      the captured cases with the current agents" gives the result, which `npm run evidence`
      regenerates with no key.
Shorthands

- [x] `defineContract` accepts a `z.object` as fields, each derived unless named extracted, and
      gives the same agent view, population and findings as the same contract written in full

      Evidence: `npm test`: `src/contract/shorthand.test.ts` "types fields from the object,
      derived unless named extracted", "writes fields, lookups and checks out in full, in
      declaration order" and "matches the same contract written in full" pass.
- [x] Lookups declared as `lookup(input, output, run)` take their name from their key in
      `lookups` and their description from that name by default, and a contract declared this way
      serves over MCP

      Evidence: `npm test`: `src/contract/shorthand.test.ts` "names each lookup by its key" and
      "refuses a lookup without its result's schema or a function to answer it",
      `src/server/shorthand.test.ts` "serves its keyed lookups as tools and fills a run through
      them", and `test/quickstart.test.ts` "serves as written: an MCP client sees the step's
      tools" pass.
- [x] Checks may be declared as `checks: ({ flag, blocker }) => ({ id: flag(covers, fn) })`, where
      `fn` returns a message or nothing, and break-one-field proves their covers

      Evidence: `npm test`: `src/contract/shorthand.test.ts` "takes an object of checks without
      ids, typed by the contract" and "turns a message into one finding at every covered field,
      and nothing into none" pass; `npm run evals`: 502 tests pass, and
      `evals/coverage/draft_invoice.md` shows `taxIncluded` proven on `taxCents` by
      break-one-field.
- [x] Shorthand checks read `recorded.<name>`. A fulfiller defined against a contract calls
      lookups through `read.<name>(args)` in `fulfill(input, …)`, and cites a field by returning
      in `cite` a whole result `read` gave; nested and extracted citations go through `citations`

      Evidence: `npm test`: `src/contract/shorthand.test.ts` "reads only a run's recorded
      results, and refuses a lookup the contract lacks", `src/run/read.test.ts` "calls each
      lookup by name and returns its result as its output schema parses it", "cites each whole
      result by the source it was read from" and "refuses a part of a result, or an equal copy,
      pointing at citations", and `src/run/fulfiller.test.ts` "cites each value by the read it
      came from, and the checks see it" pass. docs/usage.md shows citing extracted values through
      `citations`.
- [x] `run(contract, input, fulfiller)` opens `./stillpoint.db` on first use, not on import, and
      loads better-sqlite3 only then

      Evidence: `npm test`: `src/run/run.test.ts` "records to stillpoint.db in the working
      directory, opened at the first run", and `test/layering.test.ts` "keeps the native SQLite
      driver out of the main entry" pass; `test/quickstart.test.ts` "runs as written into
      ./stillpoint.db, and a person approves it from the CLI" passes.
- [x] The check command refuses a file that defines both a contract and a fulfiller, since a
      change to either would bump both, and the examples keep them apart

      Evidence: `npm test`: `src/cli/check.test.ts` "refuses a contract and a fulfiller defined in
      one module, with or without --write" passes; `npm run fingerprints`, which checks every
      example's contract and fulfiller files: "14 contracts and 5 fulfillers match
      stillpoint.lock.json".
README and release

- [x] README.md is rebuilt from the approved draft, with the four new images committed as given.
      The freight exhibit moves to how-it-works, and the results table and headline move to
      outcomes, all still generated; the pending comment is removed and README.draft.md deleted

      Evidence: 3282b59 rebuilds the README, commits the images and deletes README.draft.md, and
      ceee2f2 commits the redrawn code image as given. docs/how-it-works.md holds the freight
      exhibit, and docs/outcomes.md the results table and headline; `npm run replay` and
      `npm run evidence` report them current, and fail CI when they aren't. `npm test`:
      `test/readme.test.ts` and `test/docs.test.ts` pass.
- [x] `examples/quickstart/` is the invoice step in the shorthand API, CI runs it as written, and
      the README links it as the full example

      Evidence: `npm test`, which CI runs: `test/quickstart.test.ts` "runs as written into
      ./stillpoint.db, and a person approves it from the CLI", "flags tax added to a proposal
      that already includes it, citing each value's read" and "serves as written: an MCP client
      sees the step's tools" pass. The README links `examples/quickstart/` as the full example.
- [x] The gate report's verdict states the false alarms beside the schema misses

      Evidence: `npm test`: `evals/gates/gates.test.ts` "judges each run's first offer under each
      gate, by contract, provider and model" passes, requiring the false alarms beside the
      schema misses; `npm run gates`: the verdict gives 18 schema misses, and beside them false
      alarms on 70 of 314 right first offers, 30 from citations whose path starts with
      `result.`.
- [x] A release, 0.7.0

      Evidence: DESIGN.md's Replay section and its short forms, docs/usage.md and the README;
      `package.json` and `STILLPOINT_VERSION` are 0.7.0, which `test/version.test.ts` holds
      equal; `npm run release -- 0.7.0 --push` tags this commit `v0.7.0` after the full check
      passes on it, and pushes main and the tag together
## After 0.7.0

- [x] A promotion case lists judged fields whose agreement with people is unmeasured among the
      fields auto would settle unread, and a review at assist that gives no answers says so

      Evidence: `npm test`: `test/e2e/unmeasured.test.ts` "lists the letter as judged, agreement
      unmeasured, until a person answers warmth" passes on the donor letter at assist, before and
      after a person's answers, and `src/cli/decide.test.ts`'s four tests under "the note on a
      judged run at assist reviewed without answers" pass; `npm run promotion`: the committed
      report lists `judged, agreement unmeasured: letter` with its questions in all 18
      donor-letter cases.
## Before the public release

- [ ] A harder set of eval inputs, so the gate comparison can reach its bar

      Among them, inputs that give the donor letter real material, such as the Fund's programs
      and donors' notes, so a large gift's letter can reach warmth level 4.

- [ ] One-line check descriptions for agents, with their version bumps and fresh live runs
- [x] A trial in a second vendor's client: Gemini CLI, driven headless while a person watched,
      with the transcript in the repo

      Evidence: [docs/trials/gemini-cli-expense-split.md](trials/gemini-cli-expense-split.md):
      Gemini CLI 0.73.0 on gemini-4-neon fills trip-001 over MCP, its first offer valid, a person
      approves it with `stillpoint approve`, and `get_run` reads it back settled. Claude Code
      drove the client headless with the owner supervising, as the transcript states; CI run
      48405572397 on `9fbc0bc` passes with it committed.
- [ ] A review of the README and DESIGN.md as public text
- [x] Dropping Node 22

      Evidence: CI run 48401803286 on `f4b428b`, a push: the `check` jobs on Node 24 and 26,
      `evals`, `replay` and `text-guard` pass, with no Node 22 job; `package.json`'s engines
      are `>=24.11.0`.
- [ ] Publishing to npm
- [ ] A package name: `stillpoint` is taken on npm, so publish under a scope or a new name
