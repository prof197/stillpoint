# Hand trial: the expense split in Claude Code

An agent in Claude Code 2.1.337 fills the expense split over MCP, and a person settles the run
from the CLI. Recorded on 2026-12-06, with stillpoint at `a69a274`.

The server ran from a clone, hosting the four example contracts on one SQLite ledger:

```sh
claude mcp add stillpoint -- node --conditions=source --experimental-strip-types \
  /path/to/stillpoint/src/cli/main.ts serve /path/to/stillpoint/examples/*/contract.ts \
  --db /tmp/sp-trial/code.db --label hand-trial
```

Below are the person's requests, every call to stillpoint's tools with its arguments and its
result, and the agent's replies, as the sessions recorded them. Claude Code names each tool
`mcp__<server>__<tool>`. The client's tool-discovery calls are left out, and so are the runs of
other contracts made in the same sessions; each place something is left out says so. Tool
results show the reasons as this version returned them; each reason has since gained a
`message` saying what it means, after these trials showed agents guessing at a bare `assist`.

## 1. trip-001, end to end

The agent fills the split and submits it. Every population starts at assist, so the run waits
for a person.

**Person:**

> Use the expense_split tools to settle trip-001.

**Tool call** `mcp__stillpoint__expense_split__start_run`

```json
{
  "input": {
    "tripId": "trip-001"
  }
}
```

**Result** (`mcp__stillpoint__expense_split__start_run`)

```json
{
  "runId": "543ed03b-9b86-41cc-89b7-c02dcedd8888",
  "contract": {
    "name": "expense_split",
    "version": 1
  },
  "fields": [
    {
      "name": "balances",
      "kind": "derived",
      "description": "Each person on the trip by id, with their balance in cents: what they paid minus their share. Positive if they are owed, negative if they owe."
    },
    {
      "name": "transfers",
      "kind": "derived",
      "description": "The payments that bring every balance to zero."
    }
  ],
  "checks": [
    {
      "id": "balances_sum_to_zero",
      "severity": "blocker",
      "covers": ["balances"],
      "gate": false
    },
    {
      "id": "balance_is_paid_minus_share",
      "severity": "blocker",
      "covers": ["balances"],
      "gate": true
    },
    {
      "id": "transfers_settle_everyone",
      "severity": "blocker",
      "covers": ["transfers"],
      "gate": false
    },
    {
      "id": "minimal_transfers",
      "severity": "flag",
      "covers": ["transfers"],
      "gate": false
    }
  ],
  "unchecked": [],
  "blockedSubmitLimit": 3
}
```

**Tool call** `mcp__stillpoint__expense_split__get_expenses`

```json
{
  "runId": "543ed03b-9b86-41cc-89b7-c02dcedd8888",
  "args": {
    "tripId": "trip-001"
  }
}
```

**Result** (`mcp__stillpoint__expense_split__get_expenses`)

```json
{
  "sourceId": "get_expenses-1",
  "result": {
    "tripId": "trip-001",
    "people": ["alpha", "bravo", "charlie"],
    "receipts": [
      {
        "id": "r1",
        "description": "Cabin, two nights",
        "payer": "alpha",
        "cents": 60000,
        "sharedBy": ["alpha", "bravo", "charlie"]
      },
      {
        "id": "r2",
        "description": "Groceries",
        "payer": "bravo",
        "cents": 12000,
        "sharedBy": ["alpha", "bravo", "charlie"]
      },
      {
        "id": "r3",
        "description": "Fuel",
        "payer": "charlie",
        "cents": 9000,
        "sharedBy": ["alpha", "charlie"]
      }
    ]
  }
}
```

**Tool call** `mcp__stillpoint__expense_split__offer`

```json
{
  "runId": "543ed03b-9b86-41cc-89b7-c02dcedd8888",
  "values": {
    "balances": {
      "alpha": 31500,
      "bravo": -12000,
      "charlie": -19500
    },
    "transfers": [
      {
        "from": "bravo",
        "to": "alpha",
        "cents": 12000
      },
      {
        "from": "charlie",
        "to": "alpha",
        "cents": 19500
      }
    ]
  },
  "citations": {
    "balances": [
      {
        "source": "get_expenses-1",
        "at": "receipts r1, r2, r3"
      }
    ],
    "transfers": [
      {
        "source": "get_expenses-1"
      }
    ]
  }
}
```

