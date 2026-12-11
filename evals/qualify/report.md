# Qualification: expense_split

Version 2. Written by the qualification eval; `npx vitest run evals -u` rewrites it.

`plain_splitter` version 1, plain code with no model, replayed every generated eval of `expense_split` offline under version 2: the labeled cases in the committed agent-eval ledgers (`evals/agent/ledgers/expense_split/`), captured under version 1, each lookup served the result the case recorded.

| Cases replayed | Reproduced | Missed |
| -------------- | ---------- | ------ |
| 60             | 60         | 0      |

The ledgers hold 70 runs; 60 reached a review, and the rest never did, so they have no case. Of the 60 cases, 60 settled; a rejected case has no accepted values and doesn't count.

Every field is held to its accepted value exactly, except those the contract declares free because they have many right answers: `transfers`. A free field counts as reproduced when it is given and no blocker or flag stands at it, from the checks or a judgment. Held exactly, the replay would miss `transfers` on 33 of 60.

The input doesn't determine the transfers, so qualifying doesn't require the accepted ones: a fulfiller that picks another valid set still qualifies. Reported beside it, not required: transfers also equal the accepted ones as an unordered set in 60 of 60.

Recorded for `expense_split@2 fulfiller=plain_splitter@1#be8a06484dd40657d738735d400412793cf92c1e13f8fc45558f7f99a6b99254` by automated `qualification-eval` at 2026-12-06T20:46:25.048Z, over the case set hashed `f545ec5e0ecbf05817bc5641c70335a3365781f5c5bf09e0ebe4986dc6f4b931`.

## Misses

None: the fulfiller reproduced every case, so it qualifies, and its runs start at assist.
