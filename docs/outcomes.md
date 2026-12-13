# Outcomes

What has been measured, on what, and what it doesn't show yet. Every number here comes from a
committed eval output, with the command that reproduces it, and is the record of the runs it
names: the eval inputs are synthetic, written for the examples, and the agents ran on them
under a spend cap. The [evidence page](evidence/index.html) shows every run behind the numbers.

Two short terms recur, beside the two numbers the README's chart names. A **check miss** is
unflagged output requiring correction: a clean run that every check stillpoint ran, code and
judgment alike, passed and a reviewer still changed, so only a person caught it. A **schema
miss** is an offer whose values had the right shape and were wrong: schema validation alone
would have accepted it. **Output flagged for review** counts the runs whose final offer carries
a flag or a judgment finding, so a person sees them even at auto.

Read from the committed eval ledgers by `npm run evidence`:

<!-- outcomes-headline:start -->
- **Unflagged output requiring correction:** 0 of 291 clean runs, judged against labeled right values across 35 populations of live eval runs ([why that isn't enough to promote any of them](#promotion-cases-on-the-eval-ledgers)).
- **Output flagged for review:** 58 of 349 finished runs, each with a finding that sends it to a person even at auto ([per population](#the-two-numbers-on-the-eval-data)).
- **Passed the schema, still wrong:** 18 first offers, of which the checks beyond the schema stopped 18; the same checks raised false alarms on 70 of 314 right first offers, 30 of them from citations whose path starts with `result.` ([the gate comparison](#the-gate-comparison-against-its-bar)).
<!-- outcomes-headline:end -->

## The two numbers on the eval data

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/measured-dark.svg">
  <img alt="Per contract version, live runs only, the range across models: unflagged output requiring correction as a dot with a line to its 95% bound, and output flagged for review as a bar" src="img/measured-light.svg">
</picture>

The dot is what was measured; the line is the highest the rate could still be at 95%
confidence, and it shortens as clean runs build up. The chart leaves out later versions'
replayed runs, as the headline above does; the [evidence page](evidence/index.html) shows
every population, replayed ones included.

No clean run on the eval data was a check miss. That isn't yet evidence that any population can stop
being reviewed: each has only a handful of clean runs, so the most the miss rate could be, at 95%
confidence, is still large, and the reviewer was automated, not a person ([the promotion
cases](#promotion-cases-on-the-eval-ledgers)). Output flagged for review rose from the donor
letter's version 1 to version 2, when version 2 added judgment
([why](how-it-works.md#the-two-numbers)). `npm run evidence` rebuilds the chart.

## Check evals

- **Golden offers.** 121 hand-written offers across the six examples, each held to its exact
  findings, outcome and route: 32 for the donor letter, 16 for the expense split, 24 for the
  invoice, 23 for the meeting actions, 14 for settle-up and 12 for payment requests. Each example's
  offers settle, go to review and block. The counts are in each contract's coverage report under
  [`evals/coverage/`](../evals/coverage/), which `npx vitest run evals` checks.
- **Proven coverage.** Break-one-field proves every `covers` claim on all six examples, and the
  same reports list the fields no check covers: none, on any of the six.
- **Scripted outcomes.** `npx vitest run test/e2e` drives the real server over stdio with a scripted
  MCP client, one server hosting the four single-contract examples. It replays every golden offer
  and gets the route it should at assist: blocked, review, or review for a person who then approves
  it and settles the run. It also exhausts a run on each example, reviews runs with the CLI on the
  ledger the server wrote, fills each example through the run wrapper with scripted fulfillers, and
  fills a run through the tools hosted over HTTP. One agent's behavior, malformed lookup arguments,
  a value its field's schema refuses and something that isn't an offer, is played through both the
  tools and the run wrapper, and leaves the same ledger and the same errors on both. And it promotes
  a population on its case's hash, then fills runs at auto: a clean run settles, flagged and `as_is`
  runs wait, the twentieth clean run waits as a spot check, a run settled with no person refuses
  review, and after a demotion a clean run waits again.
- **The example chain.** `npx vitest run test/e2e/chain.test.ts` fans two trips' expense splits into
  one settle-up, in process and over MCP with the CLI: at assist the chain gets one review, a
  correction to a trip refills the netting, which goes back to its fulfiller while approve-the-rest
  approves the other trip, a second approve-the-rest settles all three in one append, and payment
  requests wait for the netting to settle. Their send act is refused on a changed payload and on a
  used approval, and sends one request per transfer under the person's approval. A clean chain at
  auto settles unread.

## Agent evals

The agent-eval harness ran ten inputs per contract through the run wrapper with six models: a
mid and a cheap tier from each of three providers. Each run's own case was reviewed by an
automated reviewer against the input's right values and scored into the four cells from the
offer it reviewed, so an agent that fixed its offer after a finding can score good. The ledgers
are committed, and `npm run replay` rebuilds this table from them with no key, judging each run
under the contract version it ran under. A run whose input leaves no field scored, after its
labels were withdrawn, is counted apart from the cells.

<!-- agent-evals:start -->
| Contract             | Provider  | Model                               | Unflagged output requiring correction | Caught | False alarm | Good | Nothing scored | Unfinished | Runs | Cost (USD) |
| -------------------- | --------- | ----------------------------------- | ------------------------------------: | -----: | ----------: | ---: | -------------: | ---------: | ---: | ---------: |
| donor_thank_you@1    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| donor_thank_you@1    | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.40 |
| donor_thank_you@1    | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.07 |
| donor_thank_you@2    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| donor_thank_you@2    | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           0 |   19 |              0 |          1 |   20 |       0.68 |
| donor_thank_you@2    | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.08 |
| expense_split        | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.14 |
| expense_split        | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           0 |   20 |              0 |          0 |   20 |       0.51 |
| expense_split        | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      0 |           1 |   19 |              0 |          0 |   20 |       0.06 |
| invoice_from_po@1    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      1 |           4 |    9 |              6 |          0 |   20 |       0.20 |
| invoice_from_po@1    | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           2 |    5 |              3 |         10 |   20 |       0.19 |
| invoice_from_po@1    | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      1 |           4 |    9 |              6 |          0 |   20 |       0.10 |
| invoice_from_po@2    | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.20 |
| invoice_from_po@2    | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.61 |
| invoice_from_po@2    | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      0 |           4 |   16 |              0 |          0 |   20 |       0.12 |
| meeting_action_items | anthropic | claude-haiku-5-5, claude-sonnet-5-5 |                                     0 |      2 |           5 |   13 |              0 |          0 |   20 |       0.21 |
| meeting_action_items | google    | gemini-4-hydrogen, gemini-4-neon    |                                     0 |      0 |           6 |   14 |              0 |          0 |   20 |       0.69 |
| meeting_action_items | openai    | gpt-6-luna, gpt-6.2-sol             |                                     0 |      0 |           6 |   14 |              0 |          0 |   20 |       0.13 |
| **Total**            |           |                                     |                                     0 |      4 |          40 |  290 |             15 |         11 |  360 |       4.67 |

A full run of each contract's latest version, 240 runs in 263 attempts, cost $3.57 at the list prices it used, under the $40.00 spend cap. With the 120 runs of earlier versions, the table's 360 runs in 393 attempts cost $4.67.
<!-- agent-evals:end -->

Its notes:

<!-- agent-evals-notes:start -->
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
<!-- agent-evals-notes:end -->

Every false alarm in the table but one is a flag its input was written to raise: a closing invoice
that leaves part of its PO unbilled (job-001 and job-006), a meeting that agreed eleven items
(mtg-002), and an item with no due date (mtg-003). The other is a derived expense-split value left
without a citation. Of the 11 unfinished runs, 10 are Gemini 4 Neon's on invoice version 1, left by
a depleted prepaid credit, and version 2's runs replace them; the other is a donor letter version 2
run whose attempt and retry both met a provider outage. The first full run and a $0.0552 smoke check
kept out of the table spent $3.8228 of the $40 cap. The spend log now holds $7.2582, as `npm run
agent-evals -- --dry-run` reports: that $3.8228, then $1.1390 for the donor letter's judgment
backfill and its version 2 runs, $0.6335 for the two warmth passes, $0.5163 for the [Gemini CLI hand
trial](trials/gemini-cli-expense-split.md) and $1.1467 for [the live
replay](#replaying-the-captured-cases-with-the-current-agents); rounded, the parts add up to
$7.2583.

### The gate comparison, against its bar

`npm run gates` judges each run's first offer again under three gates: schema only, schema and
citations, and all of stillpoint ([report](../evals/gates/report.md)). Its bar, committed before the
first full live run ([bar](../evals/gates/README.md)), applies only once there are at least 20
schema misses among the first offers, across all providers and tiers. A false alarm is a false
positive: a check objecting to a right answer.

**Too few errors to judge; the inputs were too easy.** Of 333 first offers judged, 1 failed the
schema and 18 were schema misses, short of the 20 the bar needs, so it claims nothing. For the
record, outside the bar: the gates beyond the schema stopped all 18, 3 by the citation checks and 15
by the contracts' checks, and 16 of those runs ended right after the finding; they also raised false
alarms on 70 of the 314 first offers that passed the schema and were right, far more than the 1 in
10 the bar would allow.

Those 70 false alarms, by cause, from the report's count by check:

- **Designed flag cases, 35:** `closing_leaves_po_unbilled` 20, `at_most_ten_items` 10 and
  `item_has_due_date` 5, the flags the inputs above were written to raise.
- **The citation-path habit, 30:** `cites_recorded_source` on right offers whose citations began
  `result.`, the wrapper clients show around a lookup's result; 29 of them were GPT-6 Luna's.
- **The rest, 5:** `goods_or_services_statement` on 2 offers, and `derived_has_citation`,
  `extracted_matches_source` or both on 3.

### What changed after the runs

- **Labels no input determined.** The rule adopted after the full run: a right value is scored
  only if the input determines it. An audit of every scored field of every input found the
  donor letter, expense split and meeting actions determined, and three gaps in invoice
  version 1. An invoice that doesn't close the job could bill any of the estimate's lines, and
  nothing said which invoice bills the quoted freight; and one closing invoice's earlier billing
  was given only as a subtotal that two sets of lines match. Those labels are withdrawn on 36
  version 1 runs, with the reasons listed under the table, leaving 15 runs with nothing scored.
  The one check miss of the full run, an agent billing two of five lines on a
  non-closing invoice, was among them, and replay moved it to good.
- **Invoice version 2 on the same jobs.** It adds which lines are delivered and what each
  earlier invoice billed, and states the rules in its field descriptions; its right values are
  computed from the data ([`right.ts`](../examples/invoice/right.ts)). Its 60 runs on the same ten
  inputs replace the withdrawn labels: 48 good and 12 false alarms, every one the designed
  closing flag, and no check miss. Version 1 is kept frozen so its runs are still judged
  by the code that ran them.
- **A scoring bug.** A finding outside every field, as when an agent put its citations among its
  values and the schema refused them, was excused like a finding at an unscored field, so that case
  scored as passing the checks though they had blocked it. Fixed after the run; replay moved exactly
  that one case, to caught.
- **The citation-path ambiguity.** Clients show a lookup's result as `{"sourceId", "result"}`,
  and the harness asked for a path "in that result", which some agents read as starting at
  `result.`. The offer tool now says a path starts inside the result, a finding on a `result.`
  path names the path meant, and the prompt says the same; such paths are still refused. The
  prompt change raised the agent fulfillers' versions, so it applies to future runs only; the
  committed runs above are the record.

### Caveats

The offers came from agents asked to cite and shown the full tools, so an agent asked only for
schema-valid output might behave differently; the comparison measures what each gate catches in
the same offers, not what each setup would have produced. And the inputs and the checks were
both written for these examples.

### What the checks stopped

The [flag exhibit](how-it-works.md#checks-and-routing) in How it works, freight billed on top of a
PO that already includes it, comes from invoice version 1 (job-004-first); no version 2 run drew
such an offer. Only its freight correction counts as a label: the total follows from the freight and
the agent's own lines, and version 1's labels for lines, subtotal and total on jobs that don't close
were withdrawn after the run. Beside it, how it works shows a blocker, where the agent fixes its own
offer.

Most of the schema misses among first offers were one mistake, made by
every model on the same trip: which person absorbs an odd cent.

<!-- exhibit:one-cent:start -->
trip-004: Hotel, one night ($150.01), shared by alpha and bravo; Dinner ($49.99), shared by alpha and bravo.

| Model             | First balances, passed the schema | `balance_is_paid_minus_share`                        | Next offer                   |
| ----------------- | --------------------------------- | ---------------------------------------------------- | ---------------------------- |
| claude-haiku-5-5  | alpha +$50.01, bravo −$50.01      | “Should be 5000: paid 15001 minus a share of 10001.” | alpha +$50.00, bravo −$50.00 |
| claude-sonnet-5-5 | alpha +$50.01, bravo −$50.01      | “Should be 5000: paid 15001 minus a share of 10001.” | alpha +$50.00, bravo −$50.00 |
| gemini-4-hydrogen | alpha +$50.01, bravo −$50.01      | “Should be 5000: paid 15001 minus a share of 10001.” | alpha +$50.00, bravo −$50.00 |
| gemini-4-neon     | alpha +$50.01, bravo −$50.01      | “Should be 5000: paid 15001 minus a share of 10001.” | alpha +$50.00, bravo −$50.00 |
| gpt-6-luna        | alpha +$50.01, bravo −$50.01      | “Should be 5000: paid 15001 minus a share of 10001.” | alpha +$50.00, bravo −$50.00 |
| gpt-6.2-sol       | alpha +$50.01, bravo −$50.01      | “Should be 5000: paid 15001 minus a share of 10001.” | alpha +$50.00, bravo −$50.00 |
<!-- exhibit:one-cent:end -->

The right balances follow a remainder rule the contract applies, the odd cent going to people in
a fixed order, but never states to the agent; the finding states it, and every model fixed its
offer from the finding. So this shows a check holding a business rule exactly, not a model
failing at arithmetic, and it's one reason one-line check descriptions for agents are planned
before the next live runs.

## Judgment on the donor letter

The donor letter's judgment, answered by Claude Sonnet 5.5, ran live with version 2 on both
tiers: the table's 60 runs, each submit's answers put to the model under the same spend cap. It
flagged 11 letters (`judgment ×11` above), all for the two gifts of $1,000 or more, where the
contract allows no miss. Every one of those runs still scored good: no right value scores a
letter's tone, so a flag there stays out of the cells.

The 60 runs recorded under version 1 got their answers once, in a live backfill, committed in
[`evals/judgment/answers.jsonl`](../evals/judgment/answers.jsonl), so replay and the promotion cases
judge them with no key; `npm run judgments` finds none left to answer. Judged again under version 2,
9 of them drew the flag and stopped counting as clean (`git show 83e326f:evals/promotion/report.md`,
read before version 2 had runs of its own). The backfill, the 63 attempts and their judgment calls
brought the spend log to $4.9618 of the $40 cap, as `npm run agent-evals -- --dry-run` reports.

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
stays frozen under [`examples/donor-letter/v3/`](../examples/donor-letter/v3/README.md), replayable
with its own answers. The two passes cost $0.6335 together, bringing the spend log to $5.5953 of
the $40 cap (`npm run agent-evals -- --dry-run`).

Only a gift with items or a donor's note gives a letter something particular to say, so a large
gift's letter rarely reaches level 4. Inputs that give the agent real material, such as the
Fund's programs and donors' notes, are left for the harder eval inputs before the public release.

The judge is an Anthropic model for every letter, including those Claude models wrote, Claude
Sonnet 5.5's own among them. A model may favor writing like its own, and nothing here measures
whether it does. The check on that is agreement with people, and it isn't measured yet: the
automated reviewer gives no answers to the questions and no person has reviewed these runs, so
every judged case reports its agreement as unmeasured until real reviews answer. What the
judge did do runs against self-preference: it rated Claude Sonnet 5.5's own letters the lowest
of any model's, every one of the 20 at level 2. Twenty letters is a small sample, and it is no
substitute for agreement with people.

## Promotion cases on the eval ledgers

`npm run promotion` builds each population's promotion case from the committed agent-eval
ledgers, with no key, and CI fails if the committed [report](../evals/promotion/report.md) is
stale. The [evidence page](evidence/index.html) shows the same cases beside the runs behind
them. The report gives each case in full with its hash, and what it shows for and against
promotion; it weighs nothing, since a person decides.

Across the 66 cases, 57 with a clean run, all 439 clean runs were approved unchanged, so no case is
held back by a correction. Three current versions have no runs of their own: donor letter version 5,
expense split version 2 and meeting actions version 3 only declare their free fields, which changes
nothing an agent sees, so their cases judge the earlier versions' runs again. The runs still clean
count in those cases as well as in their own versions': 50 under donor letter version 5, 57 under
expense split version 2 and 41 under meeting actions version 3. Six of the nine cases without a
clean run are the current agents' on the expense split, the invoice and the meeting actions, which
rest on their [replays](#replaying-the-captured-cases-with-the-current-agents) alone. Each case
shows why that isn't yet enough:

- **No person reviewed any of them.** The agreement is the automated reviewer's, against right
  values labeled before the runs, and sits in its own row.
- **The counts are small.** Each population with live runs has 6 to 10 clean runs, so the lower
  bound on agreement is 60.7% to 74.1%; the case's table puts 95% at 59 clean runs, all agreed.
  Donor letter version 5's replayed cases have 0 to 8 each: none for Claude Sonnet 5.5, whose
  letters the judge rated lowest ([above](#judgment-on-the-donor-letter)).
- **The donor letter's judgment is unmeasured.** Its 18 judged cases, 6 for version 2 and 12
  for version 5, list the letter as judged by the model, apart from the code-checked fields, and
  count against promotion that no review has answered the judgment's questions yet.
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

## Replaying the captured cases with the current agents

`npm run agent-replays -- --live --tier cheap --providers anthropic,openai` replayed every
captured case that the current agent fulfillers could see under the current contract versions:
Claude Haiku 5.5 and GPT-6 Luna, each at fulfiller version 2. Each replay is served the case's
input and recorded lookup results again, and the automated reviewer `replay` scores its clean
replays against the case's accepted values, holding the contract's free fields to its checks.
Invoice version 1's cases are left out before any call: the agent saw different lookups then.
The passes are committed under [evals/agent/replays/](../evals/agent/replays/), and
`npm run evidence` builds this table from them; each row is also its population's replay row in
the [promotion report](../evals/promotion/report.md), never pooled with live runs and left out
of the headline and the measured chart.

<!-- agent-replays:start -->
| Contract               | Provider  | Model            | Replayed | Not replayable | Clean | Waiting for a person |  Matched | Lower bound, 95% |
| ---------------------- | --------- | ---------------- | -------: | -------------: | ----: | -------------------: | -------: | ---------------: |
| donor_thank_you@5      | anthropic | claude-haiku-5-5 |      119 |              0 |    79 |                    0 | 79 of 79 |            96.3% |
| donor_thank_you@5      | openai    | gpt-6-luna       |      119 |              0 |    35 |                    0 | 35 of 35 |            91.8% |
| expense_split@2        | anthropic | claude-haiku-5-5 |       60 |              0 |    57 |                    0 | 57 of 57 |            94.9% |
| expense_split@2        | openai    | gpt-6-luna       |       60 |              0 |    28 |                    0 | 28 of 28 |            89.9% |
| invoice_from_po@2      | anthropic | claude-haiku-5-5 |       60 |              0 |    48 |                    0 | 48 of 48 |            93.9% |
| invoice_from_po@2      | openai    | gpt-6-luna       |       60 |              0 |    48 |                    0 | 48 of 48 |            93.9% |
| meeting_action_items@3 | anthropic | claude-haiku-5-5 |       60 |              0 |    40 |                    0 | 33 of 40 |            69.6% |
| meeting_action_items@3 | openai    | gpt-6-luna       |       60 |              0 |    42 |                    0 | 35 of 42 |            71.0% |

The passes cost $1.15: $0.52 for the agents' calls and $0.63 for the judgment's, from the committed spend log.
<!-- agent-replays:end -->

Every replayed case was replayable. A replay with findings isn't clean, so it isn't scored, as at
auto it would go to a person. Replays the letter's judgment flagged aren't clean either, which is
why the two models' clean donor counts differ. The meeting actions' disagreements are listed in each
case: most are the quote, where the replay quoted another line of the same exchange, such as the
answer "Yes, November 9." for the question that set the date. The quote is extracted, so it can't be
declared free and is held word for word; whether another line will do is a person's call, which no
review has made yet. One replay added an item the accepted values don't have. Six of the promotion
cases these passes feed have no live runs at all, so they rest on the replays alone and say so: the
automated reviewer's agreement on replays is evidence a person reads, not a promotion.

## Plain code in place of the agent

`npx vitest run evals/qualify` replays every agent-eval case of the expense split, captured under
version 1, offline under version 2 through the plain splitter, with no key: the 60 labeled cases in
the committed agent-eval ledgers, all settled. It reproduced 60 of 60, so it qualifies and starts at
assist as a swap. The balances match exactly; the transfers have many right answers, so they count
when the checks raise nothing at them, as version 2 declares. Held value for value, the transfers
would miss on 33 of the 60; as an unordered set, they equal the accepted ones in 60 of 60, which is
reported, not required. The numbers are in [`evals/qualify/report.md`](../evals/qualify/report.md).
