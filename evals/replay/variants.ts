import { defineContract, derived } from "stillpoint";
import { z } from "zod";
import { contract } from "../../examples/expense-split/contract.ts";
import { contract as meetingActions } from "../../examples/meeting-actions/contract.ts";

/**
 * Example contracts as a change would leave them, for replay's tests: the same contract with one
 * check removed or added, or a field added. Each keeps the name and version, as an unreleased
 * edit would.
 */

/** Meeting actions with a flag on long tasks: a part a run may leave unscored. */
export const withShortTasks = defineContract({
  ...meetingActions,
  checks: [
    ...meetingActions.checks,
    {
      id: "task_is_short",
      description: "Each task fits in forty characters.",
      severity: "flag",
      covers: ["items"],
      run: (v) =>
        v.items.flatMap((item, i) =>
          item.task.length <= 40
            ? []
            : [{ path: `items.${i}.task`, message: "Longer than forty characters." }],
        ),
    },
  ],
});

/** Meeting actions with a flag on short owner names: a part a run is always scored on. */
export const withFullOwnerNames = defineContract({
  ...meetingActions,
  checks: [
    ...meetingActions.checks,
    {
      id: "owner_named_in_full",
      description: "Each owner's name has at least six letters.",
      severity: "flag",
      covers: ["items"],
      run: (v) =>
        v.items.flatMap((item, i) =>
          item.owner.length >= 6
            ? []
            : [{ path: `items.${i}.owner`, message: "Shorter than six letters." }],
        ),
    },
  ],
});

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
