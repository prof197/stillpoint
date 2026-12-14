# How it works

stillpoint wraps one AI step that ends in something a person can judge, such as a record, a draft,
an update or an action, and gathers the evidence a person needs to decide when that step can stop
being reviewed. This page is for deciding whether it fits your work. [Using stillpoint](usage.md)
has the API and the commands, and [DESIGN.md](../DESIGN.md) says why each piece is built as it is.

```mermaid
flowchart LR
  fill["An agent or your code<br/>fills the contract"] --> checks{"Checks"}
  checks -- "blocker" --> fill
  checks -- "flag, judgment finding,<br/>or still at assist" --> person["A person reviews"]
  checks -- "clean, at auto" --> settled["Settled"]
  person --> settled
  person --> case["A labeled case"]
  case --> evidence["Evals and the<br/>promotion case"]
  evidence -- "a named person decides" --> rung["assist or auto"]
```

Few of the pieces are new on their own. What stillpoint adds is the loop that joins them, and the
discipline it enforces: every value carries its source, every review becomes a labeled case, and no
step stops being reviewed without a person deciding it on the evidence.

## Contracts, lookups and citations

A contract declares what one finished piece of work must contain. Each field is a Zod schema,
either **extracted**, copied from a source, or **derived**, written from sources. The same
schema types the values inside every check, parses each offer, and becomes the JSON Schema the
agent's offer tool advertises, so the agent sees the shape the checks enforce.

The step reads its data through the contract's **lookups**. Each call is recorded with its
result, and a value cites the call it came from, down to a field inside the result. That
provenance is enforced while the work is done, not inspected afterward: an extracted value must
match what it cites exactly, as a whole word or number when the source is text, and a derived
value with no citation raises a flag, so an unsourced value always reaches a person. Text the
agent found some other way can be supplied with an offer and cited, marked as the agent's word.

## Checks and routing

Checks are code. Each reads the offer's values and the run's context, its input, the lookups it
recorded and its start time, and never the clock or a live system, so replaying a run gives the
same findings. Each names the fields it covers, and the check evals prove that claim in both
directions: some change to each covered field fires the check, and no change to another does.

A check's severity decides where the run goes:

- a **blocker** goes back to the agent with its message, to fix and submit again, within a
  limit;
- a **flag** sends the run to a person, ending the agent's turn;
- **info** is recorded and shown, and routes nothing.