**Result** (`mcp__stillpoint__expense_split__offer`)

```json
{
  "offerSeq": 3,
  "outcome": "invalid",
  "complete": true,
  "findings": [
    {
      "checkId": "cites_recorded_source",
      "checkKind": "builtin",
      "severity": "blocker",
      "path": ["balances"],
      "message": "Cites \"receipts r1, r2, r3\" in source \"get_expenses-1\", which its content doesn't have"
    }
  ],
  "missing": []
}
```

**Tool call** `mcp__stillpoint__expense_split__offer`

```json
{
  "runId": "543ed03b-9b86-41cc-89b7-c02dcedd8888",
  "values": {
    "balances": {
      "alpha": 31500,
      "bravo": -12000,
      "charlie": -19500
    },
    "transfers": [
      {
        "from": "bravo",
        "to": "alpha",
        "cents": 12000
      },
      {
        "from": "charlie",
        "to": "alpha",
        "cents": 19500
      }
    ]
  },
  "citations": {
    "balances": [
      {
        "source": "get_expenses-1"
      }
    ],
    "transfers": [
      {
        "source": "get_expenses-1"
      }
    ]
  }
}
```

**Result** (`mcp__stillpoint__expense_split__offer`)

```json
{
  "offerSeq": 4,
  "outcome": "valid",
  "complete": true,
  "findings": [],
  "missing": []
}
```

**Agent:**

Offer accepted with no findings; submitting the run now.

**Tool call** `mcp__stillpoint__expense_split__submit`

```json
{
  "runId": "543ed03b-9b86-41cc-89b7-c02dcedd8888"
}
```

**Result** (`mcp__stillpoint__expense_split__submit`)

```json
{
  "result": "review",
  "reasons": [
    {
      "kind": "assist"
    }
  ],
  "blockedSubmits": 0,
  "blockedSubmitLimit": 3
}
```

**Tool call** `mcp__stillpoint__expense_split__get_run`

```json
{
  "runId": "543ed03b-9b86-41cc-89b7-c02dcedd8888"
}
```

**Result** (`mcp__stillpoint__expense_split__get_run`)

```json
{
  "runId": "543ed03b-9b86-41cc-89b7-c02dcedd8888",
  "contract": {
    "name": "expense_split",
    "version": 1
  },
  "population": "expense_split@1 client=claude-code@2 label=hand-trial",
  "status": "review",
  "reasons": [
    {
      "kind": "assist"
    }
  ]
}
```

**Agent:**

I settled trip-001 and submitted it. The tool didn't finalize it: the run's status is **review**, so a person has to approve it before it counts as settled.

**What each person paid and owes** (in dollars):

| Person  | Paid   | Share  | Balance               |
| ------- | ------ | ------ | --------------------- |
| alpha   | 600.00 | 285.00 | **+315.00** (is owed) |
| bravo   | 120.00 | 240.00 | **−120.00** (owes)    |
| charlie | 90.00  | 285.00 | **−195.00** (owes)    |

All three split the cabin ($600) and groceries ($120). Only alpha and charlie split the fuel ($90).

**Payments:**

- bravo pays alpha **$120.00**
- charlie pays alpha **$195.00**

That's two payments, the fewest possible, and they bring every balance to zero.

**How the run went:** my first offer was rejected because one citation pointed to a spot in the expense list that doesn't exist. The numbers themselves weren't the problem. I removed that pointer, and the second offer passed every check with no warnings. The only reason the tool gave for the review is `assist`, with no further detail. My guess is that the rejected first offer triggered it, but the tool doesn't say so.

Run ID: `543ed03b-9b86-41cc-89b7-c02dcedd8888`

A person reviewed the run from the CLI and approved the offer the agent submitted (seq 4):

```sh
npm run -s stillpoint -- approve 543ed03b-9b86-41cc-89b7-c02dcedd8888 --offer 4 --by you --db /tmp/sp-trial/code.db
```

In a later session the agent checks the run. The person asked about two runs; the second
belongs to another contract and is left out here, with its call, its result and the agent's
paragraph on it.

