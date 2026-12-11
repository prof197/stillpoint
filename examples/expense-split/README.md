# Group expense split

A contract for settling a group trip: given a trip id, the agent works out each person's balance
from the trip's receipts and the transfers that bring everyone to zero. Every value follows from
the receipts, so code can check all of it.

The example illustrates the library. It implements the rules below and nothing more: it doesn't
handle currencies, tips, tax, partial payments or any other part of real expense sharing.

This is version 2, which declares `transfers` free: many sets of transfers settle the same
balances, so replay and qualification hold them to the checks, not to the accepted set. Version 1,
frozen in [`v1/`](v1/README.md), is the same contract without it.

## Input

| Field    | Meaning                         |
| -------- | ------------------------------- |
| `tripId` | The trip to settle: `trip-001`. |

## Fields

| Field       | Kind    | Meaning                                                                                                                     |
| ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------- |
| `balances`  | derived | Each person on the trip, by id, with what they paid minus their share, in whole cents. Positive if owed, negative if owing. |
| `transfers` | derived | Payments `{ from, to, cents }`, each a positive whole number of cents, that bring every balance to zero.                    |

Both schemas take integers only, so a fraction of a cent fails at parsing and needs no check.

## Lookups

`get_expenses({ tripId })` returns the trip's people and its receipts: for each, who paid, how
many cents, and who shares it. The trips in `data/trips.json` are synthetic; an unknown trip id is an
error.

## Splitting a receipt

A receipt's shares are whole cents. Each sharer gets the receipt's amount divided by the number
of sharers, rounded down; the cents left over go one each to the first sharers in id order
(compared character by character, so `alpha` before `bravo`). So the 10000-cent dinner on
`trip-002`, shared by `alpha`, `bravo` and `charlie`, splits into 3334, 3333 and 3333. The
shares always add up to the receipt, so the expected balances are exact and sum to zero.

## Checks

In the order they run:

| Check                         | Severity      | Covers      | Rule                                                                                                                                                                                                               |
| ----------------------------- | ------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `balances_sum_to_zero`        | blocker       | `balances`  | The balances add up to zero.                                                                                                                                                                                       |
| `balance_is_paid_minus_share` | blocker, gate | `balances`  | Each person on the trip has a balance equal to what they paid minus their share, and no one else has a balance. It reads the receipts recorded for the run's own trip; with none recorded, nothing can be checked. |
| `transfers_settle_everyone`   | blocker       | `transfers` | Paying every transfer brings every balance to zero, counting anyone who appears only in a transfer as starting from zero.                                                                                          |
| `minimal_transfers`           | flag          | `transfers` | No more transfers than people minus one.                                                                                                                                                                           |

The sum check runs before the gate because, once every balance matches the receipts, the sum is
zero by construction and the check could never fire. The two transfer checks run only after the
gate passes, so the balances they read are already known to be right; that is why they cover
`transfers` alone.

The built-in checks also apply: both fields are derived, so each needs a citation to a source
recorded in the run, or it raises a flag.

## Filling it with plain code

Every value follows from the receipts, so no model is needed. [`fulfiller.ts`](fulfiller.ts) is a
fulfiller that looks up the trip, computes the balances with the same helpers the checks use,
and settles up with the largest debtor paying the largest creditor, which never takes more
transfers than people minus one. Its test fills two trips through the run wrapper: each offer
has no findings, waits for a person because every population starts at assist, and settles on
approval.

## Taking over from the agent

Started as a swap (`run(contract, input, splitter, { api, swap: true })`), the plain splitter
fills the contract in an agent's place only once `qualify` has replayed the labeled cases
offline through it, each lookup serving the result the case recorded, and it reproduced the
accepted values of every one. The balances must match exactly. The transfers have many right
answers, so they count when the checks raise nothing at them: the plain splitter lists the
same payments as an agent might, in another order. [`swap.test.ts`](swap.test.ts) shows the
swap refused before a replay and after one that misses a case a person settled against the
receipts, then starting at assist once a replay reproduces every case, with that replay in its
promotion case. The qualification eval replays every generated eval of this contract, and its
result is in [`evals/qualify/report.md`](../../evals/qualify/report.md).
