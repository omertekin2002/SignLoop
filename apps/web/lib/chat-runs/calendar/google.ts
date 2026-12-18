import { createHash } from "node:crypto";
import type {
  CalendarAccount,
  CalendarInvitation,
  CalendarWindow,
} from "./types";

/**
 * A small Google Calendar adapter for the connected-app pilot (plan step 11).
 * It only ever touches the owner's primary calendar through three exact
 * endpoints, makes at most one request per call, never retries, never follows
 * redirects and never passes Google's text, headers or native errors on: every
 * outcome is a fixed value. The caller verifies the token and owns validation
 * of the invitation; the checks here are a structural backstop.
 */
export type GoogleCalendar = {
  token: string;
  account: CalendarAccount;
  signal: AbortSignal;
  /** Counts each request made, for a task's fetch budget. */
  onRequest?: () => void;
};

const API = "https://www.googleapis.com/calendar/v3";
const FREEBUSY_URL = `${API}/freeBusy`;
const EVENTS_URL = `${API}/calendars/primary/events`;
// sendUpdates=all sends Google's own invitations; conferenceDataVersion=0 ignores
// any conference data in the request, so SignLoop never asks for a Meet link.
const INSERT_URL = `${EVENTS_URL}?sendUpdates=all&conferenceDataVersion=0`;
/** Private extended property: visible only on the organizer's copy. */
const DIGEST_PROPERTY = "signloop";

export const GOOGLE_CALENDAR_LIMITS = {
  freeBusyMs: 10_000,
  insertMs: 15_000,
  readMs: 10_000,
  requestBytes: 32_768,
  responseBytes: 65_536,
  errorBytes: 8_192,
  busyIntervals: 500,
  attendees: 5,
  titleCharacters: 1_024,
  descriptionCharacters: 8_192,
} as const;

/** 403 reasons treated as refusals before any effect: permission errors, and the
 * per-request rate limits that HTTP 429 also signals (RFC 6585 defines it as a
 * refusal). Google's error guide doesn't say outright that a rate-limited insert
 * changed nothing, but advises retrying these requests, which would be unsafe if
 * they could save an event. Calendar usage limits (`quotaExceeded`) stay
 * uncertain: Google doesn't say whether an event can be saved while its
 * invitations are throttled. */
const REFUSED_403 = new Set([
  "forbidden",
  "insufficientPermissions",
  "requiredAccessLevel",
  "forbiddenForNonOrganizer",
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The caller's instants: whole seconds with an explicit offset or Z.
const INPUT_INSTANT =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(Z|[+-](0\d|1[0-4]):[0-5]\d)$/;
// Google's instants may carry milliseconds and a different offset.
const GOOGLE_INSTANT =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,3})?(Z|[+-](0\d|1[0-4]):[0-5]\d)$/;
const TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/;
const EMAIL = /^[^\s@<>()[\]",;:\\]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const BEARER = /^[A-Za-z0-9\-._~+/]{1,4096}=*$/;

/** The event ID for an operation: `sl` and its UUID's 32 lowercase hex digits,
 * all within Google's base32hex alphabet (a–v, 0–9) and 5–1024 length. */
export function calendarEventId(operationId: string): string {
  if (typeof operationId !== "string" || !UUID.test(operationId)) {
    throw new Error("Calendar operation ID must be a UUID");
  }
  return `sl${operationId.toLowerCase().replaceAll("-", "")}`;
}

/** SHA-256 of the operation and exact invitation, stored as a private
 * extended property and compared on readback. Attendee order is ignored. */
export function calendarInvitationDigest(
  operationId: string,
  invite: CalendarInvitation,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "signloop.calendar.v1",
        calendarEventId(operationId),
        invite.start,
        invite.end,
        invite.timeZone,
        invite.title,
        invite.description,
        [...invite.attendees].sort(),
      ]),
    )
    .digest("hex");
}

/** Whether the primary calendar is free for the whole window: true when free,
 * false when any busy period overlaps it, null when the answer is missing,
 * malformed, partial or failed. */
