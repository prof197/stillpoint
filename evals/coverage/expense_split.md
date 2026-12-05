# Coverage: expense_split

Version 1. Written by the check evals; `npx vitest run evals -u` rewrites it.

| Field       | Kind    | `balances_sum_to_zero` | `balance_is_paid_minus_share` | `transfers_settle_everyone` | `minimal_transfers` | `extracted_matches_source` |
| ----------- | ------- | ---------------------- | ----------------------------- | --------------------------- | ------------------- | -------------------------- |
| `balances`  | derived | proven                 | proven                        |                             |                     |                            |
| `transfers` | derived |                        |                               | proven                      | proven              |                            |

A contract check's column marks each field it covers: proven when break-one-field found a
change to the field that made the check fire on a golden offer where it had passed, not
proven when no change did. A field it doesn't cover is blank unless a change to the field
made the check fire, which break-one-field fails on. The built-in
`extracted_matches_source` covers every extracted value, or extracted part of a list,
by construction, so it needs no proof.

## Checks

- `balances_sum_to_zero`: blocker
- `balance_is_paid_minus_share`: blocker, gate
- `transfers_settle_everyone`: blocker
- `minimal_transfers`: flag

## Unchecked fields

None: every field is covered by a contract check or the built-in `extracted_matches_source`.

## Golden offers

16 golden offers, each held to its exact findings, outcome and route: 3 settle, 4 go to review and 9 are blocked.
