# Donor thank-you letter

A contract for thanking a donor: given a gift id, the agent looks the gift up in a ledger, copies
its facts, works out what the donor received in return, and writes a letter ready to send. Code
checks the facts and what the letter must say; a judgment asks a pinned model about the letter's
tone, and code decides from its answers whether a person should read the letter.

This is version 5, which declares the letter a free field, so replay holds it to the checks and
the judgment rather than to the accepted words; nothing an agent or the judge sees changed.
Version 4, frozen in [`v4/`](v4/README.md), is the same contract without it. Version 3, frozen in
[`v3/`](v3/README.md), asked the same warmth question, but its level 3 and its tie-break
contradicted each other on a generic line about the Fund's work; version 4 says such a line
counts, with the same bars. Version 2, frozen in [`v2/`](v2/README.md),
had the same fields, lookup and checks, and asked the model three questions about the letter's
tone where versions 3 and 4 ask one. Version 1, frozen in [`v1/`](v1/README.md), had no judgment.

The example illustrates the library. It implements the rules below and nothing more: it is not
tax or legal advice, and it doesn't cover what a real acknowledgment letter may need beyond these
rules.

## Input

| Field    | Meaning                        |
| -------- | ------------------------------ |
| `giftId` | The gift to thank: `gift-001`. |

## Fields

| Field        | Kind      | Meaning                                                                                 |
| ------------ | --------- | --------------------------------------------------------------------------------------- |
| `donorName`  | extracted | The donor's name, as the gift ledger has it.                                            |
| `giftCents`  | extracted | The gift's amount in cents.                                                             |
| `giftDate`   | extracted | The day the gift was received, `YYYY-MM-DD`.                                            |
| `goodsCents` | derived   | The value in cents of the goods or services the donor received for the gift; 0 if none. |
| `letter`     | derived   | The letter, ready to send.                                                              |

## Lookups

`find_gift({ giftId })` returns one gift from the synthetic ledger in `data/gifts.json`: the donor's name,
the amount in cents, the date, and a list of what the donor received in return, each with its
value in cents. `goodsCents` is the total of that list. An unknown gift id is an error.

## Checks

Amounts in the letter are written as US dollars with cents, the way `Intl.NumberFormat` writes
them for `en-US`: `$1,000.00`, `$249.99`. A letter that writes `$100` for a `$100.00` gift doesn't
state the amount.

In the order they run:

| Check                         | Severity | Covers                              | Rule                                                                                                                                                                                               |
| ----------------------------- | -------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `names_donor_and_amount`      | blocker  | `letter`, `donorName`, `giftCents`  | The letter contains the donor's name exactly and the gift amount in dollars.                                                                                                                       |
| `goods_or_services_statement` | blocker  | `letter`, `giftCents`, `goodsCents` | For a gift of $250.00 or more: if `goodsCents` is 0, the letter says "no goods or services", in any capitalization; otherwise it states `goodsCents` in dollars. Gifts under $250.00 need neither. |
| `fits_on_one_page`            | flag     | `letter`                            | The letter is at most 2,000 characters.                                                                                                                                                            |

The $250 line follows [IRS Publication 1771](https://www.irs.gov/pub/irs-pdf/p1771.pdf), which
requires a written acknowledgment, stating whether goods or services were provided, for a single
contribution of $250 or more.

The built-in checks also apply. Each extracted field must cite its field of the `find_gift`
result with `at`. The amount must equal the amount cited; the name and date must appear in the
text cited as whole words, so they come from the ledger rather than the agent. A name cut to some
of its words, such as "Alpha" for "Alpha Sample", still passes. Each derived field needs a
citation, or it raises a flag.

No check compares `goodsCents` with the ledger: the statement check only holds the letter to it.
A letter that agrees with a wrong `goodsCents` passes the checks.

## Judgment

The letter is judged as well as checked. When a submit has nothing blocked and no field missing,
one call to the pinned model, `anthropic/claude-sonnet-5-5`, answers one question about the
letter:

| Question | Asks                                                                | Answer          | Covers   |
| -------- | ------------------------------------------------------------------- | --------------- | -------- |
| `warmth` | How warm is the letter toward this donor, on the scale from 1 to 5? | a level, 1 to 5 | `letter` |

Each level is written as what the letter does, not how it reads, and adds one thing to the level
below it, so a letter fits one level:

1. States the facts the letter must carry, such as the name, the amount and the date, and no
   sentence thanks the donor, as a receipt or a confirmation of payment would.
2. Thanks the donor, but says nothing of what the gift supports beyond the Fund's name: the
   thanks stands alone, or comes with a phrase that names nothing, such as "it really helps".
3. Thanks the donor and says what the gift supports beyond the Fund's name, such as its
   programs, its work, its mission or the people it serves. A generic mention counts, in a stock
   phrase that would suit any donor, such as "your support helps us carry out our work" or "helps
   us continue our mission". Nothing else in it is particular to this donor.
4. Does all of level 3, and has a sentence written to this donor about a detail particular to
   them beyond the name, amount, date and goods statement: the event or items they received,
   spoken of to them rather than listed, or a detail from another source the letter cites, such
   as their table at an event.
5. Does all of level 4, and replies to words the donor wrote, such as a note sent with the gift
   that the letter cites: it answers what they said or asked, rather than only repeating it.

The model is also shown the question's criteria: check each level's addition in order, answer the
highest level the letter reaches with every level below it, count a generic mention of the
Fund's work or mission toward level 3, choose the lower of two levels only when the letter matches
neither level's text, and never place a letter above 3 for the facts it must state or for
phrases that would suit any donor. It sees only the letter and the sources it cites, and uses
those sources only to tell which details are particular to this donor. The gift ledger says what
a donor received but not what the Fund does with a gift, so no level asks for impact the sources
can't support.

Code then judges the answer with the gift's amount. A gift of $1,000.00 or more is large, and its
letter needs level 4; any other gift's letter needs level 3. A letter below its bar raises a flag
at `letter` that says the level and the bar. A person's answer agrees with the model's within one
level.

A flag sends the run to a person; the agent isn't asked to revise against it. The judgment never
blocks a submit.

Answers are kept by the request's key, a hash of the model, the questions with their criteria and
level descriptions, the letter and the sources it cites, so the same request is put to the model
once. Replay and CI judge from kept answers, and the golden offers carry their own, so neither
calls a model.
