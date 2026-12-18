import { z } from "zod";
import { resolveCalendar, type ResolvedCalendar } from "./slot";
import type { CalendarInvitation, CalendarSelection, CalendarWindow } from "./types";
import type { RunRow } from "../types";
import { storableText } from "../text";

// Calendar calls accept exactly one bounded interval. Google receives no
// arbitrary URLs, location, conference details, attachments or reminders.
const instant = z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:00(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/);
const zone = /^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){1,2})$/;
export const windowSchema = z.strictObject({
  start: instant,
  end: instant,
  timeZone: z.string().max(64).regex(zone),
});
const email = z.email().max(254);
// A scheme counts only where a link can start, and "//" only before a host, so
// "Data: Q1 review", "Big data: roadmap" and "A//B testing" stay plain text.
const link = /(?<![\p{L}\p{N}])(?:https?|data|javascript|vbscript|file|mailto):(?=\S)|www\.|\/\/(?=[\p{L}\p{N}-]+\.)/iu;
const plain = (max: number) => z.string().max(max).refine((s) =>
  s === s.trim() && storableText(s) && !link.test(s) &&
  !/[<>\x60@\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s) &&
  !/\p{Cc}/u.test(s.replaceAll("\n", "")),
);
export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 600;
export const invitationSchema = windowSchema.extend({
  title: plain(TITLE_MAX).refine((s) => !!s && !s.includes("\n")),
  description: plain(DESCRIPTION_MAX),
  attendees: z.array(email).min(1).max(5),
});
/** All the model writes for a draft: the title and description. SignLoop adds
 * the task's window and guests, and invitationSchema then checks the text. */
export const draftSchema = z.strictObject({
  title: z.string().max(TITLE_MAX),
  description: z.string().max(DESCRIPTION_MAX),
});

type Scope = Pick<RunRow, "input" | "work" | "asOf">;
type Bound = Pick<RunRow, "input">;
const DAY_MS = 86_400_000;

export const slotOf = ({ start, end, timeZone }: CalendarWindow) => ({ start, end, timeZone });

/**
 * The window and guests the composer's fields bind for this organizer at `now`,
 * or the first problem and the field it belongs to. These are the composer's
 * own rules (slot.ts) plus the schemas every later calendar call checks, so a
 * bound task is never refused later for its zone or a guest's address.
 */
export function bindSelection(
  { mode, slot, guests }: Pick<CalendarSelection, "mode" | "slot" | "guests">,
  context: { now: Date; ownEmail?: string },
): ResolvedCalendar {
  const resolved = resolveCalendar(mode, slot, guests, context);
  if (!resolved.ok) return resolved;
  if (!windowSchema.safeParse(resolved.window).success)
    return { ok: false, field: "timeZone", problem: "Choose a time zone from the list." };
  const invalid = resolved.guests.find((address) => !email.safeParse(address).success);
  if (invalid) return { ok: false, field: "guests", problem: `${invalid} isn't a valid email address.` };
  return resolved;
}

/** The window and guests the fields bind while their slot is still ahead, or
 * null when they bind none, whatever the time now. Acceptance alone checks the
 * clock and the organizer (bindSelection); this lets the same fields be
 * compared with a stored task at any later time. */
export function selectionWindow(selection: Pick<CalendarSelection, "mode" | "slot" | "guests">) {
  // Two days before the slot's own date, any slot on that date is ahead and within a year.
  const bound = bindSelection(selection, { now: new Date(Date.parse(selection.slot.date) - 2 * DAY_MS) });
  return bound.ok ? { window: bound.window, guests: bound.guests } : null;
}

/** The exact window the owner chose in the composer, bound when the task was
 * accepted. No request text, amendment or tool input changes it. */
export function requestedWindow(run: Bound): CalendarWindow | null {
  const window = run.input.calendar?.window;
  return window ? slotOf(window) : null;
}

