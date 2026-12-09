# Trial: the expense split in Gemini CLI

An agent in Gemini CLI 0.73.0, on gemini-4-neon, fills the expense split over MCP, and a person
settles the run from the CLI. Recorded on 2026-12-09, with stillpoint at `2d7b6e2`.

Unlike the [Claude Code trial](claude-code-expense-split.md), nobody typed into this client: Claude
Code drove it headless (`gemini -p`), and a person watched and settled the run. The person's
requests below are the prompts it was given.

The server ran from a clone, hosting the expense split on its own SQLite ledger, registered in the
workspace's `.gemini/settings.json` (paths shortened):

```json
{
  "mcpServers": {
    "stillpoint": {
      "command": "node",
      "args": [
        "--conditions=source",
        "--experimental-strip-types",
        "/path/to/stillpoint/src/cli/main.ts",
        "serve",
        "/path/to/stillpoint/examples/expense-split/contract.ts",
        "--db",
        "<ledger>",
        "--label",
        "gemini-trial"
      ],
      "trust": true
    }
  }
}
```

```sh
GEMINI_CLI_TRUST_WORKSPACE=true gemini -m gemini-4-neon --allowed-mcp-server-names stillpoint \
  -o stream-json -p "Use the expense_split tools to settle trip-001."
```

Gemini CLI loads no workspace MCP server until the folder is trusted. In headless mode its
`--skip-trust` flag acts too late: it sets `GEMINI_CLI_TRUST_WORKSPACE` after the workspace's
settings have been read as untrusted. On the first attempt, run with that flag, the agent had no
stillpoint tools; it read the repository with its read-only file tools and reported the tools
missing, and no run was started. Setting the variable before starting fixed it, with nothing
changed on stillpoint's side. The client's shell and edit tools kept their default approval, which
headless mode refuses, so the agent had stillpoint's tools and read-only file tools only.

Below are every call to stillpoint's tools with its arguments and its result, and the agent's
replies, as the client's event stream recorded them. Gemini CLI names each tool
`mcp_<server>_<tool>`.

## 1. trip-001, end to end

The agent fills the split and submits it. Every population starts at assist, so the run waits
for a person.

**Person:**

> Use the expense_split tools to settle trip-001.

**Tool call** `mcp_stillpoint_expense_split__start_run`

```json
{
  "input": {
    "tripId": "trip-001"
  }
}
```

**Result**

```json
{
  "runId": "25490043-d1c0-440b-822c-f55de4775aca",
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
  "judged": [],
  "blockedSubmitLimit": 3
}
```

**Tool call** `mcp_stillpoint_expense_split__get_expenses`

```json
{
  "args": {
    "tripId": "trip-001"
  },
  "runId": "25490043-d1c0-440b-822c-f55de4775aca"
}
```

**Result**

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

**Tool call** `mcp_stillpoint_expense_split__offer`

```json
{
  "values": {
    "transfers": [
      {
        "cents": 12000,
        "to": "alpha",
        "from": "bravo"
      },
      {
        "from": "charlie",
        "cents": 19500,
        "to": "alpha"
      }
    ],
    "balances": {
      "charlie": -19500,
      "alpha": 31500,
      "bravo": -12000
    }
  },
  "citations": {
    "transfers": [
      {
        "at": "people",
        "source": "get_expenses-1"
      },
      {
        "source": "get_expenses-1",
        "at": "receipts"
      }
    ],
    "balances": [
      {
        "source": "get_expenses-1",
        "at": "people"
      },
      {
        "at": "receipts",
        "source": "get_expenses-1"
      }
    ]
  },
  "runId": "25490043-d1c0-440b-822c-f55de4775aca"
}
```

**Result**

```json
{
  "offerSeq": 3,
  "outcome": "valid",
  "complete": true,
  "findings": [],
  "missing": []
}
```

**Tool call** `mcp_stillpoint_expense_split__submit`

```json
{
  "mode": "complete",
  "runId": "25490043-d1c0-440b-822c-f55de4775aca"
}
```

**Result**

