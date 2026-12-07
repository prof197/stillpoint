# Coverage: donor_thank_you

Version 2. Written by the check evals; `npx vitest run evals -u` rewrites it.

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

- `thanksThisGift` (yes / no, reads `letter`): Does the letter thank the donor for this specific gift?
- `readsWarm` (yes / no, reads `letter`): Would the donor read this letter as warm and personal?
- `register` (formal / warm / casual, reads `letter`): Which best describes the letter's register?

## Unchecked fields

None: every field is covered by a contract check, the built-in `extracted_matches_source` or a judgment question.

## Golden offers

29 golden offers, each held to its exact findings, outcome and route: 8 settle, 6 go to review and 15 are blocked.