A run with nothing standing settles on its own, but only once its population has been promoted;
until then every run waits for a person. Here a blocker sends work back and the agent fixes it
before anyone looks. Its first offer is a [schema miss](#the-two-numbers): its values had the
right shape, so structured output alone would have accepted it, and they were wrong.

<!-- exhibit:attendee:start -->
An agent pulls action items from a meeting. One line of the transcript reads “Foxtrot couldn't make it, but Foxtrot has agreed to draft the survey questions.” The attendees were Alpha, Delta and Echo.

| Passed the schema, still wrong                     | Stopped by code                                                  | Fixed by the agent                               |
| -------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------ |
| 3 items, item 3 owned by Foxtrot, with no due date | `owner_attended`, a blocker: “Foxtrot didn't attend the meeting” | Its next offer: 2 items, owned by Delta and Echo |

A blocker goes back to the agent with its message, so the agent fixed this before any person looked ([the run](../evals/agent/ledgers/meeting_action_items/run-20261206T190816228Z-074-openai-mtg-004.jsonl)).
<!-- exhibit:attendee:end -->

A flag stops a schema miss too, for a person to fix:

<!-- exhibit:freight:start -->
An agent drafts an invoice from a purchase order. The PO is $5,000.00 and includes freight; the estimate quotes $300.00 of freight.

| Passed the schema, still wrong                  | Stopped by code                                                    | Fixed in review |
| ----------------------------------------------- | ------------------------------------------------------------------ | --------------- |
| Freight $300.00, total $4,800.00, citing the PO | `freight_already_in_po`, a flag: “The PO already includes freight” | Freight $0.00   |

A flag sends the run to a person instead of back to the agent. This is a [committed eval run](../evals/agent/ledgers/invoice_from_po/run-20261206T190816228Z-024-anthropic-job-004-first.jsonl), where an automated reviewer holding the labeled right values stands in for the person; `npm run replay` judges it again with no key.
<!-- exhibit:freight:end -->

A check that objects to a right answer is a false alarm, a false positive. It costs a person's
time, never a wrong result, and a flag people keep marking wrong shows up in the readings
`stillpoint stats` gives.

## Review and the ledger

A person approves the offer they saw, corrects it, or rejects the run, and every decision names
them. A correction is validated like the agent's offer, so an extracted value the person types
still needs a citation. Each review is kept as a labeled case: the run's input, every lookup and
what it returned, the agent's values, the values the person accepted, and what changed.

Those cases are the evals. A correction the current checks would have passed points to a check
that's missing, and `stillpoint evals backlog` lists them for a person to file; the same cases
measure the agent, and any cheaper fulfiller that might replace it. Everything is kept in an
append-only ledger, in memory or in SQLite; in SQLite, triggers refuse every update and delete.

Over MCP, an agent's tools can't decide a run. An agent that also has a shell and can reach the
ledger can, so keep that boundary outside the library ([the warning](usage.md#reviewing)).

## The two numbers

Two numbers say how a step is doing, each per population: one contract version filled by one
configuration, such as a model and its prompt, or one MCP client's major version.

- **Unflagged output requiring correction.** The share of clean runs (those the checks would let
  settle unread) that a person still changed or rejected: a wrong answer that passed every check,
  code and judgment alike, so only a person caught it. Each such run is a **check miss**. This is
  the number that has to be low, and shown to be low, before review stops.
- **Output flagged for review.** Runs whose final offer carries a flag or a judgment finding, so
  they wait for a person even at auto. This is the number that comes down as a step's first
  offers get cleaner.

What the checks are for is the **schema miss**: an offer whose values had the right shape and were
wrong, so schema validation alone would have accepted it.

A version can lower one number by raising the other: a check loosened to flag less lets through
what it used to catch. Replay shows it when a version does: it judges every recorded run again
under the new version, so a change that would have passed something people had corrected shows
up as a moved run in the case. The donor letter shows the trade made the intended way: its output
flagged for review rose when version 2 added judgment, which flags letters the code checks pass. A
new check costs review time first and earns it back as first offers improve.

**Promotion.** A population starts at assist, where every run waits for a person. A named
person moves it to auto, where clean runs settle unread, on a promotion case built from the
ledger. The case leads with the first number as agreement, clean runs approved unchanged, with
a one-sided 95% lower bound, so a handful of clean runs claims little; people's reviews and an
automated reviewer's are separate rows, never pooled. It lists the fields auto would settle
unread and the runs a version bump moved. A decision names the case's hash and is refused if
the evidence changed since. No threshold promotes anything.

**At auto.** Anything flagged, blocked or submitted as is still waits, and a share of clean
runs, one in 20 by default, still goes to a person as a spot check, so the first number keeps
being measured after promotion. A person can demote the population on a new case.

## Judgment

Some fields no check can decide, such as whether a letter's tone suits its reader. A contract
may put fixed questions to a pinned model, each with written criteria and a typed answer: yes or
no, one of a set of choices, or a level on a scale whose every level is described. Code, not the
model, turns the answers into flags or info, so a model's opinion can send work to a person but
never block or settle it. The answers are recorded before they're read and cached by what was
asked, so replay and CI judge without calling a model.

The donor letter is the case for it. Every letter that reached review passed the schema and the code
checks: it names the donor and the amount, and says what the donor received in return. The
judgment's warmth scale then flagged the letters that thank the donor without saying what the gift
supports, letters that could have gone to any donor
([outcomes](outcomes.md#judgment-on-the-donor-letter)).

A model grading writing shows consistency, not correctness, until people agree with it. So
agreement with people is measured per question, from the answers reviewers give and from blind
label files, and reported as unmeasured until someone has answered. A new judgment can run as
info alongside people until that agreement is known. While the step is at assist, every run waits
for a person anyway, so the reviewer can answer the questions in the same review, in seconds; an
approval without answers leaves agreement unmeasured. After promotion only flagged runs and spot
checks reach a person, so assist is when the answers are cheapest to collect.

## Chains and approved acts

A step can build on others' work: a netting of several trips' expense splits starts from their
offers once those have no blockers. Runs linked this way form one chain, which gets one review
when any of them needs a person; each correction lands on the run that owns the field, and the
chain settles together. A step that should start only from settled work, such as one that pays a
model to draft from its input, waits for its upstream runs to settle instead.

Some steps do something that can't be taken back, such as sending payment requests. Those are
declared as acts. An act runs only under a person's approval bound to a hash of its exact
payload, only once every run it draws on has settled, and only once per approval.

## Replay and swaps

The ledger stores what each lookup returned, so any reviewed case can be replayed offline.

A **validation change**, a new check or judgment question, raises the contract's version, and
the new version is a new population that starts at assist. Replay judges the recorded runs
again under it: when the agent's view of the contract didn't change, the runs still clean carry
over as evidence and the case lists the ones that moved, so a person can promote the new
version on what the old one earned.

An **execution change**, a new prompt, more reasoning or a different model behind the run wrapper,
is a new configuration and so also a new population at assist, but nothing carries over, since the
recorded runs show what the old configuration produced, not the new one. Replay tests it before
its first live run instead: `stillpoint replay` fills every captured case again through the new
fulfiller, each lookup serving what the case recorded, and an automated reviewer scores each field
against the accepted value. The pass is recorded apart from live runs and shown as its own row of
the promotion case, so a person can promote on it without waiting for dozens of fresh runs; a
field the new version added has no accepted value, so a person judges just that field. A cheaper
model, or plain code, started as a swap may take over only once it reproduces every accepted
value, and then earns its own promotion. Replay's limits are in
[DESIGN.md](../DESIGN.md#replay).

## Where it fits

stillpoint wraps a deliverable, not a process. Anything that ends in something a person can
judge fits:

- records, such as invoice lines, CRM updates and extracted facts;
- drafts that must get their facts right, such as support replies citing order data, or donor
  letters;
- system updates written from messages;
- research extraction with citations;
- gated actions, such as payments and customer emails;
- a cheaper model or plain code taking over once it reproduces accepted work.

Open-ended work fits when it ends in a deliverable. A pull request could be one: lookups would
record its test and lint results for checks to read, and a rubric would be its judgment. Browsing
fits when it ends in a cited answer.

It fits poorly:

- where there's no deliverable, as in the turns of a chat;
- where volume is high and stakes are low, so the bookkeeping doesn't pay for itself;
- where no person can say what right is. A grader there measures consistency, not correctness,
  and promoting on it would be the model grading itself.

## Wrapping an existing function

The run wrapper takes any async function, a model call, plain code or a person's input, as a
fulfiller with a name, a version and its configuration. Most of the value comes from routing the
function's data access through lookups and returning citations. A function that only returns
JSON still works, but every value arrives unsourced and goes to review, so the evidence never
builds. For a new AI step that's close to drop-in; for an existing one it's a moderate retrofit,
mostly moving its reads behind lookups.

## Alongside other tools

Schema validation and structured output say an answer has the right shape. Eval runners say how
often a model is right on a test set. Tracing and review queues record what happened and who looked.
stillpoint builds on schema validation (Zod) and speaks MCP, but answers a different question: when
a given step, under a given configuration, can stop being reviewed, and whether that still holds
after a model, prompt or code change. It doesn't run agents, so a fulfiller can wrap whatever
framework already does.
