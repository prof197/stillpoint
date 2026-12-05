# Coverage: invoice_from_po

Version 1. Written by the check evals; `npx vitest run evals -u` rewrites it.

| Field           | Kind                                                                       | `subtotal_is_sum_of_lines` | `billed_within_po` | `freight_already_in_po` | `closing_leaves_po_unbilled` | `extracted_matches_source`       |
| --------------- | -------------------------------------------------------------------------- | -------------------------- | ------------------ | ----------------------- | ---------------------------- | -------------------------------- |
| `lines`         | list: description (extracted), quantity (extracted), unitCents (extracted) | proven                     | proven             |                         | proven                       | description, quantity, unitCents |
| `freightCents`  | derived                                                                    |                            |                    | proven                  |                              |                                  |
| `subtotalCents` | derived                                                                    | proven                     |                    |                         |                              |                                  |
| `totalCents`    | derived                                                                    |                            |                    |                         |                              |                                  |

A contract check's column marks each field it covers: proven when break-one-field found a
change to the field that made the check fire on a golden offer where it had passed, not
proven when no change did. A field it doesn't cover is blank unless a change to the field
made the check fire, which break-one-field fails on. The built-in
`extracted_matches_source` covers every extracted value, or extracted part of a list,
by construction, so it needs no proof.

## Checks

- `subtotal_is_sum_of_lines`: blocker
- `billed_within_po`: blocker
- `freight_already_in_po`: flag
- `closing_leaves_po_unbilled`: flag

## Unchecked fields

- `totalCents`
