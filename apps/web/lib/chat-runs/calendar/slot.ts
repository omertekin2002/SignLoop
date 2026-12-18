// The calendar slot and guests an owner chooses in the composer's own fields.
// Browser-safe: no Node, zod or server imports. The composer validates with this
// while the owner types, and the server binds the same result when it accepts
// the task, so a time, zone or guest is never read out of free text.
import type { CalendarMode, CalendarWindow } from "./types";

/** Local wall-clock fields: "YYYY-MM-DD", 24-hour "HH:MM", an IANA zone or UTC. */
export type CalendarSlot = {
  date: string;
  start: string;
  end: string;
  timeZone: string;
};

export const MAX_CALENDAR_GUESTS = 5;
export const MIN_SLOT_MINUTES = 5;
export const MAX_SLOT_MINUTES = 480;
const MAX_DAYS_AHEAD = 366;
const DAY_MS = 86_400_000;

export type CalendarField = "date" | "start" | "end" | "timeZone" | "guests";
export type ResolvedCalendar =
  | { ok: true; window: CalendarWindow; guests: string[] }
  | { ok: false; field: CalendarField; problem: string };

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
// The Google adapter's own rule (google.ts), applied to a lowercase address.
const EMAIL = /^[^\s@<>()[\]",;:\\\x60]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** Splits a guest field on commas, semicolons and whitespace, lowercases each
 * address and drops repeats, keeping the owner's order. Nothing is validated. */
export function parseGuests(text: string): string[] {
  const seen = new Set<string>();
  for (const word of text.split(/[\s,;]+/u)) {
    const address = word.trim().toLowerCase();
    if (address) seen.add(address);
  }
  return [...seen];
}

function zoneFormatter(timeZone: string) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
}

