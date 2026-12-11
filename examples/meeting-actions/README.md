# Meeting action items

The `meeting_action_items` contract asks for the action items from one meeting: who owns each,
what they'll do, when it's due, and the words in the transcript it comes from. It illustrates the
library: a list field mixing extracted and derived parts, an optional part, and checks that read
a recorded transcript and attendee list. It doesn't cover taking minutes. Its rules are the ones
listed below and no others, and the meetings and people are synthetic.

This is version 3, which declares each item's `task` free: a task can be worded many right ways,
so replay holds it to the checks, not to the accepted words. The quote is copied from the
transcript, so it stays exact. Version 2, frozen in [`v2/`](v2/README.md), is the same contract
without it.

## Input

| Key         | Meaning                         |
| ----------- | ------------------------------- |
| `meetingId` | The meeting, such as `mtg-001`. |

## Lookups

Each takes `{ meetingId }` and serves the synthetic meetings in `data/meetings.json`.

| Lookup           | Returns                                                                        |
| ---------------- | ------------------------------------------------------------------------------ |
| `get_transcript` | The meeting's title, its `date` (ISO), and `lines`, each `speaker` and `text`. |
| `get_attendees`  | `attendees`: everyone who attended, by name.                                   |

## Fields

| Field           | Kind      | Meaning                                                                      |
| --------------- | --------- | ---------------------------------------------------------------------------- |
| `items`         | list      | Every action item the meeting agreed.                                        |
| `items.i.owner` | extracted | Who owns the item, as the sources name them.                                 |
| `items.i.task`  | derived   | What the owner will do, in a short sentence.                                 |
| `items.i.due`   | derived   | When it's due, as an ISO date; optional, for items the meeting left undated. |
| `items.i.quote` | extracted | The words in the transcript the item comes from, as whole words.             |

An owner cites an attendee (`{ "source": "attendees", "at": "attendees.1" }`) or a transcript
line that names them; a quote cites the line's text (`lines.3.text`); the task and due date are
covered by one citation of the item itself (`items.0` citing `lines.3`).

## Rules

Checks read the newest recorded call to each lookup for the run's `meetingId`; calls for other
meetings are ignored. Every check covers `items`, the only field, and none gates.

| Check                    | Severity | Fires when                                                                                                                                   |
| ------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `owner_attended`         | blocker  | An owner isn't on the attendee list, compared exactly as the list spells the name; or there are items and the attendees weren't looked up.   |
| `due_not_before_meeting` | blocker  | A due date falls before the meeting's date; or an item has a due date and the transcript wasn't looked up. The meeting's own day is allowed. |
| `item_has_due_date`      | flag     | An item has no due date.                                                                                                                     |
| `at_most_ten_items`      | flag     | There are more than ten items.                                                                                                               |

Two rules come from the built-in checks rather than this contract:

- `extracted_matches_source` (blocker): each owner and quote cites a field of a recorded lookup
  with `at`. An owner cited to a speaker or an attendee must equal that name. A quote must
  appear in the transcript line it cites as whole words, with case and spacing unchanged, so a
  quote can be part of a line but can't stop inside a word or a number. Words cited to notes the
  agent supplied don't count.
- `derived_has_citation` (flag): each task and due date cites a source, at its own path or at
  its item's.

## What no check sees

- **Whether every action item was caught.** A list missing one passes.
- **Whether a task says what its owner agreed to.** The task is derived and only needs a
  citation; nothing compares its wording with the quote.
- **Whether a due date is the one the meeting set.** Any day from the meeting on passes, as does
  leaving out a date the meeting did set (that raises only the flag).
- **Whether the quote belongs to its item.** It must be in the transcript, not necessarily in
  the part about this task.

## Files

- `contract.ts`: the contract and the helpers its checks use.
- `meetings.ts`: the meetings' schemas and the two lookups.
- `data/meetings.json`: the synthetic meetings, read at run time, so editing them needs no
  version bump.
- `fixtures/`: runs, each an input and the lookup calls it made; results come from `data/meetings.json`.
- `golden/`: offers with the findings, outcome and route each must get.
