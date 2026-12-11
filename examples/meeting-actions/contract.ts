import { defineContract, derived, extracted, list } from "stillpoint";
import { z } from "zod";
import { getAttendees, getTranscript } from "./meetings.ts";

/** More items than this sends the list to a person. */
export const MAX_ITEMS = 10;

/** Whether one ISO date falls on an earlier day than another; ISO dates sort as strings. */
export function isBefore(date: string, than: string): boolean {
  return date < than;
}

/**
 * The newest recorded call for this run's meeting. Calls for other meetings are ignored, so an
 * agent that looked up the wrong meeting is judged as if it hadn't looked at all.
 */
export function latestFor<T extends { readonly args: { readonly meetingId: string } }>(
  calls: readonly T[],
  meetingId: string,
): T | undefined {
  return calls.findLast((call) => call.args.meetingId === meetingId);
}

export const contract = defineContract({
  name: "meeting_action_items",
  version: 3,
  source: import.meta.url,
  description: "The action items from one meeting, each with an owner, a task and its source.",
  input: z.object({
    meetingId: z.string().min(1).describe("The meeting, such as mtg-001."),
  }),
  lookups: [getTranscript, getAttendees],
  fields: {
    items: list(
      {
        owner: extracted(
          z.string().min(1).describe("Who owns the item, as the sources name them."),
        ),
        task: derived(z.string().min(1).describe("What the owner will do, in a short sentence.")),
        due: derived(
          z.iso.date().optional().describe("When it's due, if the meeting set a day; ISO date."),
        ),
        quote: extracted(
          z.string().min(1).describe("The words in the transcript the item comes from, verbatim."),
        ),
      },
      { description: "Every action item the meeting agreed." },
    ),
  },
  // An item's task can be worded many right ways, so replay holds it to the checks, not to the
  // accepted words. Its quote is copied from the transcript, so it stays exact, as do its owner
  // and due date.
  free: ["items.task"],
  checks: [
    {
      id: "owner_attended",
      severity: "blocker",
      covers: ["items"],
      run: (v, context) => {
        const call = latestFor(context.recorded("get_attendees"), context.input.meetingId);
        if (call === undefined) {
          return v.items.length === 0
            ? []
            : [{ path: "items", message: "Look up who attended before naming owners" }];
        }
        const attended = new Set(call.result.attendees);
        return v.items.flatMap((item, i) =>
          attended.has(item.owner)
            ? []
            : [{ path: `items.${i}.owner`, message: `${item.owner} didn't attend the meeting` }],
        );
      },
    },
    {
      // A meeting can agree work due the same day, so only a day before it is refused.
      id: "due_not_before_meeting",
      severity: "blocker",
      covers: ["items"],
      run: (v, context) => {
        const dated = v.items.flatMap((item, i) =>
          item.due === undefined ? [] : [{ i, due: item.due }],
        );
        if (dated.length === 0) return [];
        const call = latestFor(context.recorded("get_transcript"), context.input.meetingId);
        if (call === undefined) {
          return [{ path: "items", message: "Look up the transcript to learn the meeting's date" }];
        }
        const held = call.result.date;
        return dated.flatMap(({ i, due }) =>
          isBefore(due, held)
            ? [{ path: `items.${i}.due`, message: `Due ${due}, before the meeting on ${held}` }]
            : [],
        );
      },
    },
    {
      id: "item_has_due_date",
      severity: "flag",
      covers: ["items"],
      run: (v) =>
        v.items.flatMap((item, i) =>
          item.due === undefined ? [{ path: `items.${i}.due`, message: "No due date" }] : [],
        ),
    },
    {
      id: "at_most_ten_items",
      severity: "flag",
      covers: ["items"],
      run: (v) =>
        v.items.length > MAX_ITEMS
          ? [{ path: "items", message: `${v.items.length} items, more than ${MAX_ITEMS}` }]
          : [],
    },
  ],
});
