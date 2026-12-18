import { describe, expect, it } from "vitest";
import { EMPTY_USAGE } from "../budget";
import { canonicalDigest } from "../store";
import { initialWork, type RunAction, type RunRow } from "../types";
import { calendarAnswer, chosenSlot } from "./result";
import type { CalendarMode, CalendarWindow } from "./types";

// The application writes the calendar answer from saved evidence. Its local
// "When" line lets the owner check the slot where no approval card shows it.
const ACCOUNT = { id: "0f8e6c52-4d1b-4f3e-9a51-2a7d9a3c1b10", email: "owner@example.com", send: false };
const WINDOW: CalendarWindow = { start: "2026-12-29T10:00:00+03:00", end: "2026-12-29T10:30:00+03:00", timeZone: "Europe/Istanbul" };

function run(text: string, mode: CalendarMode, window = WINDOW, guests = mode === "availability" ? [] : ["alice@example.com"]) {
  return {
    id: "run", userId: "user", goalVersion: 1, runtimeVersion: 3,
    input: { text, files: [], budgetMinutes: 30, calendar: { account: ACCOUNT, mode, window, guests } },
    work: initialWork(), usage: { ...EMPTY_USAGE }, asOf: new Date("2026-12-15T08:00:00.000Z"),
  } as unknown as RunRow;
}

function action(id: string, tool: string, effect: RunAction["effect"], input: unknown, result: unknown, batch: number): RunAction {
  return { id, callId: id, tool, effect, input, result, receipt: null, batch, ordinal: 0, goalVersion: 1,
    state: "succeeded", digest: canonicalDigest([tool, input]) };
}

const lookup = (window: CalendarWindow, free: boolean, input: unknown = {}) =>
  action("a1d5c3b2-0000-4000-8000-000000000001", "calendar_free_busy", "read", input, { accountId: ACCOUNT.id, window, free }, 1);
const text = { title: "Design review", description: "Review the revised layout." };
const draftOf = (window: CalendarWindow, input: Record<string, unknown> = text, invitation: Record<string, unknown> = { ...window, ...text, attendees: ["alice@example.com"] }) => {
  const id = "a1d5c3b2-0000-4000-8000-000000000003";
  return action(id, "draft_invitation", "draft", input, { draftId: id, readId: null, invitation }, 1);
};

