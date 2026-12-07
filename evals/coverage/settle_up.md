# Coverage: settle_up

Version 1. Written by the check evals; `npx vitest run evals -u` rewrites it.

| Field       | Kind    | `balance_is_sum_of_trips` | `transfers_settle_everyone` | `minimal_transfers` | `extracted_matches_source` |
| ----------- | ------- | ------------------------- | --------------------------- | ------------------- | -------------------------- |
| `balances`  | derived | proven                    |                             |                     |                            |
| `transfers` | derived |                           | proven                      | proven              |                            |

A contract check's column marks each field it covers: proven when break-one-field found a
change to the field that made the check fire on a golden offer where it had passed, not
proven when no change did. A field it doesn't cover is blank unless a change to the field
made the check fire, which break-one-field fails on. The built-in
`extracted_matches_source` covers every extracted value, or extracted part of a list,
by construction, so it needs no proof.

## Checks

- `balance_is_sum_of_trips`: blocker, gate
- `transfers_settle_everyone`: blocker
- `minimal_transfers`: flag

## Unchecked fields

None: every field is covered by a contract check or the built-in `extracted_matches_source`.

## Golden offers

14 golden offers, each held to its exact findings, outcome and route: 4 settle, 4 go to review and 6 are blocked.