export async function calendarFree(
  ctx: GoogleCalendar,
  window: CalendarWindow,
): Promise<boolean | null> {
  const span = validWindow(window);
  const email = accountEmail(ctx.account);
  if (!span || email === null || !validToken(ctx.token) || ctx.signal.aborted)
    return null;
  const body = JSON.stringify({
    timeMin: window.start,
    timeMax: window.end,
    timeZone: window.timeZone,
    items: [{ id: "primary" }],
  });
  try {
    return await withDeadline(
      ctx.signal,
      GOOGLE_CALENDAR_LIMITS.freeBusyMs,
      async (signal) => {
        ctx.onRequest?.();
        const response = await fetch(
          FREEBUSY_URL,
          request(ctx.token, signal, "POST", body),
        );
        if (response.status !== 200) {
          await discard(response);
          return null;
        }
        const answer = await readJson(
          response,
          GOOGLE_CALENDAR_LIMITS.responseBytes,
        );
        return freeFrom(answer, span, email);
      },
    );
  } catch {
    return null;
  }
}

/** Sends at most one insert of the exact invitation. `acknowledged` means
 * Google returned the event; it is never proof, so read it back. `rejected`
 * means nothing was sent, or Google definitely refused before any effect.
 * Everything else, a 409 duplicate included, is `unknown`. */
export async function insertCalendarEvent(
  ctx: GoogleCalendar,
  operationId: string,
  invite: CalendarInvitation,
): Promise<"acknowledged" | "rejected" | "unknown"> {
  const planned = plan(ctx, operationId, invite);
  if (!planned || ctx.signal.aborted) return "rejected";
  const body = JSON.stringify({
    id: planned.id,
    status: "confirmed",
    eventType: "default",
    summary: invite.title,
    description: invite.description,
    start: { dateTime: invite.start, timeZone: invite.timeZone },
    end: { dateTime: invite.end, timeZone: invite.timeZone },
    attendees: invite.attendees.map((email) => ({ email })),
    visibility: "private",
    guestsCanModify: false,
    guestsCanInviteOthers: false,
    guestsCanSeeOtherGuests: false,
    reminders: { useDefault: true },
    extendedProperties: { private: { [DIGEST_PROPERTY]: planned.digest } },
  });
  if (Buffer.byteLength(body) > GOOGLE_CALENDAR_LIMITS.requestBytes)
    return "rejected";
  try {
    return await withDeadline(
      ctx.signal,
      GOOGLE_CALENDAR_LIMITS.insertMs,
      async (signal) => {
        ctx.onRequest?.();
        const response = await fetch(
          INSERT_URL,
          request(ctx.token, signal, "POST", body),
        );
        if (response.status === 200) {
          const event = await readJson(
            response,
            GOOGLE_CALENDAR_LIMITS.responseBytes,
          );
          return isRecord(event) && event.id === planned.id
            ? "acknowledged"
            : "unknown";
        }
        return (await refusedBeforeEffect(response)) ? "rejected" : "unknown";
      },
    );
  } catch {
    return "unknown";
  }
}

/** Reads the operation's event from the primary calendar and checks that it is
 * exactly the approved invitation, organized by this account, with nothing
 * added. Anything missing, changed, ambiguous or failed returns false. */
export async function readCalendarEvent(
  ctx: GoogleCalendar,
  operationId: string,
  invite: CalendarInvitation,
): Promise<boolean> {
  const planned = plan(ctx, operationId, invite);
  if (!planned || ctx.signal.aborted) return false;
  try {
    return await withDeadline(
      ctx.signal,
      GOOGLE_CALENDAR_LIMITS.readMs,
      async (signal) => {
        ctx.onRequest?.();
        const response = await fetch(
          `${EVENTS_URL}/${planned.id}`,
          request(ctx.token, signal, "GET"),
        );
        if (response.status !== 200) {
          await discard(response);
          return false;
        }
        const event = await readJson(
          response,
          GOOGLE_CALENDAR_LIMITS.responseBytes,
        );
        return matchesEvent(event, planned, invite);
      },
    );
  } catch {
    return false;
  }
}