/** The sorted, lowercase guests the owner chose in the composer, bound with the
 * window. Availability has none. */
export function requestedGuests(run: Bound): string[] | null {
  const guests = run.input.calendar?.guests;
  return guests ? [...guests] : null;
}

/** Only the task's own window, character for character, and with checkFuture,
 * one that starts after the run's clock and less than 366 days ahead. */
export function validWindow(run: Pick<RunRow, "input" | "asOf">, input: unknown, checkFuture = true): input is CalendarWindow {
  const parsed = windowSchema.safeParse(input);
  const bound = run.input.calendar?.window;
  if (!parsed.success || !bound) return false;
  const { start, end, timeZone } = parsed.data;
  if (start !== bound.start || end !== bound.end || timeZone !== bound.timeZone) return false;
  if (!checkFuture) return true;
  const until = Date.parse(start) - new Date(run.asOf).getTime();
  return until > 0 && until < 366 * DAY_MS;
}

/** The invitation a draft describes: the task's window and guests with the
 * title and description the model wrote, or null unless the input is exactly
 * those two strings. */
export function composeInvitation(run: Bound, input: unknown): CalendarInvitation | null {
  const scope = run.input.calendar;
  const parsed = draftSchema.safeParse(input);
  if (!scope || !parsed.success) return null;
  return { ...slotOf(scope.window), title: parsed.data.title, description: parsed.data.description, attendees: [...scope.guests] };
}

/** A plain-text invitation for exactly the task's window and guests. */
export function validInvitation(run: Pick<RunRow, "input" | "asOf">, input: unknown, checkFuture = true): input is CalendarInvitation {
  const parsed = invitationSchema.safeParse(input);
  if (!parsed.success || !validWindow(run, slotOf(parsed.data), checkFuture)) return false;
  const expected = [...(run.input.calendar?.guests ?? [])].sort();
  const attendees = [...parsed.data.attendees].sort();
  return attendees.length === expected.length && attendees.every((address, i) => address === expected[i]);
}

// Sending is chosen in the composer, and every send needs the owner's approval
// of the exact draft on its card, so the owner's text can only veto a send. The
// message mostly names the meeting ("Review the draft agreement", "Contract
// approval call"), so a word that can name the subject never vetoes alone. An
// explicit draft-only wish, a hold, or a negated, deferred or conditional send
// does, with no exemptions: a false veto only keeps a private draft, and a new
// task can send.

/** The instruction as the owner sees it: without soft hyphens, zero-width
 * spaces and other invisible formatting characters, and with a Turkish
 * keyboard's dotted capital İ and dotless ı as I and i, which a
 * case-insensitive match doesn't fold. */
