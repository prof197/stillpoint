# Payment requests

A contract that turns a settled netting into payment requests: given the transfers of a
[`settle_up`](../settle-up/README.md) run, the agent writes one request per transfer, copying
its payer, payee and amount and adding a short note to the payer. Sending them is an
irreversible act, declared beside the contract.

The example illustrates the library. It implements the rules below and nothing more: it doesn't
handle currencies, reminders, payment methods or any other part of real payment requests.

## Dependency

| Input key    | Upstream contract | Fields read | Many | Waits for settlement |
| ------------ | ----------------- | ----------- | ---- | -------------------- |
| `settlement` | `settle_up`       | `transfers` | no   | yes                  |

A run names one `settle_up` run when it starts; stillpoint fills `settlement` with its
transfers and records the run as the source `upstream-settlement-1`. It waits for that run to
settle: starting it earlier is refused with `upstream_waiting`. A clean `settle_up` run at auto
settles at once, so it waits for nothing then.

Why wait: the notes are written by a model in practice, so drafting them from a netting that a
review may still correct would pay for notes that get thrown away. This contract waits for the
final netting instead of joining its chain.

## Fields

| Field      | Kind | Parts                                                                                                                        |
| ---------- | ---- | ---------------------------------------------------------------------------------------------------------------------------- |
| `requests` | list | `payer`, `payee`, `cents` (extracted from a transfer: its `from`, `to` and `cents`) and `note` (derived text for the payer). |

Each extracted part cites the transfer it was copied from, such as
`{ source: "upstream-settlement-1", at: "transfers.0.from" }`, and must equal the value there.

## Checks

| Check                         | Severity | Covers     | Rule                                                                                                                                            |
| ----------------------------- | -------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `one_request_per_transfer`    | blocker  | `requests` | Requests and transfers match one to one by payer, payee and amount, in any order: no transfer without a request, no request without a transfer. |
| `note_names_payee_and_amount` | blocker  | `requests` | Each note contains its request's payee and its amount in dollars with two decimals and no separators, such as `$225.91` for 22591 cents.        |

The built-in checks also apply: every extracted part must match the source it cites, and each
note, being derived, needs a citation or it raises a flag.

## The act

[`act.ts`](act.ts) declares `send_payment_requests`, whose payload is a settled run's
`requests`. It runs only under a person's approval bound to a hash of that exact payload, and
only once the run has settled. Here it writes to an in-memory outbox with synthetic ids
(`request-001`); nothing leaves the process.
