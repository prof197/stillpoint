# Donor thank-you letter

A contract for thanking a donor: given a gift id, the agent looks the gift up in a ledger, copies
its facts, works out what the donor received in return, and writes a letter ready to send. Code
checks the facts and what the letter must say; a judgment asks a pinned model about the letter's
tone, and code decides from its answers whether a person should read the letter.

This is version 2. Version 1, frozen in [`v1/`](v1/README.md), had the same fields, lookup and
checks and no judgment.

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
one call to the pinned model, `anthropic/claude-sonnet-5-5`, answers three questions about the
letter, each from a fixed set of answers:

| Question         | Asks                                                    | Answer                       | Covers   |
| ---------------- | ------------------------------------------------------- | ---------------------------- | -------- |
| `thanksThisGift` | Does the letter thank the donor for this specific gift? | yes or no                    | `letter` |
| `readsWarm`      | Would the donor read this letter as warm and personal?  | yes or no                    | `letter` |
| `register`       | Which best describes the letter's register?             | `formal`, `warm` or `casual` | `letter` |

The model is shown only the letter and the sources it cites. Code then judges the answers with
the gift's amount:

- A miss is `thanksThisGift` or `readsWarm` answered no. A gift of $1,000.00 or more gets no
  slack: one miss raises a flag at `letter`. A smaller gift's letter may miss one, and a flag is
  raised only when it misses both. The flag names the questions answered no.
- A `casual` register is recorded as info at `letter`, which sends nothing to a person.

A flag sends the run to a person; the agent isn't asked to revise against it. The judgment never
blocks a submit.

Answers are kept by the request's key, a hash of the model, the questions, the letter and the
sources it cites, so the same request is put to the model once. Replay and CI judge from kept
answers, and the golden offers carry their own, so neither calls a model.
