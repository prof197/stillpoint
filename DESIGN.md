# Design

stillpoint is a library for work contracts. A contract declares what a finished piece of work
must contain and how to check it. An agent fills it through MCP tools, or the developer's own
code fills it through the run wrapper. Code checks every attempt, a person settles what the
checks can't, and every step is kept in an append-only ledger. Each review becomes a labeled
case: an eval of the checks, of the agent, and of anything cheaper that might fill the contract
later.

This document describes the design as built: why each piece is the way it is, what stillpoint
leaves to what's built on it, what is parked and what would reopen it, and its known limits.
[How it works](docs/how-it-works.md) is the shorter read for deciding whether it fits,
[Using stillpoint](docs/usage.md) has the API and the commands, [outcomes](docs/outcomes.md)
holds what has been measured, and the [roadmap](docs/roadmap.md) lists the milestones and their
acceptance boxes.

## The goal

The aim is earned automation: a step stops being reviewed only once the evidence says people have
stopped changing its output, and the evidence keeps coming after. Two numbers measure it, using the
names in the README's chart. **Unflagged output requiring correction** is the share of clean runs
that every check stillpoint ran, code and judgment alike, passed and a person still changed; each
such run is a **check miss**. That rate is what a promotion rests on, since auto would let every
such run through. **Output flagged for review** is the share of runs whose final offer carries a
flag or a judgment finding, so a person sees them even at auto; it is the cost the checks put on
review. A third term names what the checks are for: a **schema miss** is an offer whose values had
the right shape and were wrong, which is all structured output alone can catch. Earlier documents
and code identifiers call a check miss "wrong but valid".

Everything below follows from treating the person's review as the scarce resource. Checks catch
what code can catch before a person looks; the review queue says why each run is waiting; and
every decision is kept as a labeled case, so the review that settles a run also measures the
checks that passed it.

## Contracts

A contract is one object built with `defineContract`:

- **`name` and `version`.** A run records both, and its evidence belongs to that version. The
  author raises `version` by hand when the rules change; the check command (below) catches a
  change made without one.
- **`source`**: the defining module's URL, `import.meta.url`. Nothing reads it at run time; the
  check command uses it to find the code to fingerprint.
- **`input`**: a Zod schema for what one run is about, such as a gift id. `start_run` validates
  it, and checks read it.
- **`fields`**, each a Zod schema of one of two kinds. An **extracted** field copies a value from
  a source, such as a donor's name. A **derived** field is written from sources, such as a
  letter or a total. A **list** field holds items whose parts are themselves extracted or
  derived. One schema per field types the values inside every check, validates offers, and
  becomes the JSON Schema of the `offer` tool, so the agent sees the shape the checks enforce.
- **`lookups`**: tools the contract serves, each with Zod arguments and a Zod result. Every
  successful call is recorded as a source.
- **`free`**: the fields, or parts of a list's items, with no one right value, such as a letter
  or a set of transfers. Replay and qualification hold them to the checks and the judgment
  rather than to the accepted value. Declaring them is part of the contract, so it raises the
  version, but it changes nothing an agent sees, so the earlier version's runs carry over.
- **`checks`**: plain objects with an `id`, a `severity` (blocker, flag or info), the fields it
  `covers`, an optional `gate`, and `run`. `run` reads the offer's values and the run's context:
  its input, the lookup results recorded in it, and its start time. It never reads the clock,
  the network or a live lookup, so replaying a run gives the same findings.

**Short forms.** `fields` may be one `z.object`, each key a derived field unless `extracted`
names it; `lookups` may be an object of `lookup(input, output, run)`, each named by its key and
described by its name unless given a description; and `checks` may be a function that gets
`flag` and `blocker` and returns checks keyed by id, each a function of the values and the
results recorded per lookup that returns a message or nothing. They are sugar: `defineContract`
writes each out in full before it validates the contract, so a contract's form changes nothing
it serves, records or finds. Checks are a function because TypeScript types a generic call nested
in a generic call's argument before it infers that call's type parameters: a `flag(...)` written
straight into the definition would see `values` as `unknown`. Built from the helpers the contract
hands it, it is typed by the contract's fields and lookups. A shorthand that drops lookup schemas
or descriptions was rejected: every lookup still serves over MCP, and its output schema is what
types `recorded` and `read`.

