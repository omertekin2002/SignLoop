import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalTimeZone,
  type CalendarSlot,
} from "@/lib/chat-runs/calendar/slot";
import type {
  CalendarAccount,
  CalendarMode,
  CalendarSelection,
} from "@/lib/chat-runs/calendar/types";

const { composer, thread } = vi.hoisted(() => ({
  composer: { attachments: [] as { type: string }[] },
  thread: { isRunning: false },
}));
// The composer runtime's state: a thread, idle unless a test says otherwise, with an empty draft.
vi.mock("@assistant-ui/react", () => ({
  useAuiState: (
    select: (state: {
      thread: { isRunning: boolean };
      composer: { text: string; attachments: { type: string }[] };
    }) => unknown,
  ) =>
    select({
      thread: { isRunning: thread.isRunning },
      composer: { text: "", attachments: composer.attachments },
    }),
}));

import {
  CalendarChoice,
  TaskChoiceSelect,
  calendarField,
  type CalendarRefusal,
} from "@/components/chat-task-choice";

const account: CalendarAccount = {
  id: "2b4d6f8a-0c2e-4b5d-8f1a-3c5e7a9b1d4f",
  email: "owner@studio.test",
  send: true,
};
const slot: CalendarSlot = {
  date: "2026-12-29",
  start: "10:00",
  end: "10:30",
  timeZone: "Europe/Istanbul",
};
const selection = (
  mode: CalendarMode,
  patch: Partial<CalendarSelection> = {},
): CalendarSelection => ({
  accountId: account.id,
  mode,
  slot,
  guests: mode === "availability" ? [] : ["guest@example.org"],
  ...patch,
});
// The browser's own zone, which a new choice starts with.
const localZone =
  canonicalTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? "UTC";