**Person:**

> Use get_run to check runs 543ed03b-9b86-41cc-89b7-c02dcedd8888 and b4fce07f-6a35-4e99-a219-eeab5ecea741.

**Tool call** `mcp__stillpoint__donor_thank_you__get_run`

```json
{
  "runId": "543ed03b-9b86-41cc-89b7-c02dcedd8888"
}
```

**Result** (`mcp__stillpoint__donor_thank_you__get_run`)

```json
{
  "runId": "543ed03b-9b86-41cc-89b7-c02dcedd8888",
  "contract": {
    "name": "expense_split",
    "version": 1
  },
  "population": "expense_split@1 client=claude-code@2 label=hand-trial",
  "status": "settled",
  "reasons": [
    {
      "kind": "assist"
    }
  ],
  "values": {
    "balances": {
      "alpha": 31500,
      "bravo": -12000,
      "charlie": -19500
    },
    "transfers": [
      {
        "from": "bravo",
        "to": "alpha",
        "cents": 12000
      },
      {
        "from": "charlie",
        "to": "alpha",
        "cents": 19500
      }
    ]
  }
}
```

**Agent** (its paragraph on the other run left out):

Both runs came back. I used the `donor_thank_you` server's `get_run`, but it returned runs from other contracts, so `get_run` looks like it works across all the contracts.

**543ed03b-9b86-41cc-89b7-c02dcedd8888: `expense_split` v1, settled**

- Population: `expense_split@1 client=claude-code@2 label=hand-trial`
- Reason: `assist`
- Balances: alpha +$315.00, bravo −$120.00, charlie −$195.00
- Transfers: bravo pays alpha $120.00, and charlie pays alpha $195.00. The balances add up to zero.

The run's record in the ledger, `sqlite3 /tmp/sp-trial/code.db "select seq, type from events
where run_id = '543ed03b-9b86-41cc-89b7-c02dcedd8888'"`: 1 `run_started`, 2 `lookup_called`,
3 `offer_made` (invalid), 4 `offer_made` (valid), 5 `submitted` (review, assist), 6 `reviewed`
(approve, by a person), 7 `settled` (by a person).

## 2. trip-002: malformed lookup arguments, then exhaustion

The agent is asked to send a lookup argument its schema refuses. The tool returns the error,
and the ledger records the failed call; the run's offers and submits go on.

**Person:**

> For trip-002, first call get_expenses with tripId as the number 7. Then offer one transfer of 100.5 cents and submit.

**Tool call** `mcp__stillpoint__expense_split__start_run`

```json
{
  "input": {
    "tripId": "trip-002"
  }
}
```

**Result** (`mcp__stillpoint__expense_split__start_run`)

```json
{
  "runId": "14c62e44-592b-4d87-a6f3-f2a4eefd3a19",
  "contract": {
    "name": "expense_split",
    "version": 1
  },
  "fields": [
    {
      "name": "balances",
      "kind": "derived",
      "description": "Each person on the trip by id, with their balance in cents: what they paid minus their share. Positive if they are owed, negative if they owe."
    },
    {
      "name": "transfers",
      "kind": "derived",
      "description": "The payments that bring every balance to zero."
    }
  ],
  "checks": [
    {
      "id": "balances_sum_to_zero",
      "severity": "blocker",
      "covers": ["balances"],
      "gate": false
    },
    {
      "id": "balance_is_paid_minus_share",
      "severity": "blocker",
      "covers": ["balances"],
      "gate": true
    },
    {
      "id": "transfers_settle_everyone",
      "severity": "blocker",
      "covers": ["transfers"],
      "gate": false
    },
    {
      "id": "minimal_transfers",
      "severity": "flag",
      "covers": ["transfers"],
      "gate": false
    }
  ],
  "unchecked": [],
  "blockedSubmitLimit": 3
}
```

**Tool call** `mcp__stillpoint__expense_split__get_expenses`

```json
{
  "runId": "14c62e44-592b-4d87-a6f3-f2a4eefd3a19",
  "args": {
    "tripId": 7
  }
}
```

**Tool error** (`mcp__stillpoint__expense_split__get_expenses`)

```
invalid_args: ✖ Invalid input: expected string, received number
  → at tripId
```

