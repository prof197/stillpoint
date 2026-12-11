# Coverage: draft_invoice

Version 1. Written by the check evals; `npx vitest run evals -u` rewrites it.

| Field        | Kind    | `taxIncluded` | `extracted_matches_source` |
| ------------ | ------- | ------------- | -------------------------- |
| `taxCents`   | derived | proven        |                            |
| `totalCents` | derived |               |                            |

A contract check's column marks each field it covers: proven when break-one-field found a
change to the field that made the check fire on a golden offer where it had passed, not
proven when no change did. A field it doesn't cover is blank unless a change to the field
made the check fire, which break-one-field fails on. The built-in
`extracted_matches_source` covers every extracted value, or extracted part of a list,
by construction, so it needs no proof.

## Checks

- `taxIncluded`: flag

## Unchecked fields

- `totalCents`

## Golden offers

10 golden offers, each held to its exact findings, outcome and route: 2 settle, 4 go to review and 4 are blocked.
