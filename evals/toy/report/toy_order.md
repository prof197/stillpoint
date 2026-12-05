# Coverage: toy_order

Version 1. Written by the check evals; `npx vitest run evals -u` rewrites it.

| Field        | Kind      | `quantity_in_stock` | `total_is_quantity_times_price` | `large_order` | `extracted_matches_source` |
| ------------ | --------- | ------------------- | ------------------------------- | ------------- | -------------------------- |
| `quantity`   | extracted | proven              | proven                          |               | yes                        |
| `totalCents` | derived   |                     | proven                          | proven        |                            |

A contract check's column marks each field it covers: proven when break-one-field found a
change to the field that made the check fire on a golden offer where it had passed, not
proven when no change did. A field it doesn't cover is blank unless a change to the field
made the check fire, which break-one-field fails on. The built-in
`extracted_matches_source` covers every extracted value, or extracted part of a list,
by construction, so it needs no proof.

## Checks

- `quantity_in_stock`: blocker, gate
- `total_is_quantity_times_price`: blocker
- `large_order`: flag

## Unchecked fields

None: every field is covered by a contract check or the built-in `extracted_matches_source`.

## Golden offers

13 golden offers, each held to its exact findings, outcome and route: 2 settle, 3 go to review and 8 are blocked.
