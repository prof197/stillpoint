# Gate comparison

| Contract             | Provider  | Model             | First offers | Schema refused | Passed the schema, still wrong | Stopped by citations | Stopped by contract checks | Passed the schema, right | False alarms, citations | False alarms, contract checks | Fixed after a finding |
| -------------------- | --------- | ----------------- | -----------: | -------------: | -----------------------------: | -------------------: | -------------------------: | -----------------------: | ----------------------: | ----------------------------: | --------------------: |
| donor_thank_you@1    | anthropic | claude-haiku-5-5  |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             1 |                     0 |
| donor_thank_you@1    | anthropic | claude-sonnet-5-5 |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       1 |                             0 |                     0 |
| donor_thank_you@1    | google    | gemini-4-hydrogen |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             0 |                     0 |
| donor_thank_you@1    | google    | gemini-4-neon     |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             0 |                     0 |
| donor_thank_you@1    | openai    | gpt-6-luna        |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                      10 |                             0 |                     0 |
| donor_thank_you@1    | openai    | gpt-6.2-sol       |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             0 |                     0 |
| donor_thank_you@2    | anthropic | claude-haiku-5-5  |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             1 |                     0 |
| donor_thank_you@2    | anthropic | claude-sonnet-5-5 |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       1 |                             0 |                     0 |
| donor_thank_you@2    | google    | gemini-4-hydrogen |            9 |              0 |                              0 |                    0 |                          0 |                        9 |                       0 |                             0 |                     0 |
| donor_thank_you@2    | google    | gemini-4-neon     |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             0 |                     0 |
| donor_thank_you@2    | openai    | gpt-6-luna        |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       7 |                             0 |                     0 |
| donor_thank_you@2    | openai    | gpt-6.2-sol       |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             0 |                     0 |
| expense_split        | anthropic | claude-haiku-5-5  |           10 |              0 |                              2 |                    0 |                          2 |                        8 |                       0 |                             0 |                     2 |
| expense_split        | anthropic | claude-sonnet-5-5 |           10 |              0 |                              2 |                    0 |                          2 |                        8 |                       0 |                             0 |                     2 |
| expense_split        | google    | gemini-4-hydrogen |           10 |              0 |                              2 |                    0 |                          2 |                        8 |                       0 |                             0 |                     2 |
| expense_split        | google    | gemini-4-neon     |           10 |              0 |                              4 |                    0 |                          4 |                        6 |                       0 |                             0 |                     4 |
| expense_split        | openai    | gpt-6-luna        |           10 |              0 |                              2 |                    1 |                          1 |                        8 |                       4 |                             0 |                     2 |
| expense_split        | openai    | gpt-6.2-sol       |           10 |              0 |                              1 |                    0 |                          1 |                        9 |                       0 |                             0 |                     1 |
| invoice_from_po@1    | anthropic | claude-haiku-5-5  |            7 |              0 |                              0 |                    0 |                          0 |                        7 |                       0 |                             2 |                     0 |
| invoice_from_po@1    | anthropic | claude-sonnet-5-5 |            7 |              0 |                              1 |                    0 |                          1 |                        6 |                       0 |                             2 |                     0 |
| invoice_from_po@1    | google    | gemini-4-hydrogen |            7 |              0 |                              0 |                    0 |                          0 |                        7 |                       0 |                             2 |                     0 |
| invoice_from_po@1    | openai    | gpt-6-luna        |            7 |              0 |                              1 |                    0 |                          1 |                        6 |                       3 |                             1 |                     0 |
| invoice_from_po@1    | openai    | gpt-6.2-sol       |            7 |              0 |                              0 |                    0 |                          0 |                        7 |                       0 |                             2 |                     0 |
| invoice_from_po@2    | anthropic | claude-haiku-5-5  |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             2 |                     0 |
| invoice_from_po@2    | anthropic | claude-sonnet-5-5 |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             2 |                     0 |
| invoice_from_po@2    | google    | gemini-4-hydrogen |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             2 |                     0 |
| invoice_from_po@2    | google    | gemini-4-neon     |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             2 |                     0 |
| invoice_from_po@2    | openai    | gpt-6-luna        |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       6 |                             1 |                     0 |
| invoice_from_po@2    | openai    | gpt-6.2-sol       |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             2 |                     0 |
| meeting_action_items | anthropic | claude-haiku-5-5  |            9 |              1 |                              0 |                    0 |                          0 |                        8 |                       0 |                             2 |                     0 |
| meeting_action_items | anthropic | claude-sonnet-5-5 |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       1 |                             3 |                     0 |
| meeting_action_items | google    | gemini-4-hydrogen |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             3 |                     0 |
| meeting_action_items | google    | gemini-4-neon     |           10 |              0 |                              0 |                    0 |                          0 |                       10 |                       0 |                             3 |                     0 |
| meeting_action_items | openai    | gpt-6-luna        |           10 |              0 |                              2 |                    2 |                          0 |                        8 |                       0 |                             1 |                     2 |
| meeting_action_items | openai    | gpt-6.2-sol       |           10 |              0 |                              1 |                    0 |                          1 |                        9 |                       0 |                             3 |                     1 |
| **Total**            |           |                   |          333 |              1 |                             18 |                    3 |                         15 |                      314 |                      33 |                            37 |                    16 |

1 scored run had no offer from the agent to judge and is left out.

15 scored runs have no scored field left, every label of their input withdrawn, so they are left out: no offer of theirs can be right or wrong.

False alarms by the checks of the gate that raised them, each counted once per offer:

- `cites_recorded_source`: 30
- `closing_leaves_po_unbilled`: 20
- `at_most_ten_items`: 10
- `item_has_due_date`: 5
- `derived_has_citation`: 2
- `extracted_matches_source`: 2
- `goods_or_services_statement`: 2

Of the 33 citation false alarms, 30 came from offers citing a path that starts with `result.`, at the wrapper a client shows around a lookup's result.

**Too few errors to judge; the inputs were too easy.** 18 first offers passed the schema and were still wrong, across all providers and tiers, short of the 20 the bar needs.

Caveats: the offers came from agents asked to cite and shown the full tools, so an agent asked only for schema-valid output might behave differently; and the inputs and the checks were both written for these examples.