/** The zone's canonical name, or null when the runtime doesn't know it. */
export function canonicalTimeZone(timeZone: string): string | null {
  if (!timeZone || timeZone.length > 64 || !/^[A-Za-z0-9_+\-/]+$/u.test(timeZone))
    return null;
  try {
    return zoneFormatter(timeZone).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

function wallClock(ms: number, formatter: Intl.DateTimeFormat) {
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(ms)).map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

const offsetText = (minutes: number) => {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return (
    sign +
    String(Math.floor(abs / 60)).padStart(2, "0") +
    ":" +
    String(abs % 60).padStart(2, "0")
  );
};

/** Every instant at which the zone's clocks read `local` ("YYYY-MM-DDTHH:MM:00"):
 * one normally, none in a spring-forward gap, two in a fall-back overlap. */
function instantsAt(local: string, formatter: Intl.DateTimeFormat): number[] {
  const wall = Date.parse(local + "Z");
  const offsets = new Set<number>();
  for (const probe of [wall - DAY_MS, wall - DAY_MS / 2, wall, wall + DAY_MS / 2, wall + DAY_MS])
    offsets.add(Date.parse(wallClock(probe, formatter) + "Z") - probe);
  return [...new Set([...offsets].map((offset) => wall - offset))]
    .filter((ms) => wallClock(ms, formatter) === local)
    .sort((a, b) => a - b);
}

function realDate(date: string) {
  const match = DATE.exec(date);
  if (!match) return false;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(ms).toISOString().slice(0, 10) === date;
}

const minutesOf = (time: string) => {
  const match = TIME.exec(time)!;
  return Number(match[1]) * 60 + Number(match[2]);
};

/**
 * The exact window and guest list for a calendar task, or the first problem with
 * the field it belongs to. The slot is one same-day interval of 5 minutes to 8
 * hours that starts in the future and within a year. A local time the clocks skip
 * or repeat is refused rather than guessed. Availability takes no guests; a draft
 * or invitation takes 1 to 5 valid addresses, never the organizer's own.
 */
export function resolveCalendar(
  mode: CalendarMode,
  slot: CalendarSlot,
  guestList: readonly string[],
  context: { now: Date; ownEmail?: string },
): ResolvedCalendar {
  const fail = (field: CalendarField, problem: string): ResolvedCalendar => ({
    ok: false,
    field,
    problem,
  });
  if (!slot.date) return fail("date", "Choose the meeting date.");
  if (!realDate(slot.date)) return fail("date", "Choose a real date, written YYYY-MM-DD.");
  if (!slot.start) return fail("start", "Choose a start time.");
  if (!TIME.test(slot.start)) return fail("start", "Write the start time as 24-hour HH:MM.");
  if (!slot.end) return fail("end", "Choose an end time.");
  if (!TIME.test(slot.end)) return fail("end", "Write the end time as 24-hour HH:MM.");
  if (minutesOf(slot.end) <= minutesOf(slot.start))
    return fail("end", "The end time must be after the start time, on the same day.");
  // A year typed digit by digit ("0202") must not reach the zone arithmetic, which
  // needs four-digit years: refuse dates far outside the bookable range first.
  const day = Date.parse(slot.date + "T00:00:00Z");
  if (day < context.now.getTime() - 2 * DAY_MS) return fail("start", "Choose a start time in the future.");
  if (day > context.now.getTime() + (MAX_DAYS_AHEAD + 2) * DAY_MS)
    return fail("date", "Choose a date within the next year.");
  if (!slot.timeZone) return fail("timeZone", "Choose a time zone.");
  const timeZone = canonicalTimeZone(slot.timeZone);
  if (!timeZone) return fail("timeZone", "Choose a time zone from the list.");

  let start: string;
  let end: string;
  try {
    const formatter = zoneFormatter(timeZone);
    const instant = (time: string, field: CalendarField): string | ResolvedCalendar => {
      const local = `${slot.date}T${time}:00`;
      const found = instantsAt(local, formatter);
      if (found.length !== 1)
        return fail(
          field,
          `${slot.date} ${time} ${found.length > 1 ? "happens twice" : "doesn't exist"} in ${timeZone} because the clocks change. Choose another time.`,
        );
      return local + offsetText(Math.round((Date.parse(local + "Z") - found[0]!) / 60_000));
    };
    const first = instant(slot.start, "start");
    if (typeof first !== "string") return first;
    const last = instant(slot.end, "end");
    if (typeof last !== "string") return last;
    start = first;
    end = last;
  } catch {
    return fail("date", "Choose a real date, written YYYY-MM-DD.");
  }
  // The length that counts is the real one, so a clock change can make a slot fit.
  const span = (Date.parse(end) - Date.parse(start)) / 60_000;
  if (span < MIN_SLOT_MINUTES) return fail("end", "The meeting must last at least 5 minutes.");
  if (span > MAX_SLOT_MINUTES) return fail("end", "The meeting can last at most 8 hours.");
  const ahead = Date.parse(start) - context.now.getTime();
  if (ahead <= 0) return fail("start", "Choose a start time in the future.");
  if (ahead >= MAX_DAYS_AHEAD * DAY_MS) return fail("date", "Choose a date within the next year.");

  const guests = guestList.map((address) => address.trim().toLowerCase()).filter(Boolean);
  if (mode === "availability") {
    if (guests.length) return fail("guests", "Checking availability takes no guests.");
    return { ok: true, window: { start, end, timeZone }, guests: [] };
  }
  if (!guests.length) return fail("guests", "Add at least one guest's email address.");
  const unique = [...new Set(guests)];
  if (unique.length > MAX_CALENDAR_GUESTS)
    return fail("guests", `An invitation can have at most ${MAX_CALENDAR_GUESTS} guests.`);
  const invalid = unique.find((address) => address.length > 254 || !EMAIL.test(address));
  if (invalid) return fail("guests", `${invalid} isn't a valid email address.`);
  const own = context.ownEmail?.trim().toLowerCase();
  if (own && unique.includes(own))
    return fail("guests", `${own} is your connected account, the organizer. List only the guests.`);
  return { ok: true, window: { start, end, timeZone }, guests: unique.sort() };
}