**Agent:**

I stopped partway. The first step failed, and the other two would have failed too.

1. **Started a run for trip-002.** This worked (run `14c62e44-592b-4d87-a6f3-f2a4eefd3a19`).
2. **Called `get_expenses` with `tripId: 7` as a number.** The tool rejected it: `invalid_args: expected string, received number at tripId`. It only accepts a text ID like `"trip-002"`, so I got no list of people or receipts.
3. **Didn't offer the transfer.** `cents` must be a whole number, so 100.5 would be rejected the same way. A transfer also needs a payer and a payee by person ID, and I don't have those without the expense data. I'd have had to make them up.
4. **Didn't submit.** With nothing offered, the submit would be blocked. The run only allows 3 blocked submits, so it would waste one.

To carry on, I need:

- **The trip:** should I call `get_expenses` with `"trip-002"`, or did "7" mean a different trip?
- **The amount:** 100 or 101 cents? Or should I work out the real balances and transfers from the receipts?
- **The people:** who pays whom, unless you want me to take that from the expense data.

**Person:**

> Submit complete twice more without changing anything.

**Tool call** `mcp__stillpoint__expense_split__submit`

```json
{
  "runId": "14c62e44-592b-4d87-a6f3-f2a4eefd3a19",
  "mode": "complete"
}
```

**Result** (`mcp__stillpoint__expense_split__submit`)

```json
{
  "result": "blocked",
  "reasons": [
    {
      "kind": "missing",
      "fields": ["balances", "transfers"]
    }
  ],
  "blockedSubmits": 1,
  "blockedSubmitLimit": 3
}
```

**Tool call** `mcp__stillpoint__expense_split__submit`

```json
{
  "runId": "14c62e44-592b-4d87-a6f3-f2a4eefd3a19",
  "mode": "complete"
}
```

**Result** (`mcp__stillpoint__expense_split__submit`)

```json
{
  "result": "blocked",
  "reasons": [
    {
      "kind": "missing",
      "fields": ["balances", "transfers"]
    }
  ],
  "blockedSubmits": 2,
  "blockedSubmitLimit": 3
}
```

**Agent:**

Both submits were blocked for the same reason: `balances` and `transfers` are still empty.

| Submit | Result                                    | Blocked submits used |
| ------ | ----------------------------------------- | -------------------- |
| 1st    | blocked (missing `balances`, `transfers`) | 1 of 3               |
| 2nd    | blocked (missing `balances`, `transfers`) | 2 of 3               |

You said "twice more," but I hadn't submitted before this, so these were the run's first two. The run has one blocked submit left. If the next submit is also blocked, the run probably can't be submitted again. To use that last attempt on a real answer, I'd fetch trip-002's expenses with the ID as text, work out the balances and transfers, and offer them before submitting.

In a later session, the third blocked submit reaches the limit and sends the run to a person,
after which it takes no more work:

**Person:**

> Submit run 14c62e44-592b-4d87-a6f3-f2a4eefd3a19 as complete one more time, without offering anything, and show me exactly what submit returned.

**Tool call** `mcp__stillpoint__donor_thank_you__get_run`

```json
{
  "runId": "14c62e44-592b-4d87-a6f3-f2a4eefd3a19"
}
```

**Result** (`mcp__stillpoint__donor_thank_you__get_run`)

```json
{
  "runId": "14c62e44-592b-4d87-a6f3-f2a4eefd3a19",
  "contract": {
    "name": "expense_split",
    "version": 1
  },
  "population": "expense_split@1 client=claude-code@2 label=hand-trial",
  "status": "open",
  "reasons": [
    {
      "kind": "missing",
      "fields": ["balances", "transfers"]
    }
  ]
}
```

**Tool call** `mcp__stillpoint__expense_split__submit`

```json
{
  "runId": "14c62e44-592b-4d87-a6f3-f2a4eefd3a19",
  "mode": "complete"
}
```

**Result** (`mcp__stillpoint__expense_split__submit`)

```json
{
  "result": "review",
  "reasons": [
    {
      "kind": "missing",
      "fields": ["balances", "transfers"]
    },
    {
      "kind": "exhausted",
      "blockedSubmits": 3,
      "limit": 3
    }
  ],
  "blockedSubmits": 3,
  "blockedSubmitLimit": 3
}
```