type Span = { start: number; end: number };
type Planned = Span & {
  id: string;
  digest: string;
  organizer: string;
  attendees: ReadonlySet<string>;
};

function plan(
  ctx: GoogleCalendar,
  operationId: string,
  invite: CalendarInvitation,
): Planned | null {
  const organizer = accountEmail(ctx.account);
  if (organizer === null || ctx.account.send !== true) return null;
  if (typeof operationId !== "string" || !UUID.test(operationId)) return null;
  if (!validToken(ctx.token)) return null;
  const span = validWindow(invite);
  if (!span || !validText(invite)) return null;
  const { attendees } = invite;
  if (
    !Array.isArray(attendees) ||
    attendees.length < 1 ||
    attendees.length > GOOGLE_CALENDAR_LIMITS.attendees
  )
    return null;
  const unique = new Set<string>();
  for (const email of attendees) {
    if (
      typeof email !== "string" ||
      email.length > 254 ||
      email !== email.toLowerCase() ||
      !EMAIL.test(email) ||
      email === organizer ||
      unique.has(email)
    )
      return null;
    unique.add(email);
  }
  return {
    ...span,
    id: calendarEventId(operationId),
    digest: calendarInvitationDigest(operationId, invite),
    organizer,
    attendees: unique,
  };
}

function validText(invite: CalendarInvitation): boolean {
  return (
    typeof invite.title === "string" &&
    invite.title.length > 0 &&
    invite.title.length <= GOOGLE_CALENDAR_LIMITS.titleCharacters &&
    typeof invite.description === "string" &&
    invite.description.length <= GOOGLE_CALENDAR_LIMITS.descriptionCharacters
  );
}

function accountEmail(account: CalendarAccount): string | null {
  if (
    !isRecord(account) ||
    typeof account.id !== "string" ||
    account.id.length === 0 ||
    typeof account.email !== "string" ||
    typeof account.send !== "boolean"
  )
    return null;
  const email = account.email.toLowerCase();
  return email.length <= 254 && EMAIL.test(email) ? email : null;
}

function validToken(token: string): boolean {
  return typeof token === "string" && BEARER.test(token);
}

function validWindow(window: CalendarWindow): Span | null {
  if (!isRecord(window)) return null;
  const { start, end, timeZone } = window;
  if (typeof start !== "string" || !INPUT_INSTANT.test(start)) return null;
  if (typeof end !== "string" || !INPUT_INSTANT.test(end)) return null;
  if (!validTimeZone(timeZone)) return null;
  const span = { start: Date.parse(start), end: Date.parse(end) };
  return Number.isFinite(span.start) &&
    Number.isFinite(span.end) &&
    span.end > span.start
    ? span
    : null;
}

function validTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || !TIME_ZONE.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function googleInstant(value: unknown): number | null {
  if (typeof value !== "string" || !GOOGLE_INSTANT.test(value)) return null;
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? instant : null;
}

function freeFrom(answer: unknown, span: Span, email: string): boolean | null {
  if (!isRecord(answer)) return null;
  if (answer.kind !== undefined && answer.kind !== "calendar#freeBusy")
    return null;
  if (answer.timeMin !== undefined && googleInstant(answer.timeMin) !== span.start)
    return null;
  if (answer.timeMax !== undefined && googleInstant(answer.timeMax) !== span.end)
    return null;
  if (answer.groups !== undefined && !emptyRecord(answer.groups)) return null;
  if (!isRecord(answer.calendars)) return null;
  const [key, ...others] = Object.keys(answer.calendars);
  // Asked for "primary"; accept the same calendar keyed by its own address.
  if (key === undefined || others.length > 0) return null;
  if (key !== "primary" && key.toLowerCase() !== email) return null;
  const entry = answer.calendars[key];
  if (!isRecord(entry) || !onlyKeys(entry, ["busy", "errors"])) return null;
  if (entry.errors !== undefined && !emptyArray(entry.errors)) return null;
  const { busy } = entry;
  if (!Array.isArray(busy) || busy.length > GOOGLE_CALENDAR_LIMITS.busyIntervals)
    return null;
  let free = true;
  for (const period of busy) {
    if (!isRecord(period) || !onlyKeys(period, ["start", "end"])) return null;
    const start = googleInstant(period.start);
    const end = googleInstant(period.end);
    if (start === null || end === null || end <= start) return null;
    if (start < span.end && end > span.start) free = false;
  }
  return free;
}

