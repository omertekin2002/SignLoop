import { describe, expect, it } from "vitest";
import {
  canonicalTimeZone,
  parseGuests,
  resolveCalendar,
  type CalendarSlot,
} from "./slot";

const now = new Date("2026-12-15T08:00:00.000Z");
const slot = (overrides: Partial<CalendarSlot> = {}): CalendarSlot => ({
  date: "2026-12-29",
  start: "10:00",
  end: "10:30",
  timeZone: "Europe/Istanbul",
  ...overrides,
});
const problem = (result: ReturnType<typeof resolveCalendar>) =>
  result.ok ? null : [result.field, result.problem];

describe("resolveCalendar", () => {
  it("binds the exact local window with the zone's offset and a sorted, lowercase guest list", () => {
    expect(
      resolveCalendar("invite", slot(), ["Bob@Example.org", "alice@example.com"], { now, ownEmail: "owner@example.com" }),
    ).toEqual({
      ok: true,
      window: { start: "2026-12-29T10:00:00+03:00", end: "2026-12-29T10:30:00+03:00", timeZone: "Europe/Istanbul" },
      guests: ["alice@example.com", "bob@example.org"],
    });
    expect(resolveCalendar("availability", slot({ timeZone: "UTC" }), [], { now })).toEqual({
      ok: true,
      window: { start: "2026-12-29T10:00:00+00:00", end: "2026-12-29T10:30:00+00:00", timeZone: "UTC" },
      guests: [],
    });
    // A zone typed in another case is stored under its canonical name.
    expect(resolveCalendar("availability", slot({ timeZone: "europe/istanbul" }), [], { now })).toMatchObject({
      ok: true,
      window: { timeZone: "Europe/Istanbul" },
    });
  });

  it("refuses a local time the clocks skip or repeat instead of guessing", () => {
    expect(problem(resolveCalendar("availability", slot({ date: "2027-03-14", start: "02:30", end: "03:30", timeZone: "America/New_York" }), [], { now })))
      .toEqual(["start", "2027-03-14 02:30 doesn't exist in America/New_York because the clocks change. Choose another time."]);
    expect(problem(resolveCalendar("availability", slot({ date: "2027-11-07", start: "01:30", end: "02:30", timeZone: "America/New_York" }), [], { now })))
      .toEqual(["start", "2027-11-07 01:30 happens twice in America/New_York because the clocks change. Choose another time."]);
    expect(problem(resolveCalendar("availability", slot({ date: "2027-11-07", start: "00:30", end: "01:15", timeZone: "America/New_York" }), [], { now })))
      .toEqual(["end", "2027-11-07 01:15 happens twice in America/New_York because the clocks change. Choose another time."]);
  });

  it("allows a slot whose real length fits although its wall-clock span doesn't", () => {
    // Spring forward: 00:00 to 09:00 on the clock is 8 real hours.
    expect(resolveCalendar("availability", slot({ date: "2027-03-14", start: "00:00", end: "09:00", timeZone: "America/New_York" }), [], { now }))
      .toMatchObject({ ok: true, window: { start: "2027-03-14T00:00:00-05:00", end: "2027-03-14T09:00:00-04:00" } });
    // Fall back: 00:00 to 07:45 on the clock is 8 hours 45 minutes.
    expect(problem(resolveCalendar("availability", slot({ date: "2027-11-07", start: "00:00", end: "07:45", timeZone: "America/New_York" }), [], { now })))
      .toEqual(["end", "The meeting can last at most 8 hours."]);
  });

  it("answers a year typed digit by digit with a problem, never an exception", () => {
    for (const date of ["0002-05-12", "0202-05-12", "2026-05-12", "9999-12-31"])
      expect(() => resolveCalendar("availability", slot({ date }), [], { now })).not.toThrow();
    expect(problem(resolveCalendar("availability", slot({ date: "0202-05-12" }), [], { now })))
      .toEqual(["start", "Choose a start time in the future."]);
    expect(problem(resolveCalendar("availability", slot({ date: "9999-12-31" }), [], { now })))
      .toEqual(["date", "Choose a date within the next year."]);
  });

  it("measures a slot across a clock change by its real length", () => {
    expect(resolveCalendar("availability", slot({ date: "2027-03-14", start: "01:00", end: "03:30", timeZone: "America/New_York" }), [], { now }))
      .toEqual({
        ok: true,
        window: { start: "2027-03-14T01:00:00-05:00", end: "2027-03-14T03:30:00-04:00", timeZone: "America/New_York" },
        guests: [],
      });
  });

  it.each([
    [{ date: "" }, "date", "Choose the meeting date."],
    [{ date: "2027-02-30" }, "date", "Choose a real date, written YYYY-MM-DD."],
    [{ date: "29/12/2026" }, "date", "Choose a real date, written YYYY-MM-DD."],
    [{ start: "" }, "start", "Choose a start time."],
    [{ start: "9:00" }, "start", "Write the start time as 24-hour HH:MM."],
    [{ start: "10:00 pm" }, "start", "Write the start time as 24-hour HH:MM."],
    [{ end: "" }, "end", "Choose an end time."],
    [{ end: "24:00" }, "end", "Write the end time as 24-hour HH:MM."],
    [{ end: "10:00" }, "end", "The end time must be after the start time, on the same day."],
    [{ start: "23:30", end: "00:30" }, "end", "The end time must be after the start time, on the same day."],
    [{ end: "10:04" }, "end", "The meeting must last at least 5 minutes."],
    [{ start: "08:00", end: "16:01" }, "end", "The meeting can last at most 8 hours."],
    [{ timeZone: "" }, "timeZone", "Choose a time zone."],
    [{ timeZone: "Mars/Olympus_Mons" }, "timeZone", "Choose a time zone from the list."],
    [{ timeZone: "Europe/Istanbul; DROP" }, "timeZone", "Choose a time zone from the list."],
    [{ date: "2026-12-15", start: "10:00", end: "10:30" }, "start", "Choose a start time in the future."],
    [{ date: "2027-12-17" }, "date", "Choose a date within the next year."],
  ] as const)("refuses %o in %s", (overrides, field, message) => {
    expect(problem(resolveCalendar("availability", slot(overrides), [], { now }))).toEqual([field, message]);
  });

  it("takes no guests for availability and 1 to 5 valid guests, never the organizer, otherwise", () => {
    expect(problem(resolveCalendar("availability", slot(), ["a@example.com"], { now })))
      .toEqual(["guests", "Checking availability takes no guests."]);
    for (const mode of ["draft", "invite"] as const) {
      expect(problem(resolveCalendar(mode, slot(), [], { now }))).toEqual(["guests", "Add at least one guest's email address."]);
      expect(problem(resolveCalendar(mode, slot(), ["a@example.com", "b@example.com", "c@example.com", "d@example.com", "e@example.com", "f@example.com"], { now })))
        .toEqual(["guests", "An invitation can have at most 5 guests."]);
      for (const address of ["alice", "alice@", "@example.com", "alice@example", "al ice@example.com", "a<b@example.com", "x@exa_mple.com"])
        expect(problem(resolveCalendar(mode, slot(), [address], { now }))).toEqual(["guests", `${address.toLowerCase()} isn't a valid email address.`]);
      expect(problem(resolveCalendar(mode, slot(), ["Owner@Example.com"], { now, ownEmail: "owner@example.com" })))
        .toEqual(["guests", "owner@example.com is your connected account, the organizer. List only the guests."]);
    }
    // Repeats count once toward the limit.
    expect(resolveCalendar("draft", slot(), ["a@example.com", "A@example.com", "b@example.com", "c@example.com", "d@example.com", "e@example.com"], { now }))
      .toMatchObject({ ok: true, guests: ["a@example.com", "b@example.com", "c@example.com", "d@example.com", "e@example.com"] });
  });

  it("checks the slot before the guests, so the composer shows one problem at a time", () => {
    expect(problem(resolveCalendar("draft", slot({ end: "" }), [], { now }))).toEqual(["end", "Choose an end time."]);
  });
});

describe("parseGuests", () => {
  it("splits on commas, semicolons and whitespace, lowercases and drops repeats in order", () => {
    expect(parseGuests(" Alice@Example.com, bob@example.org;\ncarol@example.net  alice@example.com ")).toEqual([
      "alice@example.com",
      "bob@example.org",
      "carol@example.net",
    ]);
    expect(parseGuests(" , ; ")).toEqual([]);
  });
});

describe("canonicalTimeZone", () => {
  it("accepts IANA zones and UTC, and refuses anything else", () => {
    expect(canonicalTimeZone("UTC")).toBe("UTC");
    expect(canonicalTimeZone("Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(canonicalTimeZone("Not/A_Zone")).toBeNull();
    expect(canonicalTimeZone("")).toBeNull();
    expect(canonicalTimeZone("x".repeat(65))).toBeNull();
  });
});
