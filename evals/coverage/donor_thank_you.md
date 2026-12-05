# Coverage: donor_thank_you

Version 1. Written by the check evals; `npx vitest run evals -u` rewrites it.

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

## Unchecked fields

None: every field is covered by a contract check or the built-in `extracted_matches_source`.

## Golden offers

24 golden offers, each held to its exact findings, outcome and route: 5 settle, 4 go to review and 15 are blocked.
