import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunSnapshot } from "@/lib/chat-runs/types";

const { useChatTask } = vi.hoisted(() => ({ useChatTask: vi.fn() }));
// The card's live state is the only input under test. The snapshot reader runs as shipped.
vi.mock("@/components/use-chat-task", () => ({ useChatTask }));
vi.mock("@assistant-ui/react", () => ({ useMessage: () => undefined }));

import { ChatTaskCard } from "@/components/chat-task-card";
import { readTask } from "@/lib/chat-runs/client";

type Researchers = NonNullable<RunSnapshot["researchers"]>;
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
  message: "Researchers have read 5 of 8 pages",
  input: {
    text: "Compare the monthly price of these eight scheduling tools for 5 people.",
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
  asOf: "2026-12-15T10:00:00.000Z",
  expiresAt: null,
};
const researchers = (
  status: Researchers[number]["status"],
  first: Partial<Researchers[number]> = {},
): Researchers => [
  {
    label: "Researcher 1",
    status,
    products: 4,
    pagesRead: 4,
    unreadable: ["cadencehub.example.net"],
    ...first,
  },
  {
    label: "Researcher 2",
    status,
    products: 4,
    pagesRead: 1,
    unreadable: [],
  },
];

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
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

/** Opens the task's details from the keyboard, the way the card is reached by Tab. */
async function openDetails() {
  const user = userEvent.setup({ delay: null });
  await user.tab();
  const toggle = screen.getByRole("button", { name: /Task details/ });
  expect(toggle).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  return user;
}

function researcherList() {
  const list = screen.getByRole("heading", { name: "Researchers" })
    .nextElementSibling as HTMLElement;
  expect(list.tagName).toBe("UL");
  return list;
}

const lines = () =>
  within(researcherList())
    .getAllByRole("listitem")
    .map((item) => item.textContent);

/** Every live region in the card: the progress line must stay the only one. */
const liveRegions = () =>
  screen
    .getByRole("region", { name: "Background task" })
    .querySelectorAll(
      '[role="status"], [role="alert"], [role="log"], [aria-live]',
    );

