# Donor thank-you letter

A contract for thanking a donor: given a gift id, the agent looks the gift up in a ledger, copies
its facts, works out what the donor received in return, and writes a letter ready to send. Code
checks the facts and what the letter must say; whether its tone suits the donor is left to a
person.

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