`covers` names every field whose change can make the check fire. It is typed against the
contract's field names, and the break-one-field eval proves it in both directions: some change to
each covered field fires the check, and no change to an uncovered field does. A field no check
covers is reported as unchecked, to the agent at `start_run` and in the coverage report.

### Sources and citations

A source is something a value can cite. There are two kinds, and they differ in what the agent
can do to them:

- **Recorded**: a lookup result the server served and wrote to the ledger as it happened. The
  agent can't alter it.
- **Supplied**: text the agent sends with an offer, such as something it found with its own
  tools. It is stored and citable, but marked as the agent's word.

A citation names a source and, with `at`, a place inside its content (`lines.2.unitCents`). The
path starts inside a lookup's result. Clients show the result beside its `sourceId`, so agents
tend to start it at that wrapper, as `result.lines.2.unitCents`; such a path is refused like any
other that the content doesn't have, and the finding names the path that was meant. An
extracted value must cite a recorded source, with `at` unless the source is a single string. If
the cited node isn't a string, the value must equal it exactly. If it is a string, the value must
appear in it as whole words or numbers: a match can't start or end inside a word or a number, so
"3" doesn't match in "13 bolts" and "250" doesn't match in "1,250". Empty values are refused, and
nothing is normalized; a looser rule belongs in a named contract check.

A lookup that fails is recorded with its error and returned to the agent as a tool error. It is
never a citable source, so a check that needs it blocks. A call whose arguments don't parse is
recorded the same way, as a failed call.

## Validation

Every offer is validated in fixed stages:

1. **Schema.** Zod parses the offer. A wrong shape is a blocker and validation stops; an absent
   field makes the offer incomplete.
2. **Built-in checks**, on the fields present. Every citation names a source recorded in this
   run and resolves inside it (`cites_recorded_source`); every extracted value matches what it
   cites (`extracted_matches_source`). Both are blockers. A derived value with no citation at or
   above its path raises a flag (`derived_has_citation`), so an unsourced value always reaches a
   person.
3. **Contract checks**, only on a complete offer, so every check sees fully typed values. They
   run in the order written; a blocker from a check marked `gate` stops the ones after it. A
   check that throws becomes a blocker naming it.