afterEach(() => {
  composer.attachments = [];
  thread.isRunning = false;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The part of chat-panel's composer form these controls share, with its rule for showing the
 * calendar choice: while one is selected, or while the account is connected. */
function Composer({
  current,
  initial,
  refused,
  onChange,
  onRefusedShown,
}: {
  current?: CalendarAccount;
  initial?: CalendarSelection;
  refused?: CalendarRefusal;
  onChange?: (choice?: CalendarSelection) => void;
  onRefusedShown?: () => void;
}) {
  const [calendar, setCalendar] = useState<CalendarSelection | undefined>(
    initial,
  );
  // As chat-panel does: a refused send sets the refusal, and the choice clears it once shown.
  const [refusal, setRefusal] = useState(refused);
  const [lastRefused, setLastRefused] = useState(refused);
  if (refused !== lastRefused) {
    setLastRefused(refused);
    setRefusal(refused);
  }
  return (
    <form>
      {(calendar || current) && (
        <CalendarChoice
          account={current}
          value={calendar}
          change={(choice) => {
            onChange?.(choice);
            setCalendar(choice);
          }}
          disabled={false}
          refused={refusal}
          onRefusedShown={() => {
            onRefusedShown?.();
            setRefusal(undefined);
          }}
        />
      )}
      <textarea aria-label="Chat message" />
      <TaskChoiceSelect
        access={{ automatic: true, calendar: current }}
        value={30}
        change={() => {}}
      />
    </form>
  );
}

const picker = () => screen.getByRole("combobox", { name: "Google Calendar" });
const field = (name: string) => screen.getByLabelText(name, { exact: true });
const invalid = () =>
  Array.from(document.querySelectorAll("[aria-invalid]")).map(
    (element) => element.id && document.querySelector(`label[for="${element.id}"]`)?.textContent,
  );
/** Types a date or time the way a browser's own picker commits it: the whole value at once. */
const pick = (name: string, value: string) =>
  fireEvent.change(field(name), { target: { value } });

async function clearByKeyboard() {
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Your calendar connection has changed.",
  );
  screen.getByRole("button", { name: "Clear calendar" }).focus();
  await userEvent.setup({ delay: null }).keyboard("{Enter}");
  expect(
    screen.queryByRole("button", { name: "Clear calendar" }),
  ).not.toBeInTheDocument();
}

const replacement: CalendarAccount = {
  ...account,
  id: "e4f6a8c0-2b4d-4f6a-9c1e-3a5c7e9b1d2f",
};
const modes = ["Off for this task", "Check availability", "Private draft"];

describe("clearing a calendar choice whose connection changed", () => {
  it.each<[string, CalendarAccount, CalendarMode, string[]]>([
    [
      "another account replaced it",
      replacement,
      "draft",
      [...modes, "Invite after approval"],
    ],
    [
      "the account can no longer send",
      { ...account, send: false },
      "invite",
      modes,
    ],
  ])(
    "moves focus to the calendar picker when %s",
    async (_, current, mode, offered) => {
      render(<Composer current={current} initial={selection(mode)} />);
      // The fields leave with the selection they belong to.
      expect(screen.queryByLabelText("Date")).not.toBeInTheDocument();
      await clearByKeyboard();
      expect(picker()).toHaveFocus();
      expect(picker()).toHaveValue("");
      expect(
        within(picker())
          .getAllByRole("option")
          .map((option) => option.textContent),
      ).toEqual(offered);
      expect(screen.queryByLabelText("Date")).not.toBeInTheDocument();
    },
  );

  it("moves focus to the reply mode once calendar access is gone", async () => {
    render(<Composer initial={selection("invite")} />);
    await clearByKeyboard();
    expect(
      screen.queryByRole("combobox", { name: "Google Calendar" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Reply mode" })).toHaveFocus();
  });

  it("moves focus to the message when the reply mode is unavailable too", async () => {
    // An image both hides the calendar picker and limits the reply mode to a quick reply.
    composer.attachments = [{ type: "image" }];
    render(
      <Composer current={replacement} initial={selection("availability")} />,
    );
    expect(screen.getByRole("combobox", { name: "Reply mode" })).toBeDisabled();
    await clearByKeyboard();
    expect(
      screen.queryByRole("combobox", { name: "Google Calendar" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveFocus();
  });
});

describe("the calendar fields", () => {
  // Fixed so a slot's place in the future doesn't depend on when the test runs.
  beforeEach(() => {
    vi.setSystemTime(new Date("2026-12-15T08:00:00.000Z"));
  });

  it("takes the slot and guests from labelled fields and reports the whole selection on every change", async () => {
    const changes: (CalendarSelection | undefined)[] = [];
    render(<Composer current={account} onChange={(choice) => changes.push(choice)} />);
    // Connecting the account opts nothing in: no fields until a mode is chosen.
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    await userEvent.setup({ delay: null }).selectOptions(picker(), "invite");
    expect(changes).toEqual([
      {
        accountId: account.id,
        mode: "invite",
        slot: { date: "", start: "", end: "", timeZone: localZone },
        guests: [],
      },
    ]);

    const group = screen.getByRole("group", { name: "Meeting time and guests" });
    // chat-panel lets the chat column scroll while this marker is present, so a phone can reach Send.
    expect(group).toHaveAttribute("data-calendar-fields");
    expect(
      within(group)
        .getAllByText(/./, { selector: "label" })
        .map((label) => label.textContent),
    ).toEqual(["Date", "Start", "End", "Time zone", "Guests"]);
    expect(field("Date")).toHaveAttribute("type", "date");
    expect(field("Start")).toHaveAttribute("type", "time");
    expect(field("End")).toHaveAttribute("type", "time");
    expect(field("Time zone").tagName).toBe("SELECT");
    expect(field("Time zone")).toHaveValue(localZone);
    expect(field("Guests")).toHaveAttribute("type", "text");
    expect(field("Guests")).toHaveAttribute("inputmode", "email");
    for (const name of ["Date", "Start", "End", "Guests"])
      expect(field(name)).toBeRequired();

    pick("Date", "2026-12-29");
    pick("Start", "10:00");
    pick("End", "10:30");
    await userEvent.setup({ delay: null }).selectOptions(field("Time zone"), "Europe/Istanbul");
    expect(changes.map((choice) => choice!.slot)).toEqual([
      { date: "", start: "", end: "", timeZone: localZone },
      { date: "2026-12-29", start: "", end: "", timeZone: localZone },
      { date: "2026-12-29", start: "10:00", end: "", timeZone: localZone },
      { date: "2026-12-29", start: "10:00", end: "10:30", timeZone: localZone },
      slot,
    ]);
    const typing = changes.length;
    await userEvent.setup({ delay: null }).type(
      field("Guests"),
      "Bob@Example.org; alice@example.com alice@example.com",
    );
    // The field keeps what was typed and shows how it was read.
    expect(field("Guests")).toHaveValue(
      "Bob@Example.org; alice@example.com alice@example.com",
    );
    expect(
      screen.getByText(/^Up to 5 email addresses/).textContent,
    ).toBe(
      "Up to 5 email addresses, separated by commas or spaces. Read as 2 guests: bob@example.org, alice@example.com",
    );
    expect(changes.at(-1)).toEqual({
      accountId: account.id,
      mode: "invite",
      slot,
      guests: ["bob@example.org", "alice@example.com"],
    });
    // Each change carries the whole selection. A keystroke that reads the same, such as a
    // separator, reports nothing, and a repeated address counts once.
    for (const choice of changes)
      expect(Object.keys(choice!).sort()).toEqual([
        "accountId",
        "guests",
        "mode",
        "slot",
      ]);
    const read = changes.slice(typing - 1).map((choice) => choice!.guests.join(" "));
    expect(read.every((guests, index) => index === 0 || guests !== read[index - 1])).toBe(true);
    expect(read).toContain("bob@example.org alice@example.com");
    expect(read).not.toContain("bob@example.org alice@example.com alice@example.com");
    // A slot that resolves shows no problem.
    expect(invalid()).toEqual([]);
  });

  it("lists every zone the browser knows and UTC, once each and sorted", async () => {
    render(<Composer current={account} />);
    await userEvent.setup({ delay: null }).selectOptions(picker(), "availability");
    const zones = within(field("Time zone"))
      .getAllByRole("option")
      .map((option) => (option as HTMLOptionElement).value);
    expect(zones).toEqual([...zones].sort());
    expect(new Set(zones).size).toBe(zones.length);
    expect(zones).toEqual(
      expect.arrayContaining(["UTC", "Europe/Istanbul", "America/New_York", localZone]),
    );
    expect(zones).toEqual(
      [...new Set([...Intl.supportedValuesOf("timeZone"), "UTC", localZone])].sort(),
    );
  });

  it("starts in UTC when the browser's own zone can't be named", async () => {
    const changes: (CalendarSelection | undefined)[] = [];
    render(<Composer current={account} onChange={(choice) => changes.push(choice)} />);
    // Only the browser's own zone is unknown; checking the slot reads the real zones.
    const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementationOnce(
      function (this: Intl.DateTimeFormat) {
        return { ...resolvedOptions.call(this), timeZone: "Mars/Olympus_Mons" };
      },
    );
    await userEvent.setup({ delay: null }).selectOptions(picker(), "draft");
    expect(changes.at(-1)?.slot.timeZone).toBe("UTC");
    expect(field("Time zone")).toHaveValue("UTC");
  });

  it("keeps the slot across modes, shares guests between a draft and an invitation, and takes none for availability", async () => {
    const changes: (CalendarSelection | undefined)[] = [];
    render(<Composer current={account} onChange={(choice) => changes.push(choice)} />);
    await userEvent.setup({ delay: null }).selectOptions(picker(), "availability");
    expect(screen.getByRole("group", { name: "Time to check" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Guests")).not.toBeInTheDocument();
    pick("Date", "2026-12-29");
    await userEvent.setup({ delay: null }).selectOptions(field("Time zone"), "UTC");

    await userEvent.setup({ delay: null }).selectOptions(picker(), "draft");
    expect(changes.at(-1)).toMatchObject({
      mode: "draft",
      slot: { date: "2026-12-29", timeZone: "UTC" },
      guests: [],
    });
    expect(field("Date")).toHaveValue("2026-12-29");
    expect(field("Guests")).toHaveValue("");
    await userEvent.setup({ delay: null }).type(field("Guests"), "guest@example.org,");

    await userEvent.setup({ delay: null }).selectOptions(picker(), "invite");
    expect(changes.at(-1)).toMatchObject({ mode: "invite", guests: ["guest@example.org"] });
    expect(field("Guests")).toHaveValue("guest@example.org,");

    await userEvent.setup({ delay: null }).selectOptions(picker(), "availability");
    expect(changes.at(-1)).toMatchObject({
      mode: "availability",
      slot: { date: "2026-12-29", timeZone: "UTC" },
      guests: [],
    });
    expect(screen.queryByLabelText("Guests")).not.toBeInTheDocument();

    await userEvent.setup({ delay: null }).selectOptions(picker(), "");
    expect(changes.at(-1)).toBeUndefined();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(document.querySelector("[data-calendar-fields]")).toBeNull();
    // A new choice starts over, whatever the last one held.
    await userEvent.setup({ delay: null }).selectOptions(picker(), "draft");
    expect(changes.at(-1)).toEqual({
      accountId: account.id,
      mode: "draft",
      slot: { date: "", start: "", end: "", timeZone: localZone },
      guests: [],
    });
    expect(field("Date")).toHaveValue("");
  });

  it("shows only the first problem, on its field, once that field was changed or left", async () => {
    render(<Composer current={account} />);
    await userEvent.setup({ delay: null }).selectOptions(picker(), "draft");
    // Nothing is flagged before the owner has touched a field.
    expect(invalid()).toEqual([]);
    await userEvent.setup({ delay: null }).selectOptions(field("Time zone"), "UTC");
    pick("Date", "2026-12-14");
    // The first problem is the start time, which the owner hasn't reached yet.
    expect(invalid()).toEqual([]);

    pick("Start", "10:00");
    pick("End", "09:30");
    expect(invalid()).toEqual(["End"]);
    const end = field("End");
    expect(end).toHaveAttribute("aria-invalid", "true");
    expect(end).toHaveAccessibleDescription(
      "The end time must be after the start time, on the same day.",
    );
    const endProblem = document.getElementById(end.getAttribute("aria-describedby")!)!;
    expect(endProblem).toHaveAttribute("aria-live", "polite");

    pick("End", "10:30");
    // 2026-12-14 10:00 UTC has passed. The same region now holds nothing, and stays to announce
    // the next problem on its field.
    expect(invalid()).toEqual(["Start"]);
    expect(field("Start")).toHaveAccessibleDescription(
      "Choose a start time in the future.",
    );
    expect(end).not.toHaveAttribute("aria-invalid");
    expect(end).not.toHaveAttribute("aria-describedby");
    expect(endProblem).toBeInTheDocument();
    expect(endProblem).toBeEmptyDOMElement();

    pick("Date", "2026-12-29");
    // The guests are next, but the owner hasn't been there.
    expect(invalid()).toEqual([]);

    await userEvent.setup({ delay: null }).type(field("Guests"), "Owner@Studio.test");
    expect(invalid()).toEqual([]);
    await userEvent.setup({ delay: null }).tab();
    expect(invalid()).toEqual(["Guests"]);
    expect(field("Guests")).toHaveAccessibleDescription(
      "owner@studio.test is your connected account, the organizer. List only the guests. Up to 5 email addresses, separated by commas or spaces. Read as 1 guest: owner@studio.test",
    );

    await userEvent.setup({ delay: null }).clear(field("Guests"));
    await userEvent.setup({ delay: null }).type(
      field("Guests"),
      "a@example.com b@example.com c@example.com d@example.com e@example.com f@example.com",
    );
    expect(field("Guests")).toHaveAccessibleDescription(
      expect.stringMatching(/^An invitation can have at most 5 guests\. /),
    );

    await userEvent.setup({ delay: null }).clear(field("Guests"));
    await userEvent.setup({ delay: null }).type(field("Guests"), "guest@example.org");
    expect(invalid()).toEqual([]);
    expect(field("Guests")).toHaveAccessibleDescription(
      "Up to 5 email addresses, separated by commas or spaces. Read as 1 guest: guest@example.org",
    );
  });

  it("flags a field the owner left empty", async () => {
    render(<Composer current={account} />);
    await userEvent.setup({ delay: null }).selectOptions(picker(), "availability");
    await userEvent.setup({ delay: null }).tab();
    expect(field("Date")).toHaveFocus();
    await userEvent.setup({ delay: null }).tab();
    expect(field("Start")).toHaveFocus();
    expect(invalid()).toEqual(["Date"]);
    expect(field("Date")).toHaveAccessibleDescription("Choose the meeting date.");
  });

  it("refreshes the clock on a timer, so a start time that passes shows its problem", () => {
    vi.useFakeTimers({ now: new Date("2026-12-15T09:59:00.000Z") });
    render(
      <Composer
        current={account}
        initial={selection("draft", {
          slot: { date: "2026-12-15", start: "10:00", end: "10:30", timeZone: "UTC" },
        })}
      />,
    );
    fireEvent.blur(field("Start"));
    act(() => vi.advanceTimersByTime(30_000));
    expect(invalid()).toEqual([]);
    act(() => vi.advanceTimersByTime(60_000));
    expect(invalid()).toEqual(["Start"]);
    expect(field("Start")).toHaveAccessibleDescription(
      "Choose a start time in the future.",
    );
  });

  it("shows a refused send's problem, then moves focus to its field once the composer is free", () => {
    const shown = vi.fn();
    const endRefused: CalendarRefusal = { field: "end", problem: "Choose an end time." };
    thread.isRunning = true;
    const view = render(
      <Composer
        current={account}
        initial={selection("invite", { slot: { ...slot, end: "" } })}
        refused={endRefused}
        onRefusedShown={shown}
      />,
    );
    // While the refused message is still running, the fields are disabled and keep no focus.
    expect(screen.getByRole("group", { name: "Meeting time and guests" })).toBeDisabled();
    expect(invalid()).toEqual(["End"]);
    expect(field("End")).toHaveAccessibleDescription("Choose an end time.");
    expect(field("End")).not.toHaveFocus();
    expect(shown).not.toHaveBeenCalled();

    thread.isRunning = false;
    view.rerender(
      <Composer
        current={account}
        initial={selection("invite", { slot: { ...slot, end: "" } })}
        refused={endRefused}
        onRefusedShown={shown}
      />,
    );
    expect(field("End")).toHaveFocus();
    expect(shown).toHaveBeenCalledTimes(1);
    // The problem stays shown once the refusal is handled, until the owner fixes it.
    expect(invalid()).toEqual(["End"]);
    pick("End", "10:30");
    expect(invalid()).toEqual([]);
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it("shows the server's problem on its field when the check here passed, until the owner changes something", async () => {
    // The composer's rule lets this address through; the server's stricter one doesn't.
    const props = {
      current: account,
      initial: selection("invite", { guests: ["a..b@example.org"] }),
    };
    const view = render(<Composer {...props} />);
    expect(invalid()).toEqual([]);
    view.rerender(
      <Composer
        {...props}
        refused={{ field: "guests", problem: "a..b@example.org isn't a valid email address." }}
      />,
    );
    expect(field("Guests")).toHaveFocus();
    expect(invalid()).toEqual(["Guests"]);
    expect(field("Guests")).toHaveAccessibleDescription(
      expect.stringMatching(/^a\.\.b@example\.org isn't a valid email address\. Up to 5/),
    );
    // A separator reads the same, so the refusal stays.
    await userEvent.setup({ delay: null }).type(field("Guests"), ",");
    expect(invalid()).toEqual(["Guests"]);
    // A changed field is checked here again.
    await userEvent.setup({ delay: null }).clear(field("Guests"));
    await userEvent.setup({ delay: null }).type(field("Guests"), "ab@example.org");
    expect(invalid()).toEqual([]);
  });
});

describe("calendarField", () => {
  it("accepts only the names of the composer's calendar fields", () => {
    for (const name of ["date", "start", "end", "timeZone", "guests"])
      expect(calendarField(name)).toBe(name);
    for (const value of ["title", "Date", "", null, undefined, 1, {}])
      expect(calendarField(value)).toBeUndefined();
  });
});

describe("what the message says", () => {
  it.each<[CalendarMode, string, string]>([
    [
      "availability",
      "Check only your primary calendar. No invitations will be sent.",
      "Your message can be a short question, such as “Am I free?”",
    ],
    [
      "draft",
      "Saved in SignLoop only. Google won’t be contacted.",
      "Describe the meeting in your message. SignLoop writes the invitation’s title and description from it.",
    ],
    [
      "invite",
      "Check your primary calendar and review the invitation before sending.",
      "Describe the meeting in your message. SignLoop writes the invitation’s title and description from it.",
    ],
  ])("describes the %s mode, its account and the message it takes", (mode, line, message) => {
    render(<Composer current={account} initial={selection(mode)} />);
    expect(picker()).toHaveAccessibleDescription(
      expect.stringContaining(line),
    );
    expect(picker()).toHaveAccessibleDescription(
      expect.stringContaining(account.email),
    );
    expect(picker()).toHaveAccessibleDescription(
      expect.stringContaining(message),
    );
    // The message no longer carries the slot or the guests.
    expect(picker()).not.toHaveAccessibleDescription(
      expect.stringMatching(/YYYY|IANA|time zone|email address/),
    );
  });
});

describe("while new background tasks are paused", () => {
  it("replaces the reply mode with a caption that quick replies still work", () => {
    render(
      <TaskChoiceSelect
        access={{ automatic: false, files: true, paused: "closed" }}
        value="short"
        change={() => {}}
      />,
    );
    expect(
      screen.queryByRole("combobox", { name: "Reply mode" }),
    ).not.toBeInTheDocument();
    const caption = screen.getByText(
      "New background tasks are paused. Quick replies still work.",
    );
    expect(caption.tagName).toBe("P");
    // Static text: nothing to announce or focus.
    expect(caption).not.toHaveAttribute("role");
    expect(caption).not.toHaveAttribute("aria-live");
    expect(caption).not.toHaveAttribute("tabindex");
  });

  it("says when today's allowance is used up, as static text", () => {
    render(
      <TaskChoiceSelect
        access={{ automatic: false, files: true, paused: "allowance" }}
        value="short"
        change={() => {}}
      />,
    );
    expect(
      screen.queryByRole("combobox", { name: "Reply mode" }),
    ).not.toBeInTheDocument();
    const caption = screen.getByText(
      "Background tasks have used today’s allowance. Quick replies still work.",
    );
    expect(caption.tagName).toBe("P");
    expect(caption).not.toHaveAttribute("role");
    expect(caption).not.toHaveAttribute("aria-live");
    expect(caption).not.toHaveAttribute("tabindex");
    expect(
      screen.queryByText(/New background tasks are paused/),
    ).not.toBeInTheDocument();
  });

  it("offers the reply modes again once the allowance resets", () => {
    const view = render(
      <TaskChoiceSelect
        access={{ automatic: true, paused: "allowance" }}
        value="short"
        change={() => {}}
      />,
    );
    view.rerender(
      <TaskChoiceSelect access={{ automatic: true }} value="short" change={() => {}} />,
    );
    expect(screen.queryByText(/today’s allowance/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "Reply mode" }),
    ).toBeInTheDocument();
  });

  it("offers the reply modes again once starts reopen", () => {
    const view = render(
      <TaskChoiceSelect
        access={{ automatic: true, paused: "closed" }}
        value="short"
        change={() => {}}
      />,
    );
    view.rerender(
      <TaskChoiceSelect access={{ automatic: true }} value="short" change={() => {}} />,
    );
    expect(
      screen.queryByText(/New background tasks are paused/),
    ).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("combobox", { name: "Reply mode" }))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Auto · quick", "Quick reply", "30 min task", "60 min task"]);
  });
});