const asSeen = (text: string) => text.replace(/[\p{Cf}\u034F\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu, "")
  .replaceAll("\u0130", "I").replaceAll("\u0131", "i");

// An apostrophe as any keyboard types it: ' ’ ‘ ʼ ´ ` ＇ or ′.
const AP = String.raw`['’‘ʼ´\x60＇′]`;
const IT = String.raw`(?:it|this|that|them|one)`;
const INVITATION = String.raw`(?:(?:the|an?|this|that|my|our)\s+)?(?:private\s+)?(?:calendar\s+|meeting\s+)?(?:invit\w*|event|meeting\s+request)`;
// A wish for a private draft, or to get the invitation oneself, anywhere.
const DRAFT_ONLY = new RegExp([
  String.raw`\bdrafts?[\s-]+only\b|\b(?:only|just)\s+(?:(?:want|need|create|make|write|prepare|save|keep)\s+)?(?:an?|the|one)\s+draft\b|\bprivate\s+draft\b`,
  String.raw`\b(?:as|in)\s+(?:an?\s+)?(?:private\s+)?draft\b`,
  String.raw`\b(?:keep|leave|save)(?:s|ing)?\s+(?:${IT}|${INVITATION})\s+(?:as\s+)?(?:an?\s+)?(?:draft|private)\b`,
  // "Draft an invitation", "Just draft it", but not "the draft agreement".
  String.raw`\bdraft(?:s|ed|ing)?\s+(?:${IT}|${INVITATION})\b`,
  String.raw`\bsend(?:s|ing)?\s+(?:(?:${IT}|${INVITATION})\s+)?(?:(?:over\s+)?to\s+)?me\b|\bsend(?:s|ing)?\s+(?:(?:${IT}|${INVITATION})\s+)?over\b`,
].join("|"), "iu");
// A send put off to a later day or time: "Send it on Friday", "Invite them in two days".
const DEFERRED_SEND = new RegExp(String.raw`\b(?:(?:re)?send|invit|e-?mail|notif)\w*\s+(?:(?:${IT}|${INVITATION}|everyone|everybody|the\s+(?:team|guests?|email))\s+)?(?:on\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day|in\s+(?:\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|a\s+few|several|a\s+couple\s+of)\s+(?:minutes?|hours?|days?|weeks?))\b`, "iu");
// A hold on its own, with no send form: hold off, on hold, hold the invitation,
// hold on or wait opening a clause, wait or hold until, till or for, and
// postpone, delay, defer or pause applied to the invitation or to sending.
const HOLD_BACK = new RegExp([
  String.raw`\b(?:hold(?:s|ing)?|held)\s+(?:off|back)\b|\bon\s+hold\b`,
  String.raw`\b(?:hold(?:s|ing)?|held)\s+(?:${IT}|${INVITATION})\b`,
  String.raw`\b(?:wait(?:s|ed|ing)?|hold(?:s|ing)?|held)\s+(?:until|till|til|for)\b`,
  String.raw`(?:^|[,;:])\P{L}*(?:(?:please|just|ok(?:ay)?|so|then|and|but|actually)\P{L}+)*(?:wait(?:s|ed|ing)?|hold\s+on)\b`,
  String.raw`\b(?:postpon|delay|defer|paus)\w*\s+(?:${IT}|${INVITATION}|send\w*|invit\w*)\b`,
].join("|"), "imu");
// An approval, sign-off, go-ahead or green light vetoes only beside a condition
// in the same sentence ("Bob must sign off first", "pending legal approval"),
// never as a meeting's subject ("Contract approval call", "Approved, send it").
const APPROVAL = /\b(?:approv\w*|sign(?:s|ed|ing)?[\s-]*off\b|go-ahead\b|green[\s-]*li(?:ght\w*|t\b))/iu;
const CONDITION = /\b(?:must|needs?|needed|has\s+to|have\s+to|had\s+to|should|first|pending|until|till|til|before|after|once|await\w*|wait\w*|requir(?:e|es|ed|ing)|subject\s+to|unless|if|when(?:ever)?|only|depends?|depending)\b/iu;
// A negation, deferral or condition, in any inflection or spelling ("can not",
// "dont", "'til", "til", "held", "waiting"): not, n't, never, no, none, nothing,
// nobody, neither, nor, without, yet, hold, wait, later, after, tomorrow, next
// week (or another next day or time), pending, as soon as, skip, stop,
// withhold, avoid, refrain, postpone, delay, defer, pause, myself, unless,
// until, if, once, when or only.
const CUE = new RegExp([
  String.raw`\b(?:not|never|no|no-?one|none|nothing|nobody|neither|nor|cannot|without|yet|hold(?:s|ing)?|held|wait(?:s|ed|ing)?|later|after(?:wards?)?|tomorrow|pending|skip(?:s|ped|ping)?|stop(?:s|ped|ping)?|withh(?:old(?:s|ing)?|eld)|avoid(?:s|ed|ing)?|refrain(?:s|ed|ing)?|postpon\w*|delay\w*|defer\w*|paus\w*|myself|unless|until|till|til|if|once|when(?:ever)?|only)\b`,
  String.raw`\bnext\s+(?:week(?:end)?|day|month|quarter|year|time|morning|afternoon|evening|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\b`,
  String.raw`\bas\s+soon\s+as\b`,
  String.raw`\b(?:do|does|did|ca|wo|is|are|was|were|has|have|had|should|would|could|must|need|ai|sha)nt\b`,
  String.raw`\p{L}n${AP}t\b`,
].join("|"), "iu");
// Sending in any inflection: send, invite, invitation, email, mail, notify, go
// out, schedule, book or dispatch, or creating, adding, putting, placing or
// posting an event or calendar entry ("don't put it on the calendar yet").
const BOOKABLE = String.raw`(?:${IT}|(?:the|an?|this|that|our|my)\s+(?:meeting|event|call|session|slot|room|invit\w*))`;
const SEND_FORM = new RegExp([
  String.raw`\b(?:(?:re)?send\w*|(?:re)?sent|invit\w*|(?:e-?)?mail(?:s|ed|ing)?|notif\w*|dispatch\w*|(?:go|goes|going|gone|went)\s+out)\b`,
  // "Schedule" and "book" are verbs here, never "the payment schedule" or "the book value".
  String.raw`\b(?:re)?schedul(?:e|es|ed|ing)\s+${BOOKABLE}\b|\bbook(?:s|ed|ing)?\s+${BOOKABLE}\b`,
  String.raw`\b(?:creat|add|put|plac|post|set(?:ting)?\s+up|arrang)\w*[\s\S]{0,40}?\b(?:events?|calendars?|meetings?)\b`,
].join("|"), "iu");
// A full stop may follow these inside a sentence, in any case.
const ABBREVIATIONS = ("mr|mrs|ms|dr|prof|st|jr|sr|inc|ltd|co|corp|dept|no|vs|etc|approx|" +
  "jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun")
  .replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
// A sentence ends at a full stop, ! or ? before the end, or before a space and
// then anything but a lowercase letter or a digit, so "on Jan. 5 only if" and
// "Corp. team" go on. Nor does one end after a single letter or an abbreviation
// ("Plan B. Then", "e.g. Friday", "Fri. Only") or inside an ellipsis. Line
// breaks, semicolons and commas end nothing, so a cue and a send form on
// neighbouring lines still read together. This match is case-sensitive: with
// the i flag, \p{Ll} would match capitals too.
const SENTENCE_END = new RegExp(
  String.raw`(?<!\b(?:\p{L}|${ABBREVIATIONS}))(?:(?<!\.)\.(?!\.)|(?<![!?])[!?]+)(?=\s+[^\p{Ll}\p{N}\s]|\s*$)`, "u");

/** Whether one owner instruction, read as written (quoted and pasted text
 * included), vetoes sending: a draft-only wish anywhere, or a sentence with a
 * hold, an approval beside a condition, or a negation, deferral or condition
 * beside a send form. */
export function vetoesSend(instruction: string) {
  const text = asSeen(instruction);
  return DRAFT_ONLY.test(text) || text.split(SENTENCE_END).some((sentence) =>
    HOLD_BACK.test(sentence) || DEFERRED_SEND.test(sentence) ||
    (APPROVAL.test(sentence) && CONDITION.test(sentence)) ||
    (CUE.test(sentence) && SEND_FORM.test(sentence)));
}

/** A veto in the request or in any amendment lasts for the task. Nothing lifts it. */
const vetoed = (run: Scope) => [run.input.text, ...run.work.amendments].some(vetoesSend);

export function sendRequested(run: Scope) {
  return run.input.calendar?.mode === "invite" && !vetoed(run);
}

/** Invite mode becomes a private draft for good once an owner instruction vetoes the send. */
export function calendarMode(run: Scope) {
  const mode = run.input.calendar?.mode;
  return mode === "invite" && vetoed(run) ? "draft" : mode;
}