4. **Judgment**, only on a complete offer no blocker stopped, and only when the run's answers
   are given ([Judgment](#judgment)).

Every finding names its check, the check's kind (built-in or contract) and its severity. Info
findings are recorded and shown, but never route a run.

## Judgment

Some fields no check can judge, such as whether a letter's tone suits its reader. A contract may
declare one judgment: questions, each with the fields it covers and a typed answer, a pinned
model that answers them, and a judge, code that reads the answers with the offer's values and
returns flags or info. A judgment never blocks: a model's opinion can send work to a person, but
it can't stop the agent.

- **One call, recorded first.** At a submit whose offer is complete and unblocked, the loop puts
  one request to the model, records the reply in the ledger (`judged`), and only then validates
  with the answers in the check context. Validation stays synchronous and pure; replay reads the
  recorded answers. A person's correction is never judged: the person is the judgment.
- **The request** holds the questions, the covered fields' values and the sources those fields
  cite, and nothing else. Its key hashes the model, the questions, the values and the sources,
  so answers are reused by key within a run and kept by key in a cache; the same request is put
  to a model once.
- **A failed call**, whether the provider erred or its answers didn't fit their questions,
  sends the run to a person with the reason `judgment_failed`. Without answers a run never
  settles, and a failed call never blocks one.
- **Answer kinds** are yes/no, one of a fixed list (`choice()`), and a level on an integer
  scale (`scale()`), each a row in one table that says how the kind is described, parsed and
  compared. A scale declares its range, a written description for every level and a tolerance;
  two answers agree exactly when equal, and within tolerance when at most that many levels
  apart. Every other kind's tolerance is zero.
- **Questions say how to answer them.** Each question carries written criteria, what counts and
  what doesn't, and each choice a definition. A question's options must not overlap, so the work
  fits exactly one: an overlap makes people and the model split between two right answers,
  and their disagreement then measures the wording, not the work. The model is shown the
  criteria and what each answer means beside the question, and both are in the request's key.
  `stillpoint check` refuses a question without them in the current version of a contract. A
  frozen version keeps its questions as they were recorded, so its cached answers keep their
  keys and replay can still judge its runs.
- **Revising.** A question, or a flag check, may let the agent revise against its finding: the
  finding then goes back like a blocker, within the same blocked-submit limit. The default is
  no, since a model arguing its way past a flag is what review exists to stop. A run that
  revised against a flag or a judgment finding always goes to a person, at any rung, and its
  review shows what fired and what changed; the promotion case counts it as having had findings.
- **Shadow mode.** Info findings are recorded and shown but never route a run, so a new
  judgment can run beside the people reviewing until its agreement with them is known.
- **Cost.** Each call records what it cost; `stats` reports it per population, in all and per
  run.

Agreement with people is measured per question, from the answers a person gives in a review and
from blind label files, each its own row: people's reviews, an automated reviewer's, and each
labeler's file are never pooled. With no answers yet, agreement is reported as unmeasured, not
as zero. The coverage report and the promotion case list judged fields apart from code-checked
and unchecked ones.

## Runs

The agent's side of a run is five kinds of tool per contract, named `<contract>__<tool>` so one
server can host several contracts:

| Tool           | Takes                                                         | Returns                                                                                                                                  |
| -------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `start_run`    | The run's input, and the upstream runs it builds on, if any   | A run id; each field with its kind and description; each check with the fields it covers; the unchecked fields; the blocked-submit limit |
| One per lookup | The lookup's arguments                                        | The result, and the id of the source it was recorded as                                                                                  |
| `offer`        | Values for some or all fields, their citations, supplied text | The findings, and whether the draft is valid, invalid or incomplete                                                                      |
| `submit`       | `complete` or `as_is`                                         | Blocked, review or settled, with every reason                                                                                            |
| `get_run`      | The run id                                                    | Its status and reasons and, once settled, the settled values                                                                             |

Offers add up into one draft per run. Each offer is stored as sent; values and citations replace
per field, a list replaces as a whole, and a value's citations travel with it, so replacing a
value drops every citation at or under its path. Checks and submit judge the combined draft.

### How submit decides

1. **Blocked** if the draft has any blocker, or a field is missing and the agent submitted
   `complete`. The run stays open, and the agent can revise and submit again.
2. **Review** if any flag stands, the agent submitted `as_is`, the run's population is at
   assist, or the run is a spot check at auto. The run waits for a person.
3. **Settled** otherwise. A run settles once, and its values are final.

Every applicable reason is recorded separately. Only blocked submits count toward the limit:
the third, by default, suspends the run for exhaustion and sends it to review with its blockers.
A flag ends the agent's turn unless its check or judgment question lets the agent revise
against it; then it goes back like a blocker, and the run goes to a person however it ends.

`submit` and `get_run` return each reason with a sentence saying what it means; the ledger
records the reason alone. An agent told only that its run waits at assist tends to guess that
its own offer caused the review.

Every population starts at **assist**, where a person reviews every run, even one with no
findings. Only a person can move it to **auto**, where clean runs settle on their own
([Promotion](#promotion)).

## Review

A person decides a run through the review API, which the CLI is a thin layer over, so an app can
show its own queue:

- **List and show.** Runs waiting for review, by population, with why each waits; and one run's
  values, findings, the source behind each value, and the offer to approve.
- **Approve** binds to the offer the person saw, by its sequence number, so a newer offer can't
  settle on an older approval. An approval can't settle a draft with a blocker or a gap.
- **Correct** stores the person's values as an offer by a person, validated like the agent's.
  If nothing blocks, the run settles with them; with an override and a stated reason it settles
  anyway, and the override is recorded.
- **Reject** closes a run unsettled, with a person and a reason.
- **Approve the rest** approves every clean, undecided run of a chain at once ([Chains](#chains)).

Every decision names a person. A review records a verdict, right or wrong, on each flag it
clears, and each corrected field's value before and after, with an optional note. Each review is
a **labeled case**: the run's input, every lookup it made and what came back, the agent's values,
the values the person accepted, the fields they changed, and the verdicts, notes and reasons.

## Chains

A contract can build on another's work. `dependsOn` names, for one key of its input, the
upstream contract and the fields it reads; with `many`, the key takes several upstream runs
(fan-in), and how many to start is the caller's choice. A downstream run names its upstream runs
when it starts. stillpoint fills those keys from their values and records each upstream run as a
source, which the offer cites like a lookup's; the caller's input leaves the keys out.

**One review for a chain.** By default a downstream run starts as soon as each upstream run has
submitted with no blockers and its draft holds every field read; it doesn't wait for a person. Runs
linked this way form one chain. If any run in it needs a person (at assist, flagged or
spot-checked), the chain gets one review: each correction lands on the run that owns the field, and
the chain settles together, in one append of every run's settlement, all or none, each naming the
chain. A clean submit in a chain that is still waiting is held with a `chain` reason and settles
with the rest, needing no decision of its own. `stats` counts such a run as settled with its chain,
not as settled without review: it had no review of its own, but its chain did. A clean chain at auto
settles unread, and its runs count as settled without review.

**Stale offers.** A correction to a field a downstream run reads fills that run's input again
and records `upstream_changed`. Its offer is now stale, and an approval of it no longer counts:
it goes back to its fulfiller for a new offer (`resume`, or for an MCP agent `get_run` says so in
a sentence) while the chain waits, or the person corrects it directly. `review list` and
`review show` say which runs are back with their agent. Rejecting a run rejects every run
downstream of it in the chain, since their inputs came from it.

**Approve the rest.** After any corrections, one command records an approval on every clean,
undecided run in the chain, each on its own run. It approves only drafts with nothing left to
judge, so it never approves a run with a flag, a blocker or a gap, or one waiting for its agent:
it leaves those and lists each with what it still needs, so the clean runs needn't wait for
them. With no clean run to approve, it refuses and records nothing.

**Waiting for settlement.** A dependency that sets `requirePriorSettlement` waits instead: its
run can't start until the upstream run settles, and `startRun` refuses it with
`upstream_waiting` until then. A clean run at auto settles at once, so there it waits for
nothing. An upstream run that never could fill the input (unknown, rejected, another contract's)
is refused with `invalid_upstream`, ahead of one that only has to wait, so the caller knows to
stop retrying. In the example chain, `payment_requests` writes its notes with a model, so it
waits for a final netting rather than paying to draft from one that may change.

**Outside writes.** A step that writes to an outside system is declared an irreversible act
([Irreversible acts](#irreversible-acts)) or sets `requirePriorSettlement`. An act never starts
before its inputs settle, whatever any dependency's setting.

**Evidence.** A downstream run counts toward its population's agreement only when the upstream
fields it read settled as they were given to it. A run whose upstream values a person changed,
or that were rejected or not yet settled when the case is read, is left out and listed in the
promotion case with the reason: what changed was its input, not its work. A correction to an
upstream field the dependency doesn't read leaves it in.

## The ledger

The ledger is the append-only history of every run, as events: `run_started`, `lookup_called`,
`offer_made`, `offer_refused`, `judged`, `submitted`, `reviewed`, `settled` and `upstream_changed`,
and an act's `act_approved` and `act_performed`, each with its time and who acted, the agent or a
named person. Rung decisions and qualifications are kept beside the runs, numbered per
population. A chain's settlements are one append, written all or none. The loop holds no state
of its own: every call reads the run's events, works out where the run stands, decides, and
appends.

Two ledgers implement one interface and pass one conformance suite: an in-memory ledger, and a
SQLite ledger (`stillpoint/sqlite`, a separate entry so code that only defines contracts needs no
native build). In SQLite the rules are the database's own: triggers refuse every update and delete,
and constraints allow one start and one settlement per run, in sequence, for whoever writes to the
file through SQLite, short of dropping the triggers themselves. The interface returns promises, so a
ledger can sit on a network database.

The ledger stores each lookup's result, not just the call, because a replay can't re-call a live
system and expect the same answer.

### Populations

Evidence belongs to a population: the runs that share a contract version and a configuration. A
run from an MCP client is keyed by the client's name and major version from the handshake (the
minor while the major is 0) and the server's label. A run through the run wrapper is keyed by the
fulfiller's name, declared version and configuration hash. Neither proves which model produced a
run, which limits comparing configurations, not judging an output: the checks treat every offer
the same.

## Promotion

Promotion spends labeled cases on less review. A population sits at one of two rungs: **assist**,
where every run waits for a person, and **auto**, where a clean run settles on its own. A clean
run is one submitted `complete` with no blocker, no flag and no gap. Anything flagged, blocked,
submitted `as_is` or exhausted still waits at auto, so auto only ever skips the review of work
the checks found nothing wrong with.

### Decisions

`promote`, `keep` and `demote` each record a named person, their reason and the case they read,
stored whole beside its hash. A population's rung is the last decision's, and nothing else moves
it: no rate or threshold promotes or demotes anything. The person names the hash `promote show`
printed, and the decision is refused when the case built at that moment hashes differently,
because a run was reviewed or another decision landed since. The hash covers the evidence, not
the instant the case was read, so reading it again later with nothing new recorded still matches.
Two decisions racing on one population can't both land: the ledger refuses a decision whose
starting rung is no longer the population's, and in SQLite a trigger enforces it.

### At auto

A run's settlement at auto is final: approve, correct and reject refuse a settled run, so there
are no late corrections. To keep labels coming, a share of clean runs still goes to a person as a
spot check, with its own reason the agent is told: every twentieth by default, set per contract.
The count runs over the population's clean submits at auto, across demotions and promotions, and
each run records the share it ran under, so which runs were spot checks can be read from the
ledger alone. Submits to one population take turns from reading that count to recording the
result, so two at once can't both claim or both skip the same spot check.

### The case

`promote show` builds the case from the ledger at one instant, in the order it's read:

1. **The lead:** clean runs approved unchanged, with a one-sided 95% lower bound on that rate
   (Clopper-Pearson, exact, since a normal approximation claims far too much from small
   counts). People's reviews and an automated reviewer's are separate rows, never pooled, and the
   row names who approved, so a rubber stamp shows. Only clean runs count, since auto changes
   nothing else; a reject counts as a failure.
2. **What it rests on:** how many runs are live and how many replayed, and why replayed runs
   count or don't.
3. **The runs replay moved**, from clean to findings or back.
4. **The fields auto would settle unread:** those no check covers, and those a counted review
   didn't judge, such as free text the automated reviewer had no right value for. Fields a
   judgment covers are listed as judged by the model, with each question's agreement with
   people, or unmeasured.
5. **The detail:** coverage, the rule-of-three table of clean runs needed per agreement level,
   recency, evidence shown beside, every correction, every reject, each field's correction rate
   over time, and past decisions.

An MCP client's case carries a call-out that its regressions can't be predicted, since its model,
prompt and tools can change unseen, marks each minor-version change, and shows its previous major
version's evidence beside its own.

### Version bumps

A version changes for one of two reasons. A **validation change**, a check or a judgment
question, raises the contract's version; an **execution change**, a prompt, more reasoning or a
model, raises the fulfiller's version or changes its configuration hash. Either way the runs
after it form a new population, which starts at assist. What carries over differs: an execution
change carries nothing, since the recorded runs show what the old configuration produced, and a
validation change carries what replay still judges clean, as follows. An execution change can
still be judged before its first live run: replaying the captured cases through the new
fulfiller fills its case's replay row (see Replay, below).

Each run records a hash of what the agent sees: the contract's name, description and input, each
field's kind, the offer's JSON Schema with every field's description, and each lookup's schemas.
It leaves out the version and the checks. When a bump leaves that hash unchanged, as a check-only
change does, the earlier version's reviewed runs are judged again under the new one, those still
clean count as evidence labeled replayed, and the runs that moved are listed. When it changed,
nothing carries over: the earlier version's agreement is shown beside, never pooled, with how
many of its runs replay moved. A run recorded before the hash existed has its view worked out
from its version's contract, when that version is kept; otherwise the case says so and carries
nothing over.

### Readings

`stats` gives each population's readings, each linked to the runs behind it: a field people
often correct that no check covers, corrections citing facts no lookup returned, a flag people
mostly mark wrong, a blocker people often override, a judgment question people often overrule
(on a scale, by more than its tolerance), and rising corrections in spot checks at auto. All but
one read people's reviews, and every one reads through a view of the ledger that can't record
anything, so a reading can suggest a change to a contract but never make one.

The one that doesn't read reviews is for a judgment question whose answers never vary: once at
least 10 runs have answers and the model gave every one of them the same answer, it names the
question and links those runs, since a question that tells no work apart vets nothing. It reads
the model's own answers, one per run, from its latest successful judgment or, for a run recorded
before its contract had a judgment, from the committed cache, so it sees the answers agreement
compares. The promotion case lists such questions too.

Each reading fires at a count and a share, and those are defaults to tune, not findings: they
were chosen before any population had people's reviews to read, and the library's `statsOf`
and `readingsOf` take others in their place.

## Replay

A labeled case records what every lookup returned, so it can be filled again offline:
`replayAgain` runs any fulfiller on the case's input, parsed by the version replaying it, in a
ledger of its own, each lookup serving the results the case recorded for the same arguments in
the order it made them. A call the case never made fails like a live lookup, and the case is
reported as not replayable, never counted: a fulfiller that asks something new has no recorded
answer, and judging it on a made-up one would measure nothing. Judgment is answered from
recorded answers; a missing one comes from the pinned model only when the person asks for it,
after a dry-run estimate and under a spending limit.

A pass over a population's captured cases (`replayCases`, `stillpoint replay`) records each
replay under the population's replay key, marked with its case, and scores it field by field as
the automated reviewer `replay`: matched or differed against the accepted value, or new where no
case labeled one, which only a person can judge. Replays never settle and are never reviewed, so
no live count can mistake one for a run. The promotion case shows the latest pass as its own row,
never pooled with live agreement: it's evidence about the new version that a person reads beside
the live runs, not a substitute for them.

Replay's limits, each a reason the row stands apart:

- **The compiled path only.** Replay calls a fulfiller, so it covers steps filled from code. An
  agent over MCP is a client stillpoint doesn't drive; its new version gets live runs.
- **Lookups called with new arguments.** A version that reads differently, a new lookup or new
  arguments, leaves those cases unreplayable. The more a version changes what it reads, the less
  of the captured set it can be judged on.
- **One sample per replay.** A model is called once per case. A match says it can reproduce the
  answer, not that it will each time; the live runs after promotion measure that.
- **Skew in cases captured at auto.** Once a step is at auto, only flagged runs and spot checks
  are reviewed, so later cases lean toward what the checks already catch.
- **Overfitting to the captured cases.** A version tuned until it reproduces every captured case
  can pass replay and still miss new inputs. Replay shows a version holds on the past; promotion
  still rests on a person reading the case.
- **Extracted fields held word for word.** An extracted value is scored exactly, since it can't be
  declared free, so a replay that takes it from another source that's just as valid counts as a
  disagreement. On the eval cases, most of the meeting actions' differing replays differ only at the
  quote: another line of the same exchange
  ([outcomes](docs/outcomes.md#replaying-the-captured-cases-with-the-current-agents)).
- **Cases filled from upstream runs** aren't replayed yet (below, under parked).

The row reads only the latest pass, so a pass over a fuller case set replaces the earlier one.

### Taking over from the agent

`qualify` replays the settled cases of one contract version through a fulfiller and records the
result under the fulfiller's population: the cases, how many it reproduced, and each miss with
the fields that differed or the error. Values must match the accepted ones exactly, except fields
the contract declares free because the input doesn't determine them, such as a set of transfers; a
free field counts when it's given and no check or judgment raises anything at it. An extracted
value is copied from a source, so it can't be named free.

A fulfiller started as a swap (`run(..., { swap: true })`) fills a contract in an agent's place
only once its population's latest qualification reproduced every case: until then `startRun`
refuses it with `unqualified`, and a later qualification with a miss withdraws it again. It
starts at assist like any population, and its promotion case shows the qualification. The swap
is set per call rather than declared on the fulfiller, since it says where the code is deployed,
not what it is: the same fulfiller fills runs freely in tests.

## Irreversible acts

An act is code that does something that can't be taken back, such as sending payment requests:
a name, a Zod payload and `perform`. Only the act runner (`createActRunner`) calls `perform`, and
only when all of these hold:

- A person approved this act on this run, bound to a hash of the act's name and the parsed
  payload as canonical JSON, so a payload changed in any way is refused.
- Every run the payload draws on has settled. Approving earlier is refused too, since a review
  could still change the values the person approved.
- The approval hasn't been used. Every attempt uses it, a failed one included: an act can fail
  partway, after part of it reached the outside system, so trying again needs a person who has
  read the error to approve again.

A refusal calls nothing and uses nothing. The approval and each attempt, with its receipt or
error, are events on the run whose work the act carries out. `stillpoint act approve` and
`act show` approve and inspect acts from the CLI; performing belongs to the code that holds the
act and its credentials. Removing either guard, the payload's hash or the inputs' settlement,
makes a test fail.

## Two ways in

**MCP.** The contract tools mount onto any MCP server with `mountContractTools`, and
`stillpoint serve` runs them over stdio on a SQLite ledger. Each MCP session needs its own server
instance, because client identity comes from that session's handshake.

**The run wrapper.** `run(contract, input, fulfiller, { api })` fills a contract from the
developer's own code. A fulfiller, made with `defineFulfiller`, declares a name, a version and its
configuration (model, prompt, tools), and makes whatever call it likes; the wrapper itself never
calls a model. The wrapper offers each attempt and submits it; when a submit is blocked, it feeds
the findings back and tries again, until the run settles, waits for review, or reaches the limit.

A fulfiller can also be written against its contract: `defineFulfiller(contract, { fulfill })` types
`fulfill(input, { read })` by the contract. `read.<name>(args)` calls a lookup through the run, so
it is recorded as any other call, and returns the parsed result; returning that object in `cite`
cites the source it was read from, looked up by identity in a weak map. Identity, not equality,
because two calls can return equal results under different source ids, and a copy or a nested part
doesn't say which place in the source it came from. Citations at a place inside a source, which
extracted values need, still go by source id. Given no `api`, `run` records to `./stillpoint.db`,
opened on the first such run, never on import: better-sqlite3 is an optional peer dependency, and a
program that passes its own loop never needs it.

Both ways in reach the same loop, which parses everything an agent sends, so the same behavior
leaves the same record. Each tool advertises its full input schema, field schemas included, but
the MCP SDK is given one that lets any object through: were the SDK to refuse a bad value first,
an offer the wrapper's fulfiller could send would be judged on one path and leave nothing on the
other. A value a field's schema refuses becomes schema findings on a recorded offer; something
that isn't an offer at all is recorded as `offer_refused` with its error; a lookup call with bad
arguments is recorded as a failed call. The tools check only their own wrapping, the run id and
the keys each takes.

## Versions and fingerprints

A run records names and declared versions only, never source code. The `stillpoint check`
command holds each declared version to a fingerprint of the code, in a committed
`stillpoint.lock.json`, and runs where the source exists: in a pre-commit hook and in CI.

The fingerprint covers the contract's module and every module it reaches by relative import,
parsed with `@babel/parser` and hashed as syntax trees with positions, comments and raw text
stripped, so formatting and comments don't move it and any change to code does. A package import
stops at its name. Data read at run time is outside it, so editing synthetic data needs no bump.
An import the check can't follow, such as a path alias or a computed `import()`, fails it, since
the fingerprint would otherwise miss code the contract runs.

A fulfiller declares a version and is held to its fingerprint the same way, with two boundaries.
Its fingerprint stops at any module that defines a contract, keeping only the contract's name,
because the contract carries its own version: a fulfiller that imports a contract needs no bump
when only the contract's rules change. And it skips type-only imports, which load nothing at run
time.

Because a fingerprint covers whole modules, a contract and a fulfiller defined in one module would
share one: a change to the check would bump the fulfiller, and a change to the prompt the
contract, starting both populations' evidence over. The check command refuses such a module, and
the examples keep each in its own file. Splitting a module's fingerprint by definition was the
alternative; it is parked until people ask to keep both in one file.

The check fails when a fingerprint changed but the version didn't, or a version went down. `--write`
records new entries and raised versions, and never records a changed fingerprint at an unchanged
version. A raise keeps the version it replaced in the entry, frozen. A module may go on exporting an
earlier version beside the latest, so the runs it judged can be judged again by the code that judged
them; the check holds that version to the fingerprint it was replaced with, and refuses an earlier
version the lockfile never recorded, since any code could otherwise stand for runs judged before it
existed. The lockfile records the parser and fingerprint scheme; after a parser upgrade, `--rehash`
recomputes every fingerprint, but only when no source byte changed since the lockfile was written,
so an upgrade lands as its own commit with no version bumps. That proof uses a hash of every file
the entry reaches, past the fingerprint's boundaries, so it holds when a new scheme moves a
boundary. `--since <revision>` enforces the upgrade's own commit: when the lockfile's parser or
scheme differs from the one at that git revision, no entry's source may have changed and none may be
new. This repository's check holds each commit to `HEAD` before it's made, and CI holds the tip to
its parent.

## Evals

The check evals run in CI with no model. Each example has golden offers with their expected
findings, outcome and submit route; break-one-field proves every `covers` claim; and the coverage
report lists each contract's fields by the checks proven to cover them, and its unchecked fields. CI
fails when a committed report drifts. End-to-end tests drive every route on the four single-contract
examples through a scripted MCP client and scripted fulfillers, with no model, and the chain test
carries the other two from expense-split runs to the sent payment requests. The qualification eval
replays every agent-eval case of the expense split through plain code and commits its result,
rebuilt in CI like the coverage reports.

## Out of scope by design

stillpoint owns whatever decides whether the evidence is honest: the contract and its checks,
the citations, the ledger, how a submit routes, the promotion case and the decision a person
makes on it. Everything else is left to what's built on top, through a seam the library defines:

- **Drafting agents.** A fulfiller wraps whatever produces the work, a model call, an agent
  framework, plain code or a person's input. stillpoint runs no agent and holds no prompt; the
  only model it calls is a judgment's pinned one.
- **Integrations.** Lookups and acts are the seams to outside systems, and the library ships
  none: each contract brings its own.
- **A review UI.** The review API is what an app's queue is built on; the CLI is a thin layer
  over it, and the reference for what a review shows.
- **Hosting.** It runs in one process on a SQLite or in-memory ledger. The ledger interface
  returns promises so a hosted store can sit behind it, but serving several processes from one
  ledger waits on the parked items below.

## Parked, and what reopens it

- **Check descriptions for agents.** `start_run` names each check and the fields it covers, and
  an agent learns what a check means from its findings. A one-line description of each, shown
  before the first offer, would change what the agent sees and so start every population's
  evidence over. Reopens with the next live runs, which start over anyway.
- **Spot checks across processes.** Two loops writing one SQLite ledger can each read the same
  count of clean runs and both skip a spot check. Closing that needs a conditional append in the
  ledger interface; within one process, submits already take turns. Reopens before a hosted
  deployment runs several servers on one ledger.
- **Acts across processes.** An attempt is recorded after it runs, and performs on one approval
  take turns only within a process. Two processes on one ledger could both perform it, and one
  that stops between the act and its record leaves the approval looking unused. Closing both
  needs the ledger to take a claim before the attempt, refused when the approval already has
  one. The ledger also takes an approval written before the inputs settle; only the runner
  refuses one. Reopens with the spot checks, before several servers share a ledger.
- **Live judgment from other providers.** A pinned model is called live only from Anthropic's
  API, the provider of the one model pinned so far; any provider's answers can still be served
  from a cache. Reopens when a contract pins another provider's model.
- **Replaying chained cases.** A case filled from upstream runs isn't replayed yet: its replay
  needs the upstream runs' recorded values seeded into its own ledger. Reopens when a cheaper
  fulfiller of a dependent contract needs to qualify.
- **Citing inside a result with `cite`.** `cite` takes only whole results `read` returned; an
  object nested inside one, or a value copied from one, is cited by source id and path through
  `citations`. The `lookup` helper that gives the source id returns its result untyped, so a
  fulfiller parses it with the lookup's exported schema; typed access to the id through `read`
  is parked with it. Both reopen when an example with extracted fields is filled by a fulfiller
  written against its contract.
- **Model-written citations.** A helper that asks the model to return a source and a path for
  each value, for extracted fields filled from one model call, is parked. Reopens when a
  contract filled that way has extracted fields that need the model to point at exact source
  text.
- **Accepting a differed extracted value as equivalent.** A person could mark a replay's
  extracted value, taken from another valid source, as equal to the accepted one, so it no
  longer counts as a disagreement. Reopens when a cheaper fulfiller fails to qualify only on
  extracted fields with more than one valid source; the promotion report then gains a count of
  replay disagreements per field, since telling that case apart needs the count.
- **A CommonJS build.** The package ships ES modules only, so a project that uses it sets
  `"type": "module"`. Reopens when someone asks for a CommonJS build.
- **One fingerprint per definition.** A module that defines both a contract and a fulfiller is
  refused rather than fingerprinted per definition. Reopens if people ask to keep the two in one
  file.

## Known limits

- **A reviewer's name is taken on trust.** A decision names whoever the CLI or the review API
  is told, and anyone who can write the ledger file can append to it, so an agent with a shell
  and access to the ledger can approve its own work. No key the CLI could read would stop an
  agent that can read it too; the boundary belongs outside stillpoint
  ([how to keep it](docs/usage.md#reviewing)).
- **Judgment's agreement with people is unmeasured on the eval data.** The measure is built and
  tested, but no person's review has answered the donor letter's questions yet, so its cases
  count that against promotion.
- **The evidence so far is synthetic.** The examples ran on inputs written for them, and no
  population has the clean runs a promotion needs ([outcomes](docs/outcomes.md)).
- **One process per ledger.** Spot checks and acts take turns only within a process (above).
- **A population doesn't prove its model.** It's keyed by what the client or fulfiller declares
  ([Populations](#populations)).
- **A fingerprint stops at a package import.** A change inside a dependency, or a provider's
  change behind an unchanged model id, raises no version.
