# Invoice from a purchase order

The `invoice_from_po` contract asks for one invoice on one job: the estimate lines that are
delivered and not yet billed, the freight, the subtotal and the total, billed against the job's
purchase order (PO). This is version 2; version 1, which didn't know which lines were delivered,
is kept frozen in `v1/` for the runs it judged.
It illustrates the library: a list field whose parts are extracted, citations into a lookup
result, and checks that read recorded lookups. It doesn't cover invoicing. Its rules are the
ones listed below and no others, and the jobs, parties and amounts are synthetic.

## Input

| Key         | Meaning                                                                           |
| ----------- | --------------------------------------------------------------------------------- |
| `jobId`     | The job to invoice, such as `job-001`.                                            |
| `closesJob` | Whether this is the job's last invoice, so nothing more will be billed on its PO. |

## Lookups

Each takes `{ jobId }` and serves the synthetic jobs in `data/jobs.json`; amounts are whole cents.

| Lookup           | Returns                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_po`         | The PO: its id, the customer, `amountCents` before tax and freight, and `includesFreight`.                                                                    |
| `get_estimate`   | The estimate: `lines` (each `description`, `quantity`, `unitCents`) and the quoted `freightCents`.                                                            |
| `get_deliveries` | One entry per estimate line, in the estimate's order: its `description` and whether it's `delivered` in full.                                                 |
| `get_billed`     | The invoices already sent on the job, each with the estimate `lines` it billed, its `subtotalCents` before tax and freight, and the `freightCents` it billed. |

## Fields

| Field                 | Kind      | Meaning                                                                                                          |
| --------------------- | --------- | ---------------------------------------------------------------------------------------------------------------- |
| `lines`               | list      | The lines this invoice bills: every estimate line that's delivered and on no earlier invoice.                    |
| `lines.i.description` | extracted | The estimate line's description.                                                                                 |
| `lines.i.quantity`    | extracted | The estimate line's quantity, a positive whole number.                                                           |
| `lines.i.unitCents`   | extracted | The estimate line's unit price, in cents.                                                                        |
| `freightCents`        | derived   | The estimate's quoted freight, unless the PO includes freight or an earlier invoice billed freight; otherwise 0. |
| `subtotalCents`       | derived   | The sum of quantity times unit price over the lines.                                                             |
| `totalCents`          | derived   | What the invoice asks for: the subtotal plus freight.                                                            |

Each line part is cited at its own path, into the estimate at the matching place:
`lines.0.quantity` cites `{ "source": "estimate", "at": "lines.2.quantity" }` when the invoice's
first line is the estimate's third.

## Rules

Checks read the newest recorded call to each lookup for the run's `jobId`; calls for other jobs
are ignored.

| Check                            | Severity | Covers                                        | Fires when                                                                                                                                                          |
| -------------------------------- | -------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subtotal_is_sum_of_lines`       | blocker  | `lines`, `subtotalCents`                      | The subtotal isn't the sum of quantity times unit price over the lines.                                                                                             |
| `total_is_subtotal_plus_freight` | blocker  | `totalCents`, `subtotalCents`, `freightCents` | The total isn't the subtotal plus freight.                                                                                                                          |
| `billed_within_po`               | blocker  | `lines`                                       | What the job has billed so far plus this invoice's lines comes to more than the PO's amount, all before tax and freight; or the PO or the billing wasn't looked up. |
| `bills_only_delivered_lines`     | blocker  | `lines`                                       | A line's description isn't, exactly, that of a delivered line; or the deliveries weren't looked up.                                                                 |
| `delivered_line_unbilled`        | flag     | `lines`                                       | A delivered line is on neither this invoice nor an earlier one.                                                                                                     |
| `freight_already_in_po`          | flag     | `freightCents`                                | The PO already includes freight and this invoice bills some.                                                                                                        |
| `closing_leaves_po_unbilled`     | flag     | `lines`                                       | `closesJob` is true and billed so far plus this invoice's lines comes to less than the PO's amount.                                                                 |

No check gates. `billed_within_po` and `closing_leaves_po_unbilled` read the lines rather than
the subtotal, so they hold when the subtotal is wrong, which `subtotal_is_sum_of_lines` reports
on its own. A gate on the subtotal check would stop them on nearly any change to the lines.

Two rules come from the built-in checks rather than this contract:

- `extracted_matches_source` (blocker): each line's description, quantity and unit price cites a
  field of a recorded lookup with `at`. The quantity and unit price must equal the numbers they
  cite; the description must appear in the text it cites as whole words. A price cited to text
  the agent supplied doesn't count.
- `derived_has_citation` (flag): freight, the subtotal and the total each cite a source.

## What no check sees

- **A line billed twice.** A delivered line passes even if an earlier invoice already billed
  it, as long as the PO isn't exceeded.
- **The freight rule** when the PO doesn't include freight: any amount passes, the quote billed
  a second time included.
- **Whether `closesJob` is true.** The flag trusts the input.
- **Tax**, which this example leaves out.

## Files

- `contract.ts`: the contract and the helpers its checks use.
- `jobs.ts`: the jobs' schemas and the four lookups.
- `right.ts`: the right invoice for each agent-eval input, computed from `data/jobs.json` by the
  rules above, apart from the checks; the files in `inputs/` hold what it returns.
- `v1/`: version 1, frozen with the data it ran on, so its runs are judged again by its own code.
- `data/jobs.json`: the synthetic jobs, read at run time, so editing them needs no version bump.
- `fixtures/`: runs, each an input and the lookup calls it made; results come from `data/jobs.json`.
- `golden/`: offers with the findings, outcome and route each must get.