describe("researchers in a task's details", () => {
  it("lists each researcher's counts, unreadable hosts and status, provisional until the final check", async () => {
    showTask({ ...task, researchers: researchers("reported") });
    // Details stay closed until the owner opens them.
    expect(
      screen.queryByRole("heading", { name: "Researchers" }),
    ).not.toBeInTheDocument();

    const user = await openDetails();

    expect(lines()).toEqual([
      "Researcher 1 · 4 products · 4 pages read · 1 unreadable (cadencehub.example.net) · Reported · provisional until the final check",
      "Researcher 2 · 4 products · 1 page read · Reported · provisional until the final check",
    ]);
    // No per-researcher controls: Tab goes from the details toggle straight to the task's own.
    const list = researcherList();
    expect(
      list.querySelectorAll("a, button, input, select, textarea, [tabindex]"),
    ).toHaveLength(0);
    await user.tab();
    expect(screen.getByRole("button", { name: "Pause" })).toHaveFocus();
    // The progress line stays the one place that announces anything.
    const [live, ...others] = liveRegions();
    expect(others).toHaveLength(0);
    expect(live).toHaveTextContent(
      "Working. Researchers have read 5 of 8 pages",
    );
    expect(live).not.toHaveTextContent("Researcher 1");
    expect(list.closest("[aria-live], [role=status]")).toBeNull();
  });

  it("adds no researchers list to a task without a delegation", async () => {
    for (const snapshot of [task, { ...task, researchers: [] }]) {
      const { unmount } = showTask(snapshot);
      await openDetails();
      expect(screen.getByText("Your request")).toBeInTheDocument();
      expect(
        screen.queryByRole("heading", { name: "Researchers" }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(/provisional/)).not.toBeInTheDocument();
      unmount();
    }
  });

  it("marks researchers set aside by an update as before your update, and stopped ones as stopped", async () => {
    // Researchers from before the update may have reported or been stopped by it, so their line
    // claims neither: it says only that they belong to the earlier request.
    for (const [status, state] of [
      ["superseded", "Before your update"],
      ["stopped", "Stopped"],
    ] as const) {
      const { unmount } = showTask({
        ...task,
        goalVersion: 2,
        message: "Updated the goal. The affected results need a fresh check.",
        researchers: researchers(status, { pagesRead: 2 }),
      });
      await openDetails();
      // Their pages still count as read, but they report nothing more, so nothing is provisional.
      expect(lines()).toEqual([
        `Researcher 1 · 4 products · 2 pages read · 1 unreadable (cadencehub.example.net) · ${state}`,
        `Researcher 2 · 4 products · 1 page read · ${state}`,
      ]);
      expect(liveRegions()).toHaveLength(1);
      unmount();
    }
  });

  it("shows working researchers as working, paused with the task, and drops the provisional note once it has finished", async () => {
    for (const [status, state] of [
      ["working", "Working"],
      ["paused", "Paused"],
    ] as const) {
      const { unmount } = showTask({
        ...task,
        status,
        researchers: researchers("working"),
      });
      await openDetails();
      expect(lines()).toEqual([
        `Researcher 1 · 4 products · 4 pages read · 1 unreadable (cadencehub.example.net) · ${state} · provisional until the final check`,
        `Researcher 2 · 4 products · 1 page read · ${state} · provisional until the final check`,
      ]);
      unmount();
    }

    showTask({
      ...task,
      status: "completed",
      message: "Your task is complete.",
      researchers: researchers("reported"),
    });
    await openDetails();
    expect(lines()).toEqual([
      "Researcher 1 · 4 products · 4 pages read · 1 unreadable (cadencehub.example.net) · Reported",
      "Researcher 2 · 4 products · 1 page read · Reported",
    ]);
  });

  it("shows a read group's progress on the one live line", () => {
    showTask({
      ...task,
      message: "Read 3 of 8 sources in this step",
    });
    const [live, ...others] = liveRegions();
    expect(others).toHaveLength(0);
    expect(live).toHaveTextContent("Working. Read 3 of 8 sources in this step");
  });

  it("lets a long listed host wrap on a 320 px screen", async () => {
    const host =
      "pricing-for-small-teams-and-growing-companies.cadencehub-scheduling.example.net";
    expect(host.length).toBeLessThanOrEqual(80);
    showTask({
      ...task,
      researchers: researchers("working", {
        unreadable: [host, "slotwise.example"],
      }),
    });
    await openDetails();
    const [first] = within(researcherList()).getAllByRole("listitem");
    expect(first).toHaveTextContent(`2 unreadable (${host}, slotwise.example)`);
    // A host has no spaces, so only breaking anywhere keeps it inside the card.
    expect(first).toHaveClass("[overflow-wrap:anywhere]");
  });
});

describe("reading researchers from the task's snapshot", () => {
  const signal = new AbortController().signal;
  function serve(data: unknown) {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ data }), {
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetcher);
    return fetcher;
  }

  it("keeps only well-formed researchers, with capped counts and hosts and no other fields", async () => {
    const valid = {
      status: "reported",
      products: 4,
      pagesRead: 2,
      unreadable: [],
    };
    serve({
      ...task,
      researchers: [
        "-secret-",
        null,
        [],
        { ...valid, label: "Researcher 3" },
        { ...valid, label: "researcher 1" },
        { ...valid, label: "Researcher 1", status: "thinking" },
        { ...valid, label: "Researcher 1", products: -1 },
        { ...valid, label: "Researcher 1", products: 1.5 },
        { ...valid, label: "Researcher 1", products: "4" },
        { ...valid, label: "Researcher 1", pagesRead: null },
        {
          ...valid,
          label: "Researcher 1",
          unreadable: "cadencehub.example.net",
        },
        {
          ...valid,
          label: "Researcher 1",
          products: 4000,
          unreadable: [
            "x".repeat(120),
            42,
            "",
            "  ",
            null,
            "a.example",
            "b.example",
            "c.example",
            "d.example",
            "e.example",
          ],
          childId: "-secret-child",
          passage: "-secret- page text",
        },
        // A repeated label is never shown twice.
        { ...valid, label: "Researcher 1", status: "working" },
        { ...valid, label: "Researcher 2", pagesRead: 1_000_000 },
      ],
    });

    const snapshot = await readTask(threadId, runId, signal);

    expect(snapshot.researchers).toEqual([
      {
        label: "Researcher 1",
        status: "reported",
        products: 999,
        pagesRead: 2,
        unreadable: [
          "x".repeat(80),
          "a.example",
          "b.example",
          "c.example",
          "d.example",
        ],
      },
      {
        label: "Researcher 2",
        status: "reported",
        products: 4,
        pagesRead: 999,
        unreadable: [],
      },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("-secret-");
    expect(snapshot).toEqual({ ...task, researchers: snapshot.researchers });
  });

  it("still reads snapshots without researchers, or with none worth showing", async () => {
    for (const researchers of [
      undefined,
      null,
      "Researcher 1",
      {
        label: "Researcher 1",
        status: "working",
        products: 1,
        pagesRead: 1,
        unreadable: [],
      },
      [{ label: "Researcher 1" }],
    ]) {
      const fetcher = serve({ ...task, researchers });
      const snapshot = await readTask(threadId, runId, signal);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(snapshot).toEqual(task);
      expect(snapshot).not.toHaveProperty("researchers");
    }
  });
});
