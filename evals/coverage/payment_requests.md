# Coverage: payment_requests

Version 1. Written by the check evals; `npx vitest run evals -u` rewrites it.

| Field      | Kind                                                                          | `one_request_per_transfer` | `note_names_payee_and_amount` | `extracted_matches_source` |
| ---------- | ----------------------------------------------------------------------------- | -------------------------- | ----------------------------- | -------------------------- |
| `requests` | list: payer (extracted), payee (extracted), cents (extracted), note (derived) | proven                     | proven                        | payer, payee, cents        |

A contract check's column marks each field it covers: proven when break-one-field found a
change to the field that made the check fire on a golden offer where it had passed, not
proven when no change did. A field it doesn't cover is blank unless a change to the field
made the check fire, which break-one-field fails on. The built-in
`extracted_matches_source` covers every extracted value, or extracted part of a list,
by construction, so it needs no proof.

## Checks

- `one_request_per_transfer`: blocker
- `note_names_payee_and_amount`: blocker

## Unchecked fields

None: every field is covered by a contract check or the built-in `extracted_matches_source`.

## Golden offers

12 golden offers, each held to its exact findings, outcome and route: 4 settle, 2 go to review and 6 are blocked.
