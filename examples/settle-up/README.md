# Settle up across trips

A contract that builds on another's work: given the balances of several group trips, each
worked out by an [`expense_split`](../expense-split/README.md) run, the agent nets them into one
balance per person and finds the transfers that settle everyone at once. Every value follows
from the trips' balances, so code can check all of it.

The example illustrates the library. It implements the rules below and nothing more: it doesn't
handle currencies, partial payments or any other part of real expense sharing.

## Dependency

| Input key | Upstream contract | Fields read | Many | Waits for settlement |
| --------- | ----------------- | ----------- | ---- | -------------------- |
| `trips`   | `expense_split`   | `balances`  | yes  | no                   |

A run names its trips' `expense_split` runs when it starts (fan-in: one or more, in the order
the list should hold them). stillpoint fills `trips` with each run's balances and records each
run as a source, `upstream-trips-1`, `upstream-trips-2` and so on, which the offer cites. The
caller's input leaves `trips` out.

It doesn't wait for the trips to settle: a run starts from a trip's submitted offer once that
offer has no blockers, and the trips and the netting form one chain. When any of them needs a
person, the chain gets one review and settles together; a clean chain at auto settles unread. A
correction to a trip's balances fills this run's input again and sends it back to its agent for
a new offer. A correction to a trip's transfers changes nothing here, since only the balances
are read.

## Fields

| Field       | Kind    | Meaning                                                                                                                |
| ----------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| `balances`  | derived | Each person on any of the trips, by id, with the sum of their balances on the trips, in whole cents. Positive if owed. |
| `transfers` | derived | Payments `{ from, to, cents }`, each a positive whole number of cents, that bring every net balance to zero.           |

## Checks

In the order they run:

| Check                       | Severity      | Covers      | Rule                                                                                                                        |
| --------------------------- | ------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| `balance_is_sum_of_trips`   | blocker, gate | `balances`  | Each person on any trip has a balance equal to the sum of their balances on the trips, and no one else has a balance.       |
| `transfers_settle_everyone` | blocker       | `transfers` | Paying every transfer brings every net balance to zero, counting anyone who appears only in a transfer as starting at zero. |
| `minimal_transfers`         | flag          | `transfers` | No more transfers than people minus one.                                                                                    |

Someone whose balances cancel out across the trips nets to zero and still needs a balance of
0. The transfer checks run only after the gate passes, so the balances they read are already
known to be right; that is why they cover `transfers` alone.

The built-in checks also apply: both fields are derived, so each needs a citation to a source
recorded in the run, here the upstream trips, or it raises a flag.
