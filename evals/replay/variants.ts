import { defineContract, derived } from "stillpoint";
import { z } from "zod";
import { contract } from "../../examples/expense-split/contract.ts";

/**
 * Example contracts as a change would leave them, for replay's tests: the same contract with one
 * check removed or added, or a field added. Each keeps the name and version, as an unreleased
 * edit would.
 */

/** Without the flag on more transfers than people minus one. */
export const withoutMinimalTransfers = defineContract({
  ...contract,
  checks: contract.checks.filter((check) => check.id !== "minimal_transfers"),
});

/** With a stricter flag: at most two transfers, which trip-002's three-way split can't meet. */
export const withAtMostTwoTransfers = defineContract({
  ...contract,
  checks: [
    ...contract.checks,
    {
      id: "at_most_two_transfers",
      description: "No more than two transfers.",
      severity: "flag",
      covers: ["transfers"],
      run: (v) =>
        v.transfers.length <= 2
          ? []
          : [{ path: "transfers", message: `${v.transfers.length} transfers, more than two.` }],
    },
  ],
});

/** With an info check on the same condition: recorded, never objecting, so no case moves. */
export const withTransferCountNote = defineContract({
  ...contract,
  checks: [
    ...contract.checks,
    {
      id: "transfer_count_note",
      description: "Notes a split that takes more than two transfers.",
      severity: "info",
      covers: ["transfers"],
      run: (v) =>
        v.transfers.length <= 2
          ? []
          : [{ path: "transfers", message: `${v.transfers.length} transfers.` }],
    },
  ],
});

/** With a new free-text field no agent offered and no known value covers. */
export const withMemo = defineContract({
  ...contract,
  fields: { ...contract.fields, memo: derived(z.string().describe("A note for the group.")) },
});