/** Every top-level field the readback understands. Anything else, such as a
 * source, colour or recurrence instance fields, means the event is not the one
 * SignLoop wrote. A Meet link (`hangoutLink`, `conferenceData`) is tolerated:
 * the insert sends none, but an owner's "add Google Meet automatically"
 * setting can add one without changing the approved time, guests or text. */
const EVENT_KEYS = [
  "hangoutLink",
  "conferenceData",
  "kind",
  "etag",
  "id",
  "status",
  "htmlLink",
  "created",
  "updated",
  "summary",
  "description",
  "location",
  "creator",
  "organizer",
  "start",
  "end",
  "endTimeUnspecified",
  "recurrence",
  "transparency",
  "visibility",
  "iCalUID",
  "sequence",
  "attendees",
  "attendeesOmitted",
  "extendedProperties",
  "anyoneCanAddSelf",
  "guestsCanInviteOthers",
  "guestsCanModify",
  "guestsCanSeeOtherGuests",
  "privateCopy",
  "locked",
  "reminders",
  "attachments",
  "eventType",
] as const;
const ATTENDEE_KEYS = [
  // Read-only. "inProgress" while Google expands a large group address.
  "asyncOperation",
  "id",
  "email",
  "displayName",
  "organizer",
  "self",
  "resource",
  "optional",
  "responseStatus",
  "comment",
  "additionalGuests",
] as const;

function matchesEvent(
  event: unknown,
  planned: Planned,
  invite: CalendarInvitation,
): boolean {
  if (!isRecord(event) || !onlyKeys(event, EVENT_KEYS)) return false;
  // Google omits defaults and empty fields, so an absent value means default.
  return (
    event.kind === "calendar#event" &&
    event.id === planned.id &&
    (event.hangoutLink === undefined || typeof event.hangoutLink === "string") &&
    (event.conferenceData === undefined || isRecord(event.conferenceData)) &&
    event.status === "confirmed" &&
    absentOr(event.eventType, "default") &&
    event.summary === invite.title &&
    (event.description ?? "") === invite.description &&
    absentOr(event.location, "") &&
    sameTime(event.start, planned.start, invite.timeZone) &&
    sameTime(event.end, planned.end, invite.timeZone) &&
    absentOr(event.endTimeUnspecified, false) &&
    (event.recurrence === undefined || emptyArray(event.recurrence)) &&
    (event.attachments === undefined || emptyArray(event.attachments)) &&
    absentOr(event.transparency, "opaque") &&
    event.visibility === "private" &&
    event.guestsCanInviteOthers === false &&
    event.guestsCanSeeOtherGuests === false &&
    absentOr(event.guestsCanModify, false) &&
    absentOr(event.anyoneCanAddSelf, false) &&
    absentOr(event.privateCopy, false) &&
    absentOr(event.locked, false) &&
    absentOr(event.attendeesOmitted, false) &&
    defaultReminders(event.reminders) &&
    ownDigest(event.extendedProperties, planned.digest) &&
    isRecord(event.organizer) &&
    event.organizer.self === true &&
    typeof event.organizer.email === "string" &&
    event.organizer.email.toLowerCase() === planned.organizer &&
    sameAttendees(event.attendees, planned)
  );
}

function sameTime(value: unknown, instant: number, timeZone: string): boolean {
  return (
    isRecord(value) &&
    onlyKeys(value, ["dateTime", "timeZone"]) &&
    googleInstant(value.dateTime) === instant &&
    value.timeZone === timeZone
  );
}

