# Design

stillpoint is a library for work contracts. A contract declares what a finished piece of work
must contain and how to check it. An agent fills it through MCP tools, or the developer's own
code fills it through the run wrapper. Code checks every attempt, a person settles what the
checks can't, and every step is kept in an append-only ledger. Each review becomes a labeled
case: an eval of the checks, of the agent, and of anything cheaper that might fill the contract
later.

This document describes the design as built, and what is deferred and why. The
[roadmap](docs/roadmap.md) lists the milestones and their acceptance boxes.

## The goal

The aim is convergence: people stop changing the output. Where a field can be checked, that
means accuracy, and the number that matters is **wrong but valid**: a value the checks pass that
a person then corrects. Where a field can't be checked, it means agreement: corrections stop.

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
- **`checks`**: plain objects with an `id`, a `severity` (blocker, flag or info), the fields it
  `covers`, an optional `gate`, and `run`. `run` reads the offer's values and the run's context:
  its input, the lookup results recorded in it, and its start time. It never reads the clock,
  the network or a live lookup, so replaying a run gives the same findings.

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
- **Answer kinds** are yes/no and one of a fixed list, each a row in one table that says how
  the kind is shown to the model, parsed and compared; a new kind, such as a numeric scale, is
  a new row.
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
| `start_run`    | The run's input                                               | A run id; each field with its kind and description; each check with the fields it covers; the unchecked fields; the blocked-submit limit |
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

Every decision names a person. A review records a verdict, right or wrong, on each flag it
clears, and each corrected field's value before and after, with an optional note. Each review is
a **labeled case**: the run's input, every lookup it made and what came back, the agent's values,
the values the person accepted, the fields they changed, and the verdicts, notes and reasons.

## The ledger

The ledger is the append-only history of every run, as events: `run_started`, `lookup_called`,
`offer_made`, `offer_refused`, `submitted`, `reviewed` and `settled`, each with its time and who acted, the agent
or a named person. Rung decisions are kept beside the runs, numbered per population. The loop holds no state of its own: every call reads the run's events, works
out where the run stands, decides, and appends.

Two ledgers implement one interface and pass one conformance suite: an in-memory ledger, and a
SQLite ledger (`stillpoint/sqlite`, a separate entry so code that only defines contracts needs no
native build). In SQLite the rules are the database's own: triggers refuse every update and
delete, and constraints allow one start and one settlement per run, in sequence, whoever writes
to the file. The interface returns promises, so a ledger can sit on a network database.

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

A client we don't control carries a call-out that its regressions can't be predicted, marks each
minor-version change, and shows its previous major version's evidence beside its own.

### Version bumps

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
mostly mark wrong, a blocker people often override, a judgment question people often overrule,
and rising corrections in spot checks at auto. They read people's reviews only, and they read through a view of the ledger that can't
record anything, so a reading can suggest a change to a contract but never make one.

Each reading fires at a count and a share, and those are defaults to tune, not findings: they
were chosen before any population had people's reviews to read, and the library's `statsOf`
and `readingsOf` take others in their place.

## Two ways in

**MCP.** The contract tools mount onto any MCP server with `mountContractTools`, and
`stillpoint serve` runs them over stdio on a SQLite ledger. Each MCP session needs its own server
instance, because client identity comes from that session's handshake.

**The run wrapper.** `run(contract, input, fulfiller, { api })` fills a contract from the
developer's own code. A fulfiller, made with `defineFulfiller`, declares a name, a version and
its configuration (model, prompt, tools), and makes whatever call it likes; stillpoint never
calls a model. The wrapper offers each attempt and submits it; when a submit is blocked, it feeds
the findings back and tries again, until the run settles, waits for review, or reaches the limit.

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

The check fails when a fingerprint changed but the version didn't, or a version went down.
`--write` records new entries and raised versions, and never records a changed fingerprint at an
unchanged version. A raise keeps the version it replaced in the entry, frozen. A module may go
on exporting an earlier version beside the latest, so the runs it judged can be judged again by
the code that judged them; the check holds that version to the fingerprint it was replaced with,
and refuses an earlier version the lockfile never recorded, since any code could otherwise stand
for runs judged before it existed. The lockfile records the parser and fingerprint scheme; after a parser upgrade,
`--rehash` recomputes every fingerprint, but only when no source byte changed since the lockfile
was written, so an upgrade lands as its own commit with no version bumps. That proof uses a hash
of every file the entry reaches, past the fingerprint's boundaries, so it holds when a new scheme
moves a boundary. `--since <revision>` enforces the upgrade's own commit: when the lockfile's
parser or scheme differs from the one at that git revision, no entry's source may have changed
and none may be new. This repository's check holds each commit to `HEAD` before it's made, and CI
holds the tip to its parent.

## Evals

The check evals run in CI with no model. Each example has golden offers with their expected
findings, outcome and submit route; break-one-field proves every `covers` claim; and the coverage
report lists each contract's fields by the checks proven to cover them, and its unchecked fields.
CI fails when a committed report drifts. End-to-end tests drive every route on all four examples
through a scripted MCP client and scripted fulfillers, with no model.

## Deferred, and why

- **Check descriptions for agents.** `start_run` names each check and the fields it covers, and
  an agent learns what a check means from its findings. A one-line description of each, shown
  before the first offer, would change what the agent sees and so start every population's
  evidence over; it waits for the next live runs, which start over anyway.
- **Spot checks across processes.** Two loops writing one SQLite ledger can each read the same
  count of clean runs and both skip a spot check. Closing that needs a conditional append in the
  ledger interface; within one process, submits already take turns. It has to land before a
  hosted deployment runs several servers on one ledger.
- **More answer kinds.** Judgment questions take yes/no or a fixed list of choices. A numeric
  scale is the likely next kind; it waits for a contract that needs one.
- **Live judgment from other providers.** A pinned model is called live only from Anthropic's
  API, the provider of the one model pinned so far; any provider's answers can still be served
  from a cache.
- **Dependencies between contracts and fulfiller swaps.** A labeled case records the lookup
  results, so any fulfiller can be replayed on the same inputs offline; replacing an agent with
  something cheaper waits until there are enough cases to test it against.
