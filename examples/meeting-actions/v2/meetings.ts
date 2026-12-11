import { readFileSync } from "node:fs";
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

const meetingSchema = z.object({
  meetingId: z.string(),
  transcript: transcriptSchema,
  attendees: attendeesSchema,
});
type Meeting = z.output<typeof meetingSchema>;

// The data lives in JSON beside this module, read when it loads rather than imported, so it
// isn't part of the code the contract's fingerprint covers: editing data needs no version bump.
function readData<T>(file: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(readFileSync(new URL(`./data/${file}`, import.meta.url), "utf8")));
}

export const MEETINGS: ReadonlyMap<string, Meeting> = new Map(
  readData("meetings.json", z.array(meetingSchema)).map((meeting) => [meeting.meetingId, meeting]),
);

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