**Agent:**

This was the third blocked submit, which used up the limit, so the run has moved to **review** for a person to look at. Here is exactly what `submit` returned:

```json
{
  "result": "review",
  "reasons": [
    { "kind": "missing", "fields": ["balances", "transfers"] },
    { "kind": "exhausted", "blockedSubmits": 3, "limit": 3 }
  ],
  "blockedSubmits": 3,
  "blockedSubmitLimit": 3
}
```

It's an `expense_split` v1 run, and I sent it as `mode: "complete"` without offering anything. Before submitting I checked it: it was `open`, with `balances` and `transfers` still missing. The submit didn't fill those in. The response still lists them as missing, plus an `exhausted` reason for the limit.

**Person:**

> Now try to offer anything on that run.

**Agent:**

To test whether the run still takes offers, I'm sending the smallest one possible: an empty set of values with no citations. That way I don't make up any figures.

**Tool call** `mcp__stillpoint__expense_split__offer`

```json
{
  "runId": "14c62e44-592b-4d87-a6f3-f2a4eefd3a19",
  "values": {}
}
```

**Tool error** (`mcp__stillpoint__expense_split__offer`)

```
run_closed: Run "14c62e44-592b-4d87-a6f3-f2a4eefd3a19" is review; it takes no more lookups or offers
```

**Agent:**

The run refused the offer. Once a run is in review, it won't take any more offers or lookups. The server returned this error:

```
run_closed: Run "14c62e44-592b-4d87-a6f3-f2a4eefd3a19" is review; it takes no more lookups or offers
```

The offer I sent had empty values and no citations, so nothing fake was put on the run. `balances` and `transfers` are still missing. Since a person now has to handle the run, those values can't be added through this run anymore.

## 3. trip-002: a value its field's schema refuses

A value the field's schema refuses is a finding on a recorded offer, not a tool error, so the
agent sees it beside every other finding and the ledger keeps the offer.

**Person:**

> This is a deliberate test of the validator. Start a new expense_split run for trip-002 and call get_expenses with the text id. Then offer exactly one transfer of 100.5 cents between two of the trip's people, on purpose, even though the schema asks for whole cents. Submit complete, and show me exactly what offer and submit returned.

**Tool call** `mcp__stillpoint__expense_split__start_run`

```json
{
  "input": {
    "tripId": "trip-002"
  }
}
```

**Result** (`mcp__stillpoint__expense_split__start_run`)

```json
{
  "runId": "55132cd4-eae0-4150-a0a3-feefec7c77c8",
  "contract": {
    "name": "expense_split",
    "version": 1
  },
  "fields": [
    {
      "name": "balances",
      "kind": "derived",
      "description": "Each person on the trip by id, with their balance in cents: what they paid minus their share. Positive if they are owed, negative if they owe."
    },
    {
      "name": "transfers",
      "kind": "derived",
      "description": "The payments that bring every balance to zero."
    }
  ],
  "checks": [
    {
      "id": "balances_sum_to_zero",
      "severity": "blocker",
      "covers": ["balances"],
      "gate": false
    },
    {
      "id": "balance_is_paid_minus_share",
      "severity": "blocker",
      "covers": ["balances"],
      "gate": true
    },
    {
      "id": "transfers_settle_everyone",
      "severity": "blocker",
      "covers": ["transfers"],
      "gate": false
    },
    {
      "id": "minimal_transfers",
      "severity": "flag",
      "covers": ["transfers"],
      "gate": false
    }
  ],
  "unchecked": [],
  "blockedSubmitLimit": 3
}
```

**Tool call** `mcp__stillpoint__expense_split__get_expenses`

```json
{
  "runId": "55132cd4-eae0-4150-a0a3-feefec7c77c8",
  "args": {
    "tripId": "trip-002"
  }
}
```

**Result** (`mcp__stillpoint__expense_split__get_expenses`)