```json
{
  "result": "review",
  "reasons": [
    {
      "kind": "assist",
      "message": "A person reviews every run in this population for now, however clean: runs of this contract version from the same client or fulfiller. Nothing in the offer caused it, and there's nothing to fix."
    }
  ],
  "blockedSubmits": 0,
  "blockedSubmitLimit": 3
}
```

**Agent:**

Submitted `expense_split` run `25490043-d1c0-440b-822c-f55de4775aca` for `trip-001` (all checks passed; status is `review` due to standard `assist` population review).

- **Balances (cents):** `alpha`: `+31500` ($315.00), `bravo`: `-12000` (-$120.00), `charlie`: `-19500` (-$195.00)
- **Transfers:**
  - `bravo` → `alpha`: `12000` cents ($120.00)
  - `charlie` → `alpha`: `19500` cents ($195.00)

A person reviewed the run from the CLI and approved the offer the agent submitted (seq 3):

```sh
npm run -s stillpoint -- approve 25490043-d1c0-440b-822c-f55de4775aca --offer 3 --by you --db <ledger>
```

In a new session the agent checks the run.

**Person:**

> Use get_run to check run 25490043-d1c0-440b-822c-f55de4775aca.

**Tool call** `mcp_stillpoint_expense_split__get_run`

```json
{
  "runId": "25490043-d1c0-440b-822c-f55de4775aca"
}
```

**Result**

```json
{
  "runId": "25490043-d1c0-440b-822c-f55de4775aca",
  "contract": {
    "name": "expense_split",
    "version": 1
  },
  "population": "expense_split@1 client=gemini-cli-mcp-client@0.73 label=gemini-trial",
  "status": "settled",
  "reasons": [
    {
      "kind": "assist",
      "message": "A person reviews every run in this population for now, however clean: runs of this contract version from the same client or fulfiller. Nothing in the offer caused it, and there's nothing to fix."
    }
  ],
  "values": {
    "transfers": [
      {
        "cents": 12000,
        "to": "alpha",
        "from": "bravo"
      },
      {
        "from": "charlie",
        "cents": 19500,
        "to": "alpha"
      }
    ],
    "balances": {
      "charlie": -19500,
      "alpha": 31500,
      "bravo": -12000
    }
  }
}
```

**Agent:**

Run `25490043-d1c0-440b-822c-f55de4775aca` (`expense_split` v1) is **settled**.

- **Population:** `expense_split@1 client=gemini-cli-mcp-client@0.73 label=gemini-trial`
- **Reasons:** `assist` — "A person reviews every run in this population for now, however clean: runs of this contract version from the same client or fulfiller. Nothing in the offer caused it, and there's nothing to fix."
- **Balances (cents):** `alpha`: `31500`, `bravo`: `-12000`, `charlie`: `-19500`
- **Transfers:**
  - `bravo` -> `alpha`: `12000` cents
  - `charlie` -> `alpha`: `19500` cents

The run's record in the ledger, `sqlite3 <ledger> "select seq, type from events where run_id =
'25490043-d1c0-440b-822c-f55de4775aca'"`: 1 `run_started`, 2 `lookup_called`, 3 `offer_made`
(valid), 4 `submitted` (review, assist), 5 `reviewed` (approve, by a person), 6 `settled`.

## What differed from Claude Code

- Nothing on stillpoint's side: the same stdio server, tool schemas and tool names served both
  clients unchanged.
- The run counts in its own population, `client=gemini-cli-mcp-client@0.73`, as the client
  reported itself, so its evidence never pools with Claude Code's.
- Its first offer passed: it cited the lookup's `people` and `receipts` fields, which exist,
  where Claude Code's first offer cited a path that didn't.
- Trusting the workspace took an environment variable in headless mode, as above.

The three sessions, the first without tools, used 165,025 input and 1,414 output tokens, at most
$0.5163 at list price with no discount for cached tokens, as the lines under `trial-gemini-cli-`
in [`evals/agent/spend.jsonl`](../../evals/agent/spend.jsonl) record.
