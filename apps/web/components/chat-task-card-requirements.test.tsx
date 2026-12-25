import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunSnapshot } from "@/lib/chat-runs/types";

const { useChatTask } = vi.hoisted(() => ({ useChatTask: vi.fn() }));
// The card's live state is the only input under test.
vi.mock("@/components/use-chat-task", () => ({ useChatTask }));
vi.mock("@assistant-ui/react", () => ({ useMessage: () => undefined }));

import { ChatTaskCard } from "@/components/chat-task-card";

type Requirement = RunSnapshot["requirements"][number];
const threadId = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const runId = "2f6c8a1e-5b3d-4c7e-9a2f-1d4b6e8c0a35";
const task: RunSnapshot = {
  id: runId,
  threadId,
  turnId: "5b3d4c7e-9a2f-4d4b-8e8c-0a352f6c8a1e",
  version: 3,
  goalVersion: 1,
  lastSeq: 4,
  status: "working",
  message: "Verified 7 of 8 prices",
  input: {
    text: "Compare the monthly price of these eight scheduling tools for 12 people.",
    files: [],
    budgetMinutes: 30,
  },
  amendments: [],
  requirements: [],
  assumptions: [],
  files: [],
  sources: [],
  queued: null,
  remainingMs: 25 * 60_000,
  asOf: "2026-12-16T10:00:00.000Z",
  expiresAt: null,
};

const PRODUCTS =
  "8 products: Slotwise, Cadence Hub, Bookwell, Meetfold, Tandem Slots, Calendrome, +2";
const SOURCES = "Facts from public pages the task reads";
const BLOCKED_REASON =
  "Cadence Hub's page (cadencehub.example.net) could not be read (HTTP 403), and your request needs every price confirmed.";
const BLOCKED_UNBLOCK =
  "To finish, allow an unknown price for Cadence Hub, or share another page that states it, and ask again.";

const requirement = (
  id: string,
  criterion: string,
  extra: Partial<Requirement> = {},
): Requirement => ({ id, criterion, checked: false, ...extra });

/** One requirement in every state the server sends (design §2.13). */
const everyState: Requirement[] = [
  requirement("r1", "Compare these eight scheduling tools for 12 people.", {
    checked: true,
    state: "checked",
    interpretation: [PRODUCTS, "8 products", "Priced for 12 people", SOURCES],
  }),
  requirement("r2", "Use monthly prices.", {
    state: "provisional",
    interpretation: ["Monthly billing", SOURCES],
    progress: { done: 7, total: 8, unit: "verified" },
  }),
  requirement("r3", "Write a TXT table and a one-page PDF recommendation.", {
    state: "failed",
    note: "This part didn't pass its check yet.",
    // A failing item is not blocked: its unblocking step is not shown.
    unblock: "To finish, ask for a shorter or simpler PDF.",
    interpretation: [
      "1 TXT file",
      "1 PDF",
      "PDF of at most 1 page",
      "A recommendation that matches the table",
    ],
  }),
  requirement("r4", "Every price must be confirmed.", {
    state: "blocked",
    note: BLOCKED_REASON,
    unblock: BLOCKED_UNBLOCK,
    interpretation: ["Every price must be confirmed"],
  }),
  requirement("r5", "If a price can't be read, mark it unknown.", {
    checked: true,
    state: "exception",
  }),
  requirement("r6", "Name the cheapest plan for each tool.", {
    state: "kept",
  }),
  requirement("r7", "List the source of every price.", {
    state: "pending",
    progress: { done: 5, total: 8, unit: "found" },
  }),
];

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

function showTask(snapshot: RunSnapshot) {
  useChatTask.mockReturnValue({
    state: { task: snapshot, received: Date.now() },
    connection: undefined,
    feedback: undefined,
    pending: undefined,
    submit: vi.fn(),
    retry: vi.fn(),
  });
  return render(
    <ChatTaskCard
      threadId={threadId}
      id={runId}
      onEnd={async () => true}
      onQuotaChange={() => {}}
      canQueue
    />,
  );
}

async function openDetails() {
  const user = userEvent.setup({ delay: null });
  const toggle = screen.getByRole("button", { name: /Task details/ });
  await user.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
}

function requirementItems() {
  const list = screen.getByRole("heading", { name: "Requirements" })
    .nextElementSibling as HTMLElement;
  expect(list.tagName).toBe("UL");
  return within(list).getAllByRole("listitem");
}