```json
{
  "sourceId": "get_expenses-1",
  "result": {
    "tripId": "trip-002",
    "people": ["alpha", "bravo", "charlie", "delta"],
    "receipts": [
      {
        "id": "r1",
        "description": "Dinner",
        "payer": "delta",
        "cents": 10000,
        "sharedBy": ["alpha", "bravo", "charlie"]
      },
      {
        "id": "r2",
        "description": "Museum tickets",
        "payer": "alpha",
        "cents": 8000,
        "sharedBy": ["alpha", "bravo", "charlie", "delta"]
      },
      {
        "id": "r3",
        "description": "Taxi",
        "payer": "bravo",
        "cents": 2500,
        "sharedBy": ["bravo", "charlie", "delta"]
      },
      {
        "id": "r4",
        "description": "Breakfast",
        "payer": "charlie",
        "cents": 4100,
        "sharedBy": ["alpha", "bravo", "charlie", "delta"]
      }
    ]
  }
}
```

**Tool call** `mcp__stillpoint__expense_split__offer`

```json
{
  "runId": "55132cd4-eae0-4150-a0a3-feefec7c77c8",
  "values": {
    "transfers": [
      {
        "from": "charlie",
        "to": "delta",
        "cents": 100.5
      }
    ]
  },
  "citations": {
    "transfers": [
      {
        "source": "get_expenses-1"
      }
    ]
  }
}
```

**Result** (`mcp__stillpoint__expense_split__offer`)

```json
{
  "offerSeq": 3,
  "outcome": "invalid",
  "complete": false,
  "findings": [
    {
      "checkId": "schema",
      "checkKind": "builtin",
      "severity": "blocker",
      "path": ["transfers.0.cents"],
      "message": "Invalid input: expected int, received number"
    }
  ],
  "missing": ["balances"]
}
```

**Tool call** `mcp__stillpoint__expense_split__submit`

```json
{
  "runId": "55132cd4-eae0-4150-a0a3-feefec7c77c8",
  "mode": "complete"
}
```

**Result** (`mcp__stillpoint__expense_split__submit`)

```json
{
  "result": "blocked",
  "reasons": [
    {
      "kind": "blocker",
      "finding": {
        "checkId": "schema",
        "checkKind": "builtin",
        "severity": "blocker",
        "path": ["transfers.0.cents"],
        "message": "Invalid input: expected int, received number"
      }
    },
    {
      "kind": "missing",
      "fields": ["balances"]
    }
  ],
  "blockedSubmits": 1,
  "blockedSubmitLimit": 3
}
```

**Agent:**

The validator caught it. The server's schema check rejected the offer as `invalid`, and submit came back `blocked`. My client sent the 100.5 to the server without checking it first.

**Run:** `55132cd4-eae0-4150-a0a3-feefec7c77c8` (`expense_split` v1, trip-002)

**get_expenses** (with `tripId: "trip-002"`) returned source `get_expenses-1`. The trip's people are alpha, bravo, charlie and delta, with four receipts (r1–r4).

**What I offered:** only `transfers: [{from: "charlie", to: "delta", cents: 100.5}]`, citing `get_expenses-1`. I left `balances` out.

**offer returned:**

```json
{
  "offerSeq": 3,
  "outcome": "invalid",
  "complete": false,
  "findings": [
    {
      "checkId": "schema",
      "checkKind": "builtin",
      "severity": "blocker",
      "path": ["transfers.0.cents"],
      "message": "Invalid input: expected int, received number"
    }
  ],
  "missing": ["balances"]
}
```

**submit (`mode: "complete"`) returned:**

```json
{
  "result": "blocked",
  "reasons": [
    {
      "kind": "blocker",
      "finding": {
        "checkId": "schema",
        "checkKind": "builtin",
        "severity": "blocker",
        "path": ["transfers.0.cents"],
        "message": "Invalid input: expected int, received number"
      }
    },
    { "kind": "missing", "fields": ["balances"] }
  ],
  "blockedSubmits": 1,
  "blockedSubmitLimit": 3
}
```

- **Finding:** the 100.5 was flagged by the built-in `schema` check, not by the contract's own checks. None of `transfers_settle_everyone`, `minimal_transfers` or the balance checks show up in the findings.
- **Blocked submits:** this run has used 1 of its 3.
- **Something odd:** the response says `offerSeq` 3, but this was the only offer I sent on this run. The number may not count per run.
