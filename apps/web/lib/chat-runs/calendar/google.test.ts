import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";



import {
  calendarEventId,
  calendarFree,
  calendarInvitationDigest,
  GOOGLE_CALENDAR_LIMITS,
  insertCalendarEvent,
  readCalendarEvent,
  type GoogleCalendar,
} from "./google";
import type { CalendarInvitation, CalendarWindow } from "./types";

// Every request goes through this fake fetch; nothing reaches a network.
type Call = { url: string; init: RequestInit };
const calls: Call[] = [];
let answer: (call: Call) => Promise<Response> | Response;

const OPERATION = "3F2504E0-4F89-41D3-9A0C-0305E82C3301";
const EVENT_ID = "sl3f2504e04f8941d39a0c0305e82c3301";
const TOKEN = "ya29.synthetic-access-token";
const ACCOUNT = { id: "c7d1e7a2-revision", email: "owner@example.com", send: true };
const WINDOW: CalendarWindow = {
  start: "2027-01-05T10:00:00+03:00",
  end: "2027-01-05T10:30:00+03:00",
  timeZone: "Europe/Istanbul",
};
const INVITE: CalendarInvitation = {
  ...WINDOW,
  title: "Services agreement review",
  description: "Walk through the revised payment terms before signing.",
  attendees: ["alex@example.org", "sam@example.net"],
};
const DIGEST = calendarInvitationDigest(OPERATION, INVITE);

const INSERT_URL =
  "https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=all&conferenceDataVersion=0";
const READ_URL = `https://www.googleapis.com/calendar/v3/calendars/primary/events/${EVENT_ID}`;
const FREEBUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy";

function context(overrides: Partial<GoogleCalendar> = {}): GoogleCalendar {
  return {
    token: TOKEN,
    account: ACCOUNT,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=UTF-8", ...headers },
  });
}

function googleError(status: number, reason: string, message = "Upstream detail") {
  return json(status, {
    error: {
      errors: [{ domain: "calendar", reason, message }],
      code: status,
      message,
    },
  });
}

