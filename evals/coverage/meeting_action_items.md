# Coverage: meeting_action_items

Version 3. Written by the check evals; `npx vitest run evals -u` rewrites it.

| Field   | Kind                                                                      | `owner_attended` | `due_not_before_meeting` | `item_has_due_date` | `at_most_ten_items` | `extracted_matches_source` |
| ------- | ------------------------------------------------------------------------- | ---------------- | ------------------------ | ------------------- | ------------------- | -------------------------- |
| `items` | list: owner (extracted), task (derived), due (derived), quote (extracted) | proven           | proven                   | proven              | proven              | owner, quote               |

A contract check's column marks each field it covers: proven when break-one-field found a
change to the field that made the check fire on a golden offer where it had passed, not
proven when no change did. A field it doesn't cover is blank unless a change to the field
made the check fire, which break-one-field fails on. The built-in
`extracted_matches_source` covers every extracted value, or extracted part of a list,
by construction, so it needs no proof.

## Checks

- `owner_attended`: blocker
- `due_not_before_meeting`: blocker
- `item_has_due_date`: flag
- `at_most_ten_items`: flag

## Unchecked fields

None: every field is covered by a contract check or the built-in `extracted_matches_source`.

## Golden offers

23 golden offers, each held to its exact findings, outcome and route: 4 settle, 5 go to review and 14 are blocked.