/** Each requirement's lines, in reading order. */
const rows = () =>
  requirementItems().map((item) =>
    Array.from(item.querySelectorAll("p")).map((line) => line.textContent),
  );

/** The header's count beside the clock. */
const header = () =>
  within(screen.getByRole("button", { name: /Task details/ })).getByText(
    /\d+ of \d+ checked/,
  );

/** Every live region in the card: the progress line must stay the only one. */
const liveRegions = () =>
  screen
    .getByRole("region", { name: "Background task" })
    .querySelectorAll(
      '[role="status"], [role="alert"], [role="log"], [aria-live]',
    );

describe("requirements in a task's details", () => {
  it("spells out each state with its interpretation, progress, note and unblocking step", async () => {
    showTask({ ...task, requirements: everyState });
    await openDetails();

    expect(rows()).toEqual([
      [
        "Checked · Compare these eight scheduling tools for 12 people.",
        `SignLoop checks: ${PRODUCTS} · 8 products · Priced for 12 people · ${SOURCES}`,
      ],
      [
        "Checked so far · Use monthly prices. · 7 of 8 prices verified",
        `SignLoop checks: Monthly billing · ${SOURCES}`,
      ],
      [
        "Needs work · Write a TXT table and a one-page PDF recommendation.",
        "SignLoop checks: 1 TXT file · 1 PDF · PDF of at most 1 page · A recommendation that matches the table",
        "This part didn't pass its check yet.",
      ],
      [
        "Blocked · Every price must be confirmed.",
        "SignLoop checks: Every price must be confirmed",
        BLOCKED_REASON,
        // The catalogue's step already says "To finish, …": no second prefix.
        BLOCKED_UNBLOCK,
      ],
      ["Allowed exception · If a price can't be read, mark it unknown."],
      [
        "Still valid from before your update · Name the cheapest plan for each tool.",
      ],
      ["Pending · List the source of every price. · 5 of 8 prices found"],
    ]);
    expect(header()).toHaveTextContent("3 of 7 checked so far · 1 blocked");

    // The state is written out; its icon only repeats it, in the state's tone.
    const tones = requirementItems().map((item) => {
      const icon = item.querySelector("svg")!;
      expect(icon).toHaveAttribute("aria-hidden", "true");
      const label = item.querySelector("p > span")!;
      const tone = ["text-success", "text-highlight", "text-muted-foreground"]
        .filter((name) => label.classList.contains(name))
        .join(" ");
      expect(icon).toHaveClass(tone);
      return tone;
    });
    expect(tones).toEqual([
      "text-success",
      "text-muted-foreground",
      "text-highlight",
      "text-highlight",
      "text-muted-foreground",
      "text-muted-foreground",
      "text-muted-foreground",
    ]);
    // Progress is still announced only by the task's own progress line.
    expect(liveRegions()).toHaveLength(1);
  });

  it("names a blocked item's unblocking step once", async () => {
    showTask({
      ...task,
      requirements: [
        requirement("r1", "Write a one-page PDF recommendation.", {
          state: "blocked",
          note: "The PDF stayed longer than 1 page.",
          unblock: "To finish, allow a longer PDF or ask for less content.",
        }),
        // A step that doesn't name itself is labelled.
        requirement("r2", "Every price must be confirmed.", {
          state: "blocked",
          note: BLOCKED_REASON,
          unblock: "Share another page that states Cadence Hub's price.",
        }),
        // Blank steps add no line.
        requirement("r3", "List the source of every price.", {
          state: "blocked",
          note: "This part stayed unverified after three tries.",
          unblock: "  ",
        }),
      ],
    });
    await openDetails();
    expect(rows()).toEqual([
      [
        "Blocked · Write a one-page PDF recommendation.",
        "The PDF stayed longer than 1 page.",
        "To finish, allow a longer PDF or ask for less content.",
      ],
      [
        "Blocked · Every price must be confirmed.",
        BLOCKED_REASON,
        "To unblock: Share another page that states Cadence Hub's price.",
      ],
      [
        "Blocked · List the source of every price.",
        "This part stayed unverified after three tries.",
      ],
    ]);
    expect(screen.queryByText(/To unblock: To finish/)).toBeNull();
  });

  it("counts checked, allowed and provisionally checked requirements in the header", () => {
    const [checked, provisional, , blocked, exception, kept, pending] =
      everyState as [
        Requirement,
        Requirement,
        Requirement,
        Requirement,
        Requirement,
        Requirement,
        Requirement,
      ];
    const { unmount } = showTask({
      ...task,
      requirements: [checked, provisional, exception, blocked],
    });
    expect(header()).toHaveTextContent(/^3 of 4 checked so far · 1 blocked$/);
    unmount();

    // "so far" only while SignLoop's own checks vouch for a requirement; no blocked count without one.
    showTask({
      ...task,
      requirements: [checked, exception, kept, pending],
    });
    expect(header()).toHaveTextContent(/^2 of 4 checked$/);
  });

  it("falls back to the reviewer's checked flag for a snapshot without states", async () => {
    showTask({
      ...task,
      requirements: [
        requirement("r1", "Compare these eight scheduling tools.", {
          checked: true,
        }),
        requirement("r2", "Use monthly prices."),
        // A state this card doesn't know reads by its checked flag too.
        requirement("r3", "Write a TXT table.", {
          state: "reviewing" as Requirement["state"],
        }),
      ],
    });
    expect(header()).toHaveTextContent(/^1 of 3 checked$/);
    await openDetails();
    expect(rows()).toEqual([
      ["Checked · Compare these eight scheduling tools."],
      ["Pending · Use monthly prices."],
      ["Pending · Write a TXT table."],
    ]);
    expect(screen.queryByText(/SignLoop checks/)).not.toBeInTheDocument();
  });

  it("lists assumptions and optional ideas, apart from the requirements", async () => {
    showTask({
      ...task,
      requirements: everyState.slice(0, 1),
      assumptions: [
        "No billing period was given, so SignLoop checks monthly prices.",
      ],
      improvements: ["Add each tool's annual price as a second column."],
    });
    await openDetails();
    const assumptions = screen.getByRole("heading", {
      name: "Assumptions",
    }).parentElement!;
    expect(
      within(assumptions).getByText(
        "No billing period was given, so SignLoop checks monthly prices.",
      ),
    ).toBeInTheDocument();
    const ideas = screen.getByRole("heading", {
      name: "Optional ideas",
    }).parentElement!;
    expect(
      Array.from(ideas.querySelectorAll("p")).map((line) => line.textContent),
    ).toEqual([
      "Not part of your request. Ask for any you want.",
      "Add each tool's annual price as a second column.",
    ]);
    expect(ideas).not.toContainElement(assumptions);
  });

  it("adds no optional ideas section to a task without ideas", async () => {
    for (const snapshot of [task, { ...task, improvements: [] }]) {
      const { unmount } = showTask(snapshot);
      await openDetails();
      expect(screen.getByText("Your request")).toBeInTheDocument();
      expect(
        screen.queryByRole("heading", { name: "Optional ideas" }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(/Not part of your request/)).toBeNull();
      unmount();
    }
  });
});

describe("the task's clock", () => {
  const clock = () => screen.getByText(/ of 30 min/);
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });

  it("counts the time used against the limit while the task works", () => {
    vi.useFakeTimers({ now: new Date("2026-12-16T10:00:00.000Z") });
    showTask(task);
    expect(clock()).toHaveTextContent(/^5:00 of 30 min$/);
    advance(2_000);
    expect(clock()).toHaveTextContent(/^5:02 of 30 min$/);
  });

  it("stands still while time is frozen for the owner and once the task has finished", () => {
    vi.useFakeTimers({ now: new Date("2026-12-16T10:00:00.000Z") });
    for (const frozen of [
      {
        ...task,
        status: "needs_input" as const,
        expiresAt: "2026-12-17T10:00:00.000Z",
      },
      { ...task, status: "completed" as const },
    ]) {
      const { unmount } = showTask(frozen);
      expect(clock()).toHaveTextContent(/^5:00 of 30 min$/);
      advance(5_000);
      expect(clock()).toHaveTextContent(/^5:00 of 30 min$/);
      unmount();
    }
  });

  it("says the start is delayed once a starting task has waited 30 seconds", () => {
    vi.useFakeTimers({ now: new Date("2026-12-16T10:00:00.000Z") });
    showTask({
      ...task,
      status: "starting",
      remainingMs: 30 * 60_000 - 25_000,
    });
    expect(clock()).toHaveTextContent(/^0:25 of 30 min$/);
    advance(5_000);
    expect(clock()).toHaveTextContent(/^0:30 of 30 min$/);
    advance(1_000);
    expect(clock()).toHaveTextContent(/^0:31 of 30 min · Start delayed$/);
  });
});
