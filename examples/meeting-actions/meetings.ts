import { lookup } from "stillpoint";
import { z } from "zod";

// Synthetic meetings between invented people.

export const transcriptSchema = z.object({
  meetingId: z.string(),
  title: z.string(),
  date: z.iso.date().describe("The day the meeting took place."),
  lines: z.array(z.object({ speaker: z.string(), text: z.string() })),
});

export const attendeesSchema = z.object({
  attendees: z.array(z.string()).describe("Everyone who attended, by name."),
});

interface Meeting {
  readonly transcript: z.input<typeof transcriptSchema>;
  readonly attendees: z.input<typeof attendeesSchema>;
}

const said = (speaker: string, text: string) => ({ speaker, text });

export const MEETINGS: ReadonlyMap<string, Meeting> = new Map<string, Meeting>([
  [
    "mtg-001",
    {
      transcript: {
        meetingId: "mtg-001",
        title: "Site planning",
        date: "2026-03-02",
        lines: [
          said(
            "Alpha",
            "Thanks, everyone. Three things today: the floor plan, the permit and the supplier quotes.",
          ),
          said("Bravo", "I'll send the revised floor plan to everyone by Friday."),
          said("Charlie", "The permit application is still waiting on the site survey."),
          said(
            "Alpha",
            "Charlie, can you chase the surveyor and file the permit by the twentieth?",
          ),
          said("Charlie", "Yes, I'll file it as soon as the survey is in."),
          said(
            "Bravo",
            "Delta has the updated supplier quotes, so let's ask Delta to send them by Wednesday.",
          ),
          said("Alpha", "I'll compare the supplier quotes and circulate a summary by tomorrow."),
          said("Alpha", "That's everything. Thanks, all."),
        ],
      },
      attendees: { attendees: ["Alpha", "Bravo", "Charlie"] },
    },
  ],
  [
    "mtg-002",
    {
      transcript: {
        meetingId: "mtg-002",
        title: "Launch checklist",
        date: "2026-04-06",
        lines: [
          said("Alpha", "Let's go through the launch checklist and give every item an owner."),
          said("Bravo", "I'll update the pricing page by April 8."),
          said("Charlie", "I'll write the release notes by April 9."),
          said("Delta", "I'll run the final load test by April 10."),
          said("Echo", "I'll brief the support team by April 13."),
          said("Foxtrot", "I'll prepare the launch email by April 14."),
          said("Alpha", "I'll confirm the launch date with legal by April 7."),
          said("Bravo", "I'll record the demo video by April 15."),
          said("Charlie", "I'll update the help center articles by April 16."),
          said("Delta", "I'll set up the status page alerts by April 17."),
          said("Echo", "I'll schedule the social posts by April 20."),
          said("Foxtrot", "I'll collect the beta feedback into one document by April 21."),
          said("Alpha", "That covers the checklist. Thanks, everyone."),
        ],
      },
      attendees: { attendees: ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"] },
    },
  ],
]);

function meetingFor(meetingId: string): Meeting {
  const meeting = MEETINGS.get(meetingId);
  if (meeting === undefined) throw new Error(`No meeting "${meetingId}".`);
  return meeting;
}

const meetingArgs = z.object({
  meetingId: z.string().describe("The meeting's id, such as mtg-001."),
});

export const getTranscript = lookup({
  name: "get_transcript",
  description: "The meeting's transcript: its date and its lines, each with a speaker and text.",
  input: meetingArgs,
  output: transcriptSchema,
  run: ({ meetingId }) => meetingFor(meetingId).transcript,
});

export const getAttendees = lookup({
  name: "get_attendees",
  description: "Everyone who attended the meeting, by name.",
  input: meetingArgs,
  output: attendeesSchema,
  run: ({ meetingId }) => meetingFor(meetingId).attendees,
});