/** A fetch that only settles when its signal aborts. */
function hang(call: Call): Promise<Response> {
  return new Promise((_, reject) => {
    const signal = call.init.signal!;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** A JSON response streamed in chunks, with no content-length. */
function streamed(bytes: number): Response {
  const chunk = new TextEncoder().encode(" ".repeat(4096));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= bytes) return controller.close();
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Freebusy as Google answers it for the primary calendar. */
function freeBusy(busy: unknown[] = [], overrides: Record<string, unknown> = {}) {
  return {
    kind: "calendar#freeBusy",
    timeMin: "2027-01-05T07:00:00.000Z",
    timeMax: "2027-01-05T07:30:00.000Z",
    calendars: { primary: { busy } },
    ...overrides,
  };
}

/** The event Google returns for the insert below: defaults it keeps, the
 * organizer listed as an attendee, and instants in the event's own offset. */
function googleEvent(overrides: Record<string, unknown> = {}) {
  return {
    kind: "calendar#event",
    etag: '"3381234567890000"',
    id: EVENT_ID,
    status: "confirmed",
    htmlLink: "https://www.google.com/calendar/event?eid=c3ludGhldGlj",
    created: "2026-12-15T09:00:00.000Z",
    updated: "2026-12-15T09:00:00.512Z",
    summary: INVITE.title,
    description: INVITE.description,
    creator: { email: "owner@example.com", self: true },
    organizer: { email: "owner@example.com", self: true },
    start: { dateTime: "2027-01-05T10:00:00+03:00", timeZone: "Europe/Istanbul" },
    end: { dateTime: "2027-01-05T10:30:00+03:00", timeZone: "Europe/Istanbul" },
    visibility: "private",
    iCalUID: `${EVENT_ID}@google.com`,
    sequence: 0,
    attendees: [
      { email: "owner@example.com", organizer: true, self: true, responseStatus: "accepted" },
      { email: "alex@example.org", responseStatus: "needsAction" },
      { email: "sam@example.net", responseStatus: "needsAction" },
    ],
    extendedProperties: { private: { signloop: DIGEST } },
    guestsCanInviteOthers: false,
    guestsCanSeeOtherGuests: false,
    reminders: { useDefault: true },
    eventType: "default",
    ...overrides,
  };
}

function headersOf(call: Call): Record<string, string> {
  return call.init.headers as Record<string, string>;
}

beforeEach(() => {
  calls.length = 0;
  answer = () => {
    throw new Error("Unexpected request");
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init: RequestInit = {}) => {
      const call = { url: String(url), init };
      calls.push(call);
      return answer(call);
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("calendarEventId", () => {
  it("is sl and the operation's UUID in lowercase hex, within Google's base32hex rules", () => {
    const id = calendarEventId(OPERATION);
    expect(id).toBe(EVENT_ID);
    expect(id).toMatch(/^sl[0-9a-f]{32}$/);
    expect(id).toMatch(/^[0-9a-v]{5,1024}$/);
    expect(calendarEventId(OPERATION.toLowerCase())).toBe(id);
    expect(calendarEventId("3f2504e0-4f89-41d3-9a0c-0305e82c3302")).not.toBe(id);
  });

  it("refuses anything but a UUID", () => {
    for (const bad of ["", "abc", `${OPERATION}0`, OPERATION.replaceAll("-", ""), "../../calendars"]) {
      expect(() => calendarEventId(bad)).toThrow("Calendar operation ID must be a UUID");
    }
  });

  it("binds the digest to the operation and the exact invitation, not attendee order", () => {
    expect(DIGEST).toMatch(/^[0-9a-f]{64}$/);
    expect(
      calendarInvitationDigest(OPERATION, { ...INVITE, attendees: [...INVITE.attendees].reverse() }),
    ).toBe(DIGEST);
    expect(calendarInvitationDigest("3f2504e0-4f89-41d3-9a0c-0305e82c3302", INVITE)).not.toBe(DIGEST);
    expect(calendarInvitationDigest(OPERATION, { ...INVITE, title: `${INVITE.title}.` })).not.toBe(DIGEST);
    expect(calendarInvitationDigest(OPERATION, { ...INVITE, start: "2027-01-05T07:00:00Z" })).not.toBe(DIGEST);
  });
});

describe("calendarFree", () => {
  it("asks primary freebusy once, privately, and reports a free window", async () => {
    answer = () => json(200, freeBusy());
    const ctx = context();

    await expect(calendarFree(ctx, WINDOW)).resolves.toBe(true);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe(FREEBUSY_URL);
    expect(call!.init.method).toBe("POST");
    expect(call!.init.redirect).toBe("error");
    expect(call!.init.cache).toBe("no-store");
    expect(call!.init.signal).toBeInstanceOf(AbortSignal);
    expect(call!.init.signal).not.toBe(ctx.signal);
    expect(headersOf(call!)).toEqual({
      accept: "application/json",
      authorization: `Bearer ${TOKEN}`,
      "cache-control": "no-store",
      "content-type": "application/json",
    });
    expect(JSON.parse(call!.init.body as string)).toEqual({
      timeMin: WINDOW.start,
      timeMax: WINDOW.end,
      timeZone: WINDOW.timeZone,
      items: [{ id: "primary" }],
    });
  });

  it("is false when any busy period overlaps, and ignores ones that only touch", async () => {
    answer = () =>
      json(200, freeBusy([{ start: "2027-01-05T07:20:00Z", end: "2027-01-05T08:00:00Z" }]));
    await expect(calendarFree(context(), WINDOW)).resolves.toBe(false);

    answer = () =>
      json(200, freeBusy([
        { start: "2027-01-05T06:00:00Z", end: "2027-01-05T07:00:00Z" },
        { start: "2027-01-05T10:30:00+03:00", end: "2027-01-05T11:00:00+03:00" },
      ]));
    await expect(calendarFree(context(), WINDOW)).resolves.toBe(true);
  });

  it("accepts the primary calendar keyed by the account's own address", async () => {
    answer = () =>
      json(200, freeBusy([], { calendars: { "Owner@Example.com": { busy: [] } } }));
    await expect(calendarFree(context(), WINDOW)).resolves.toBe(true);
  });

  it.each([
    ["a calendar error", freeBusy([], { calendars: { primary: { errors: [{ domain: "global", reason: "notFound" }], busy: [] } } })],
    ["missing busy list", freeBusy([], { calendars: { primary: {} } })],
    ["another calendar", freeBusy([], { calendars: { "other@example.com": { busy: [] } } })],
    ["two calendars", freeBusy([], { calendars: { primary: { busy: [] }, "owner@example.com": { busy: [] } } })],
    ["group expansion", freeBusy([], { groups: { team: { calendars: ["a@example.com"] } } })],
    ["no calendars", freeBusy([], { calendars: undefined })],
    ["wrong kind", freeBusy([], { kind: "calendar#event" })],
    ["another window", freeBusy([], { timeMax: "2027-01-05T08:00:00.000Z" })],
    ["a malformed period", freeBusy([{ start: "yesterday", end: "2027-01-05T07:10:00Z" }])],
    ["an inverted period", freeBusy([{ start: "2027-01-05T07:10:00Z", end: "2027-01-05T07:05:00Z" }])],
    ["extra period fields", freeBusy([{ start: "2027-01-05T06:00:00Z", end: "2027-01-05T06:10:00Z", note: "x" }])],
    ["an array", []],
  ])("is null for %s", async (_, body) => {
    answer = () => json(200, body);
    await expect(calendarFree(context(), WINDOW)).resolves.toBeNull();
  });

  it("is null when Google fails, answers in another format or the network drops", async () => {
    for (const make of [
      () => googleError(403, "rateLimitExceeded"),
      () => googleError(500, "backendError"),
      () => new Response("<html>busy</html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => new Response("{not json", { status: 200, headers: { "content-type": "application/json" } }),
      () => new Response(null, { status: 302, headers: { location: "https://example.com/" } }),
      () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      answer = make;
      await expect(calendarFree(context(), WINDOW)).resolves.toBeNull();
    }
    expect(calls).toHaveLength(6);
  });

  it("is null for an oversized answer, declared or streamed", async () => {
    answer = () =>
      json(200, freeBusy(), { "content-length": String(GOOGLE_CALENDAR_LIMITS.responseBytes + 1) });
    await expect(calendarFree(context(), WINDOW)).resolves.toBeNull();

    answer = () => streamed(GOOGLE_CALENDAR_LIMITS.responseBytes + 4096);
    await expect(calendarFree(context(), WINDOW)).resolves.toBeNull();
  });

  it("sends nothing for an invalid window, token or an already stopped caller", async () => {
    const stopped = new AbortController();
    stopped.abort();
    const cases: [GoogleCalendar, CalendarWindow][] = [
      [context(), { ...WINDOW, end: WINDOW.start }],
      [context(), { ...WINDOW, start: "2027-01-05T10:00:00.000+03:00" }],
      [context(), { ...WINDOW, start: "2027-01-05T10:00:00" }],
      [context(), { ...WINDOW, timeZone: "Europe/Nowhere" }],
      [context({ token: "bad token\r\nx-leak: 1" }), WINDOW],
      [context({ signal: stopped.signal }), WINDOW],
    ];
    for (const [ctx, window] of cases) {
      await expect(calendarFree(ctx, window)).resolves.toBeNull();
    }
    expect(calls).toHaveLength(0);
  });

  it("is null at its deadline and when the caller stops it", async () => {
    vi.useFakeTimers();
    answer = hang;
    const pending = calendarFree(context(), WINDOW);
    await vi.advanceTimersByTimeAsync(GOOGLE_CALENDAR_LIMITS.freeBusyMs);
    await expect(pending).resolves.toBeNull();
    vi.useRealTimers();

    const caller = new AbortController();
    const stopped = calendarFree(context({ signal: caller.signal }), WINDOW);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    caller.abort();
    await expect(stopped).resolves.toBeNull();
  });
});

describe("insertCalendarEvent", () => {
  it("sends one exact private event with Google invitations and reports the acknowledgement", async () => {
    answer = (call) => json(200, googleEvent({ id: JSON.parse(call.init.body as string).id }));
    const ctx = context();

    await expect(insertCalendarEvent(ctx, OPERATION, INVITE)).resolves.toBe("acknowledged");

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe(INSERT_URL);
    expect(call!.init.method).toBe("POST");
    expect(call!.init.redirect).toBe("error");
    expect(call!.init.cache).toBe("no-store");
    expect(call!.init.signal).not.toBe(ctx.signal);
    expect(headersOf(call!)).toEqual({
      accept: "application/json",
      authorization: `Bearer ${TOKEN}`,
      "cache-control": "no-store",
      "content-type": "application/json",
    });
    expect(JSON.parse(call!.init.body as string)).toStrictEqual({
      id: EVENT_ID,
      status: "confirmed",
      eventType: "default",
      summary: INVITE.title,
      description: INVITE.description,
      start: { dateTime: INVITE.start, timeZone: INVITE.timeZone },
      end: { dateTime: INVITE.end, timeZone: INVITE.timeZone },
      attendees: [{ email: "alex@example.org" }, { email: "sam@example.net" }],
      visibility: "private",
      guestsCanModify: false,
      guestsCanInviteOthers: false,
      guestsCanSeeOtherGuests: false,
      reminders: { useDefault: true },
      extendedProperties: { private: { signloop: DIGEST } },
    });
  });

  it("is unknown for a duplicate ID, a lost response or an unclear answer, and never retries", async () => {
    for (const make of [
      () => googleError(409, "duplicate", "The requested identifier already exists."),
      () => googleError(500, "backendError"),
      () => googleError(503, "backendError"),
      () => googleError(410, "deleted"),
      () => googleError(412, "conditionNotMet"),
      () => googleError(403, "quotaExceeded", "Calendar usage limits exceeded."),
      () => googleError(403, "somethingNew"),
      () => new Response("Forbidden", { status: 403, headers: { "content-type": "text/plain" } }),
      () => new Response(null, { status: 302, headers: { location: "https://example.com/" } }),
      () => json(201, googleEvent()),
      () => json(200, googleEvent({ id: "sl00000000000000000000000000000000" })),
      () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => streamed(GOOGLE_CALENDAR_LIMITS.responseBytes + 4096),
      () => {
        throw new TypeError("fetch failed"); // redirect: "error" also surfaces as this
      },
    ]) {
      calls.length = 0;
      answer = make;
      await expect(insertCalendarEvent(context(), OPERATION, INVITE)).resolves.toBe("unknown");
      expect(calls).toHaveLength(1);
    }
  });

  it("is unknown when the body is lost after Google accepted the request", async () => {
    answer = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"kind":"calendar#event",'));
            controller.error(new Error("socket closed"));
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    await expect(insertCalendarEvent(context(), OPERATION, INVITE)).resolves.toBe("unknown");
    expect(calls).toHaveLength(1);
  });

  it("is rejected only for definite refusals", async () => {
    for (const make of [
      () => googleError(400, "invalid"),
      () => googleError(401, "authError", "Invalid Credentials"),
      () => googleError(404, "notFound"),
      () => googleError(429, "rateLimitExceeded"),
      () => googleError(403, "rateLimitExceeded"),
      () => googleError(403, "userRateLimitExceeded"),
      () => googleError(403, "insufficientPermissions"),
    ]) {
      calls.length = 0;
      answer = make;
      await expect(insertCalendarEvent(context(), OPERATION, INVITE)).resolves.toBe("rejected");
      expect(calls).toHaveLength(1);
    }
  });

  it("sends nothing for a non-sending account, a bad invitation or a stopped caller", async () => {
    const stopped = new AbortController();
    stopped.abort();
    const six = ["a@example.org", "b@example.org", "c@example.org", "d@example.org", "e@example.org", "f@example.org"];
    const cases: [GoogleCalendar, string, CalendarInvitation][] = [
      [context({ account: { ...ACCOUNT, send: false } }), OPERATION, INVITE],
      [context({ signal: stopped.signal }), OPERATION, INVITE],
      [context({ token: "" }), OPERATION, INVITE],
      [context(), "not-a-uuid", INVITE],
      [context(), OPERATION, { ...INVITE, attendees: [] }],
      [context(), OPERATION, { ...INVITE, attendees: six }],
      [context(), OPERATION, { ...INVITE, attendees: ["Alex@example.org"] }],
      [context(), OPERATION, { ...INVITE, attendees: ["alex@example.org", "alex@example.org"] }],
      [context(), OPERATION, { ...INVITE, attendees: ["owner@example.com"] }],
      [context(), OPERATION, { ...INVITE, attendees: ["not an address"] }],
      [context(), OPERATION, { ...INVITE, title: "" }],
      [context(), OPERATION, { ...INVITE, description: "x".repeat(GOOGLE_CALENDAR_LIMITS.descriptionCharacters + 1) }],
      [context(), OPERATION, { ...INVITE, end: INVITE.start }],
      [context(), OPERATION, { ...INVITE, timeZone: "Mars/Olympus" }],
    ];
    for (const [ctx, operation, invite] of cases) {
      await expect(insertCalendarEvent(ctx, operation, invite)).resolves.toBe("rejected");
    }
    expect(calls).toHaveLength(0);
  });

  it("is unknown at its deadline and when the caller stops it mid-flight", async () => {
    vi.useFakeTimers();
    answer = hang;
    const pending = insertCalendarEvent(context(), OPERATION, INVITE);
    await vi.advanceTimersByTimeAsync(GOOGLE_CALENDAR_LIMITS.insertMs - 1);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe("unknown");
    vi.useRealTimers();

    const caller = new AbortController();
    const stopped = insertCalendarEvent(context({ signal: caller.signal }), OPERATION, INVITE);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    caller.abort();
    await expect(stopped).resolves.toBe("unknown");
    expect(calls).toHaveLength(2);
  });

  it("keeps Google's text, headers and errors out of results and logs", async () => {
    const logs = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
    ];
    const secret = "UPSTREAM-SECRET-alex@example.org";
    answer = () =>
      json(500, { error: { message: secret } }, { "x-upstream": secret });
    const result = await insertCalendarEvent(context(), OPERATION, INVITE);
    answer = () => {
      throw new Error(secret);
    };
    const read = await readCalendarEvent(context(), OPERATION, INVITE);
    const free = await calendarFree(context(), WINDOW);

    expect([result, read, free]).toEqual(["unknown", false, null]);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});

describe("readCalendarEvent", () => {
  it("verifies the event written by the insert with a single GET", async () => {
    let written: Record<string, unknown> = {};
    answer = (call) => {
      written = JSON.parse(call.init.body as string);
      return json(200, googleEvent());
    };
    await insertCalendarEvent(context(), OPERATION, INVITE);
    calls.length = 0;
    answer = () =>
      json(200, googleEvent({
        id: written.id,
        extendedProperties: written.extendedProperties,
      }));
    const ctx = context();

    await expect(readCalendarEvent(ctx, OPERATION, INVITE)).resolves.toBe(true);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe(READ_URL);
    expect(call!.init.method).toBe("GET");
    expect(call!.init.body).toBeUndefined();
    expect(call!.init.redirect).toBe("error");
    expect(call!.init.cache).toBe("no-store");
    expect(call!.init.signal).not.toBe(ctx.signal);
    expect(headersOf(call!)).toEqual({
      accept: "application/json",
      authorization: `Bearer ${TOKEN}`,
      "cache-control": "no-store",
    });
  });

  it.each([
    ["instants normalized to UTC", {
      start: { dateTime: "2027-01-05T07:00:00Z", timeZone: "Europe/Istanbul" },
      end: { dateTime: "2027-01-05T07:30:00.000Z", timeZone: "Europe/Istanbul" },
    }],
    ["attendees in another order with mixed case", {
      attendees: [
        { email: "Sam@Example.net", responseStatus: "accepted", displayName: "Sam" },
        { email: "alex@example.org", responseStatus: "declined", comment: "Busy" },
        { email: "owner@example.com", organizer: true, self: true, responseStatus: "accepted" },
      ],
    }],
    ["no organizer attendee", {
      attendees: [{ email: "alex@example.org" }, { email: "sam@example.net" }],
    }],
    ["omitted or explicit defaults", {
      eventType: undefined,
      reminders: undefined,
      guestsCanModify: false,
      transparency: "opaque",
    }],
  ])("accepts %s", async (_, overrides) => {
    answer = () => json(200, googleEvent(overrides));
    await expect(readCalendarEvent(context(), OPERATION, INVITE)).resolves.toBe(true);
  });

  it("accepts an empty description that Google omits", async () => {
    const invite = { ...INVITE, description: "" };
    answer = () =>
      json(200, googleEvent({
        description: undefined,
        extendedProperties: { private: { signloop: calendarInvitationDigest(OPERATION, invite) } },
      }));
    await expect(readCalendarEvent(context(), OPERATION, invite)).resolves.toBe(true);
  });

  const other = (email: string) => ({ email, responseStatus: "needsAction" });
  const organizerAttendee = { email: "owner@example.com", organizer: true, self: true };

  // The insert asks for no conference, but an owner's "add Google Meet automatically"
  // setting can add one, and Google expands a large group guest in the background.
  // Neither changes the approved time, guests or text.
  it("accepts a Meet link Google adds and a guest whose expansion is still in progress", async () => {
    answer = () =>
      json(200, googleEvent({
        hangoutLink: "https://meet.google.com/abc-defg-hij",
        conferenceData: { conferenceId: "abc-defg-hij", conferenceSolution: { key: { type: "hangoutsMeet" } } },
        attendees: [organizerAttendee, { ...other("alex@example.org"), asyncOperation: "inProgress" }, other("sam@example.net")],
      }));
    await expect(readCalendarEvent(context(), OPERATION, INVITE)).resolves.toBe(true);
  });

  it.each([
    ["a cancelled event", { status: "cancelled" }],
    ["a tentative event", { status: "tentative" }],
    ["another event's data", { id: "sl00000000000000000000000000000000" }],
    ["another kind", { kind: "calendar#calendar" }],
    ["another event type", { eventType: "outOfOffice" }],
    ["a changed title", { summary: `${INVITE.title} (moved)` }],
    ["a changed description", { description: `${INVITE.description} See https://example.com` }],
    ["a missing description", { description: undefined }],
    ["a location", { location: "Room 4" }],
    ["a changed time zone", { start: { dateTime: INVITE.start, timeZone: "Europe/London" } }],
    ["a missing time zone", { end: { dateTime: INVITE.end } }],
    ["a shifted start", { start: { dateTime: "2027-01-05T10:15:00+03:00", timeZone: "Europe/Istanbul" } }],
    ["an all-day event", { start: { date: "2027-01-05", timeZone: "Europe/Istanbul" } }],
    ["an unspecified end", { endTimeUnspecified: true }],
    ["recurrence", { recurrence: ["RRULE:FREQ=WEEKLY"] }],
    ["a recurring instance", { recurringEventId: "sl11111111111111111111111111111111" }],
    ["attachments", { attachments: [{ fileUrl: "https://example.com/a" }] }],
    ["malformed conference data", { conferenceData: "abc-defg-hij" }],
    ["a malformed Meet link", { hangoutLink: { url: "https://meet.google.com/abc-defg-hij" } }],
    ["a source", { source: { url: "https://example.com", title: "x" } }],
    ["a colour", { colorId: "4" }],
    ["an unknown field", { somethingNew: true }],
    ["a public event", { visibility: "public" }],
    ["default visibility", { visibility: undefined }],
    ["guests able to invite (default)", { guestsCanInviteOthers: undefined }],
    ["guests able to see each other (default)", { guestsCanSeeOtherGuests: undefined }],
    ["guests able to modify", { guestsCanModify: true }],
    ["anyone able to add themselves", { anyoneCanAddSelf: true }],
    ["a transparent event", { transparency: "transparent" }],
    ["a private copy", { privateCopy: true }],
    ["a locked copy", { locked: true }],
    ["omitted attendees", { attendeesOmitted: true }],
    ["custom reminders", { reminders: { useDefault: false, overrides: [{ method: "email", minutes: 10 }] } }],
    ["no reminders", { reminders: { useDefault: false } }],
    ["a different digest", { extendedProperties: { private: { signloop: "0".repeat(64) } } }],
    ["an extra private property", { extendedProperties: { private: { signloop: DIGEST, other: "1" } } }],
    ["a shared property", { extendedProperties: { private: { signloop: DIGEST }, shared: { signloop: DIGEST } } }],
    ["no extended properties", { extendedProperties: undefined }],
    ["no organizer", { organizer: undefined }],
    ["an organizer that is not this calendar", { organizer: { email: "owner@example.com" } }],
    ["another organizer", { organizer: { email: "someone@example.com", self: true } }],
    ["no attendees", { attendees: undefined }],
    ["a missing attendee", { attendees: [organizerAttendee, other("alex@example.org")] }],
    ["an extra attendee", { attendees: [other("alex@example.org"), other("sam@example.net"), other("eve@example.com")] }],
    ["a duplicated attendee", { attendees: [other("alex@example.org"), other("alex@example.org"), other("sam@example.net")] }],
    ["an optional attendee", { attendees: [{ ...other("alex@example.org"), optional: true }, other("sam@example.net")] }],
    ["a resource attendee", { attendees: [{ ...other("alex@example.org"), resource: true }, other("sam@example.net")] }],
    ["extra guests", { attendees: [{ ...other("alex@example.org"), additionalGuests: 2 }, other("sam@example.net")] }],
    ["an unknown attendee operation", { attendees: [{ ...other("alex@example.org"), asyncOperation: "failed" }, other("sam@example.net")] }],
    ["a guest marked organizer", { attendees: [{ ...other("alex@example.org"), organizer: true }, other("sam@example.net")] }],
    ["the organizer not marked organizer", { attendees: [{ email: "owner@example.com", self: true }, other("alex@example.org"), other("sam@example.net")] }],
    ["the organizer listed twice", { attendees: [organizerAttendee, organizerAttendee, other("alex@example.org"), other("sam@example.net")] }],
  ])("rejects %s", async (_, overrides) => {
    answer = () => json(200, googleEvent(overrides));
    await expect(readCalendarEvent(context(), OPERATION, INVITE)).resolves.toBe(false);
  });

  it("rejects an event that matches a different invitation or operation", async () => {
    answer = () => json(200, googleEvent());
    await expect(
      readCalendarEvent(context(), OPERATION, { ...INVITE, attendees: ["alex@example.org"] }),
    ).resolves.toBe(false);
    await expect(
      readCalendarEvent(context(), OPERATION, { ...INVITE, end: "2027-01-05T11:00:00+03:00" }),
    ).resolves.toBe(false);
    answer = () => json(200, googleEvent({ id: "sl3f2504e04f8941d39a0c0305e82c3302" }));
    await expect(
      readCalendarEvent(context(), "3f2504e0-4f89-41d3-9a0c-0305e82c3302", INVITE),
    ).resolves.toBe(false);
  });

  it("is false when the event is missing, Google fails or the answer is unusable", async () => {
    for (const make of [
      () => googleError(404, "notFound"),
      () => googleError(410, "deleted"),
      () => googleError(401, "authError"),
      () => googleError(500, "backendError"),
      () => new Response(null, { status: 302, headers: { location: "https://example.com/" } }),
      () => new Response("{", { status: 200, headers: { "content-type": "application/json" } }),
      () => new Response(JSON.stringify(googleEvent()), { status: 200, headers: { "content-type": "text/plain" } }),
      () => json(200, [googleEvent()]),
      () => streamed(GOOGLE_CALENDAR_LIMITS.responseBytes + 4096),
      () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      answer = make;
      await expect(readCalendarEvent(context(), OPERATION, INVITE)).resolves.toBe(false);
    }
    expect(calls).toHaveLength(10);
  });

  it("only reads back for a sending account and a valid invitation", async () => {
    answer = () => json(200, googleEvent());
    await expect(
      readCalendarEvent(context({ account: { ...ACCOUNT, send: false } }), OPERATION, INVITE),
    ).resolves.toBe(false);
    await expect(
      readCalendarEvent(context({ account: { ...ACCOUNT, email: "someone@example.com" } }), OPERATION, INVITE),
    ).resolves.toBe(false);
    expect(calls).toHaveLength(1);
    await expect(readCalendarEvent(context(), "nope", INVITE)).resolves.toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("is false at its deadline", async () => {
    vi.useFakeTimers();
    answer = hang;
    const pending = readCalendarEvent(context(), OPERATION, INVITE);
    await vi.advanceTimersByTimeAsync(GOOGLE_CALENDAR_LIMITS.readMs);
    await expect(pending).resolves.toBe(false);
    expect(calls).toHaveLength(1);
  });
});