function defaultReminders(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    isRecord(value) &&
    onlyKeys(value, ["useDefault", "overrides"]) &&
    value.useDefault === true &&
    (value.overrides === undefined || emptyArray(value.overrides))
  );
}

function ownDigest(value: unknown, digest: string): boolean {
  if (!isRecord(value) || !onlyKeys(value, ["private", "shared"])) return false;
  if (value.shared !== undefined && !emptyRecord(value.shared)) return false;
  const own = value.private;
  return (
    isRecord(own) &&
    Object.keys(own).length === 1 &&
    own[DIGEST_PROPERTY] === digest
  );
}

function sameAttendees(value: unknown, planned: Planned): boolean {
  if (
    !Array.isArray(value) ||
    value.length > GOOGLE_CALENDAR_LIMITS.attendees + 1
  )
    return false;
  const seen = new Set<string>();
  let organizerSeen = false;
  for (const attendee of value) {
    if (!isRecord(attendee) || !onlyKeys(attendee, ATTENDEE_KEYS)) return false;
    if (typeof attendee.email !== "string") return false;
    if (
      !absentOr(attendee.resource, false) ||
      !absentOr(attendee.optional, false) ||
      !absentOr(attendee.additionalGuests, 0) ||
      !absentOr(attendee.asyncOperation, "inProgress")
    )
      return false;
    const email = attendee.email.toLowerCase();
    if (email === planned.organizer) {
      // Google lists the organizer among the attendees.
      if (organizerSeen || attendee.organizer !== true) return false;
      if (!absentOr(attendee.self, true)) return false;
      organizerSeen = true;
      continue;
    }
    if (
      !planned.attendees.has(email) ||
      seen.has(email) ||
      !absentOr(attendee.organizer, false) ||
      !absentOr(attendee.self, false)
    )
      return false;
    seen.add(email);
  }
  return seen.size === planned.attendees.size;
}

async function refusedBeforeEffect(response: Response): Promise<boolean> {
  const { status } = response;
  if (status === 400 || status === 401 || status === 404 || status === 429) {
    await discard(response);
    return true;
  }
  if (status !== 403) {
    await discard(response);
    return false;
  }
  const answer = await readJson(response, GOOGLE_CALENDAR_LIMITS.errorBytes);
  if (!isRecord(answer) || !isRecord(answer.error)) return false;
  const { errors } = answer.error;
  if (!Array.isArray(errors) || errors.length === 0 || errors.length > 10)
    return false;
  return errors.every(
    (item) =>
      isRecord(item) &&
      typeof item.reason === "string" &&
      REFUSED_403.has(item.reason),
  );
}

function request(
  token: string,
  signal: AbortSignal,
  method: "GET" | "POST",
  body?: string,
): RequestInit {
  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "cache-control": "no-store",
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  return {
    method,
    headers,
    body,
    signal,
    redirect: "error",
    cache: "no-store",
  };
}

/** Runs one call under the caller's signal and a per-call deadline. The race
 * enforces the deadline even if a body stream ignores the abort. */
async function withDeadline<T>(
  caller: AbortSignal,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, ms);
  caller.addEventListener("abort", abort, { once: true });
  const stopped = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(new Error("Calendar call stopped")),
      { once: true },
    );
  });
  try {
    return await Promise.race([run(controller.signal), stopped]);
  } finally {
    clearTimeout(timer);
    caller.removeEventListener("abort", abort);
    controller.abort();
  }
}

/** Parsed JSON, or undefined for a wrong type, oversize or malformed body. */
async function readJson(response: Response, limit: number): Promise<unknown> {
  const type = response.headers.get("content-type") ?? "";
  const length = response.headers.get("content-length");
  if (
    !/^application\/json\s*(;|$)/i.test(type) ||
    (length !== null && !(/^\d{1,9}$/.test(length) && Number(length) <= limit))
  ) {
    await discard(response);
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function emptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0;
}

function emptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

function absentOr(value: unknown, expected: unknown): boolean {
  return value === undefined || value === expected;
}