describe("calendarAnswer", () => {
  it("adds the local day and times to an availability answer and keeps every other line", () => {
    const row = run("Am I free?", "availability");
    const answer = calendarAnswer(row, [lookup(WINDOW, true)]);
    expect(answer).toBe([
      "**Free when checked.**",
      "Primary calendar · `owner@example.com`",
      "When · Tuesday 29 December 2026, 10:00 to 10:30 (Europe/Istanbul)",
      "From 2026-12-29T10:00:00+03:00",
      "To 2026-12-29T10:30:00+03:00",
      "Time zone Europe/Istanbul",
      "Only your calendar was checked. No invitations were sent.",
    ].join("\n\n"));
    expect(calendarAnswer(row, [lookup(WINDOW, false)])).toMatch(/^\*\*Busy when checked\.\*\*/);
    expect(calendarAnswer(row, [lookup(WINDOW, true)])).toBe(answer);
  });

  // Availability has no approval step, so a lookup that isn't of the task's own
  // window, or that took input, publishes nothing rather than "Free" for another time.
  it.each([
    ["another start", { ...WINDOW, start: "2026-12-29T09:30:00+03:00" }, {}],
    ["another zone", { ...WINDOW, timeZone: "Asia/Istanbul" }, {}],
    ["the same instants in UTC", { start: "2026-12-29T07:00:00Z", end: "2026-12-29T07:30:00Z", timeZone: "Europe/Istanbul" }, {}],
    ["a window as its input", WINDOW, WINDOW],
  ])("publishes no availability answer for a lookup of %s", (_, window, input) => {
    expect(calendarAnswer(run("Am I free?", "availability"), [lookup(window, true, input)])).toBeNull();
  });

  it("answers for the bound window whatever time the request names", () => {
    const row = run("Am I free on 2027-01-05 at 16:30 America/New_York?", "availability");
    expect(calendarAnswer(row, [lookup(WINDOW, true)])).toMatch(/When · Tuesday 29 December 2026, 10:00 to 10:30 \(Europe\/Istanbul\)/);
    expect(calendarAnswer(row, [lookup({ start: "2027-01-05T16:30:00-05:00", end: "2027-01-05T17:00:00-05:00", timeZone: "America/New_York" }, true)])).toBeNull();
  });

  it("answers with the private draft for good once an instruction vetoed the send", () => {
    const row = run("Design review. Don't send it yet.", "invite");
    for (const amendments of [[], ["Send it."], ["Please send the invitation now."]]) {
      row.work.amendments = amendments;
      expect(calendarAnswer(row, [draftOf(WINDOW)])).toMatch(/^\*\*Private draft\.\*\* This invitation is saved in SignLoop\. No event was created or sent\./);
    }
  });

  it("writes the exact private draft", () => {
    expect(calendarAnswer(run("Design review. Review the revised layout.", "draft"), [draftOf(WINDOW)])).toBe([
      "**Private draft.** This invitation is saved in SignLoop. No event was created or sent.",
      "Primary calendar · `owner@example.com`",
      "When · Tuesday 29 December 2026, 10:00 to 10:30 (Europe/Istanbul)",
      "From 2026-12-29T10:00:00+03:00",
      "To 2026-12-29T10:30:00+03:00",
      "Time zone Europe/Istanbul",
      "Guests · `alice@example.com`",
      "```text\nDesign review\n\nReview the revised layout.\n```",
    ].join("\n\n"));
  });

  // The saved invitation must be what the draft's own title and description
  // compose with the task's window and guests.
  it.each([
    ["another guest", text, { ...WINDOW, ...text, attendees: ["bob@example.org"] }],
    ["another title", text, { ...WINDOW, ...text, title: "Other", attendees: ["alice@example.com"] }],
    ["another window", text, { ...WINDOW, start: "2026-12-29T09:30:00+03:00", ...text, attendees: ["alice@example.com"] }],
    ["input with a window", { ...WINDOW, ...text }, { ...WINDOW, ...text, attendees: ["alice@example.com"] }],
    ["a title with a link", { ...text, title: "See https://example.com" }, { ...WINDOW, ...text, title: "See https://example.com", attendees: ["alice@example.com"] }],
  ])("publishes no draft answer for a saved invitation with %s", (_, input, invitation) => {
    expect(calendarAnswer(run("Design review.", "draft"), [draftOf(WINDOW, input, invitation)])).toBeNull();
  });

  it("names both days if a window ever ends on another day", () => {
    const window = { start: "2026-12-31T23:30:00+03:00", end: "2027-01-01T00:30:00+03:00", timeZone: "Europe/Istanbul" };
    const answer = calendarAnswer(run("Year-end review.", "draft", window), [draftOf(window)]);
    expect(answer).toContain("When · Thursday 31 December 2026, 23:30 to Friday 1 January 2027, 00:30 (Europe/Istanbul)");
  });
});

describe("addresses in the answer", () => {
  // Markdown would read "www.admin@…" as a web link and "o'brien@…" as a link to "brien@…".
  it("quotes guest and organizer addresses as literal code", () => {
    const guests = ["o'brien@example.org", "www.admin@example.com"];
    const row = run("Design review.", "draft", WINDOW, guests);
    const answer = calendarAnswer(row, [draftOf(WINDOW, text, { ...WINDOW, ...text, attendees: guests })])!;
    expect(answer).toContain("Guests · `o'brien@example.org`, `www.admin@example.com`");
    expect(answer).toContain("Primary calendar · `owner@example.com`");
  });
});

describe("chosenSlot", () => {
  it("states the owner's window and guests in one line", () => {
    expect(chosenSlot({ window: WINDOW, guests: ["alice@example.com", "bob@example.org"] }))
      .toBe("Tuesday 29 December 2026, 10:00 to 10:30 (Europe/Istanbul), from 2026-12-29T10:00:00+03:00 to 2026-12-29T10:30:00+03:00; guests: alice@example.com, bob@example.org");
    expect(chosenSlot({ window: WINDOW, guests: [] })).toMatch(/; no guests$/);
  });
});
