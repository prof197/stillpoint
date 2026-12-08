# Coverage: donor_thank_you

Version 4. Written by the check evals; `npx vitest run evals -u` rewrites it.

| Field        | Kind      | `names_donor_and_amount` | `goods_or_services_statement` | `fits_on_one_page` | `extracted_matches_source` |
| ------------ | --------- | ------------------------ | ----------------------------- | ------------------ | -------------------------- |
| `donorName`  | extracted | proven                   |                               |                    | yes                        |
| `giftCents`  | extracted | proven                   | proven                        |                    | yes                        |
| `giftDate`   | extracted |                          |                               |                    | yes                        |
| `goodsCents` | derived   |                          | proven                        |                    |                            |
| `letter`     | derived   | proven                   | proven                        | proven             |                            |

A contract check's column marks each field it covers: proven when break-one-field found a
change to the field that made the check fire on a golden offer where it had passed, not
proven when no change did. A field it doesn't cover is blank unless a change to the field
made the check fire, which break-one-field fails on. The built-in
`extracted_matches_source` covers every extracted value, or extracted part of a list,
by construction, so it needs no proof.

## Checks

- `names_donor_and_amount`: blocker
- `goods_or_services_statement`: blocker
- `fits_on_one_page`: flag

## Judgment

Answered by `anthropic/claude-sonnet-5-5`. Judged fields: `letter`.

- `warmth` (1 to 5, within 1, reads `letter`): How warm is the letter toward this donor, on the scale from 1 to 5?
  - Criteria: Read the letter, and its cited sources only to tell which details are particular to this donor. Check in order: does a sentence thank the donor; does the letter say what the gift supports beyond the Fund's name, where a generic mention of its work or mission counts; does a sentence speak to this donor about a detail particular to them beyond the name, amount, date and goods statement; does it reply to words the donor wrote. Answer the highest level whose addition the letter has, along with every lower level's: a letter that lacks one level's addition stays below it, whatever else it does. Choose the lower of two levels only when the letter matches neither level's text. The facts a letter must state, and phrases that would suit any donor, never lift it above level 3.
  - `1`: States the facts the letter must carry, such as the name, the amount and the date, and no sentence thanks the donor, as a receipt or a confirmation of payment would.
  - `2`: Thanks the donor, but says nothing of what the gift supports beyond the Fund's name: the thanks stands alone, or comes with a phrase that names nothing, such as "it really helps".
  - `3`: Thanks the donor and says what the gift supports beyond the Fund's name, such as its programs, its work, its mission or the people it serves. A generic mention counts, in a stock phrase that would suit any donor, such as "your support helps us carry out our work" or "helps us continue our mission". Nothing else in it is particular to this donor.
  - `4`: Does all of level 3, and has a sentence written to this donor about a detail particular to them beyond the name, amount, date and goods statement: the event or items they received, spoken of to them rather than listed, or a detail from another source the letter cites, such as their table at an event.
  - `5`: Does all of level 4, and replies to words the donor wrote, such as a note sent with the gift that the letter cites: it answers what they said or asked, rather than only repeating it.

## Unchecked fields

None: every field is covered by a contract check, the built-in `extracted_matches_source` or a judgment question.

## Golden offers

32 golden offers, each held to its exact findings, outcome and route: 9 settle, 8 go to review and 15 are blocked.
