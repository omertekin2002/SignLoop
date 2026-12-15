import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunSnapshot } from "@/lib/chat-runs/types";

const { readTask, useChatTask, message } = vi.hoisted(() => ({
  readTask: vi.fn(),
  useChatTask: vi.fn(),
  message: { custom: {} as Record<string, unknown> },
}));
// The card's live state and the saved reply's run reference are the only inputs under test.
vi.mock("@/components/use-chat-task", () => ({ useChatTask }));
vi.mock("@/lib/chat-runs/client", () => ({ readTask }));
vi.mock("@assistant-ui/react", () => ({
  useMessage: (
    select: (state: {
      metadata: { custom: Record<string, unknown> };
    }) => unknown,
  ) => select({ metadata: { custom: message.custom } }),
}));

import { ChatTaskCard, MessageCodeRuns } from "@/components/chat-task-card";

const threadId = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const runId = "2f6c8a1e-5b3d-4c7e-9a2f-1d4b6e8c0a35";
const captureId = "7b0d5c1e-2a43-4f6b-9a1c-3d8e5f6a7b8c";
const screenshotPath = `/api/chat/runs/${runId}/sources/${captureId}/screenshot`;
const sources: RunSnapshot["sources"] = [
  {
    id: captureId,
    url: "https://vendor.test/pricing",
    title: "Pricing",
    status: 200,
    browserState: "Annual billing selected; the Team plan shows $90 a year.",
  },
  {
    id: "c0a35e8b-1d4b-4e8c-9a2f-2f6c8a1e5b3d",
    url: "https://vendor.test/terms",
    title: "Terms",
    status: 200,
  },
  {
    // A malformed id never becomes a route link, though its observed state still reads.
    id: "not-a-uuid",
    url: "https://vendor.test/faq",
    title: "FAQ",
    status: 200,
    browserState: "FAQ expanded",
  },
];
const task: RunSnapshot = {
  id: runId,
  threadId,
  turnId: "5b3d4c7e-9a2f-4d4b-8e8c-0a352f6c8a1e",
  version: 3,
  goalVersion: 1,
  lastSeq: 4,
  status: "working",
  message: "Comparing plans",
  input: { text: "Compare the vendor's plans", files: [], budgetMinutes: 30 },
  amendments: [],
  requirements: [],
  assumptions: [],
  files: [],
  sources,
  queued: null,
  remainingMs: 25 * 60_000,
  asOf: "2026-12-15T10:00:00.000Z",
  expiresAt: null,
};

afterEach(() => {
  vi.resetAllMocks();
  message.custom = {};
});

describe("browser captures in a task", () => {
  it("shows each capture's observed state and the owner's screenshot download in the task details", async () => {
    useChatTask.mockReturnValue({
      state: { task, received: Date.now() },
      connection: undefined,
      feedback: undefined,
      pending: undefined,
      submit: vi.fn(),
      retry: vi.fn(),
    });
    render(
      <ChatTaskCard
        threadId={threadId}
        id={runId}
        onEnd={async () => true}
        onQuotaChange={() => {}}
        canQueue
      />,
    );
    expect(screen.queryByText(/Observed/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /Task details/ }));

    const card = screen.getByRole("region", { name: "Background task" });
    const items = within(card).getAllByRole("listitem");
    const [capture, passage, malformed] = items;
    expect(capture).toHaveTextContent(
      "Observed · Annual billing selected; the Team plan shows $90 a year.",
    );
    const download = within(capture!).getByRole("link", {
      name: "Download screenshot of Pricing",
    });
    expect(download).toHaveAttribute("href", screenshotPath);
    expect(download).toHaveAttribute("download");
    expect(download).not.toHaveAttribute("target");
    // The page itself still opens as before, away from the app.
    expect(
      within(capture!).getByRole("link", { name: "Pricing" }),
    ).toHaveAttribute("href", "https://vendor.test/pricing");
    expect(passage).not.toHaveTextContent("Observed");
    expect(within(passage!).getAllByRole("link")).toHaveLength(1);
    expect(malformed).toHaveTextContent("Observed · FAQ expanded");
    expect(
      within(malformed!).queryByRole("link", { name: /Download screenshot/ }),
    ).not.toBeInTheDocument();
    expect(
      within(card).getAllByRole("link", { name: /Download screenshot/ }),
    ).toHaveLength(1);
  });

  it("reopens a finished browser task's captures from its saved reply only when asked", async () => {
    message.custom = { taskDetails: { id: runId, threadId, kind: "browser" } };
    readTask.mockResolvedValue({ ...task, status: "completed" });
    render(<MessageCodeRuns />);
    expect(screen.queryByText("Recent code runs")).not.toBeInTheDocument();
    // Nothing private is fetched until the owner opens the disclosure.
    expect(readTask).not.toHaveBeenCalled();

    await userEvent.click(screen.getByText("Browser captures"));

    const download = await screen.findByRole("link", {
      name: "Download screenshot of Pricing",
    });
    expect(readTask).toHaveBeenCalledWith(
      threadId,
      runId,
      expect.any(AbortSignal),
    );
    expect(download).toHaveAttribute("href", screenshotPath);
    expect(
      screen.getByText(
        "Observed · Annual billing selected; the Team plan shows $90 a year.",
      ),
    ).toBeInTheDocument();
    // Passage-only sources are not captures, and a task that ran no code has no code results.
    expect(screen.queryByText("Terms")).not.toBeInTheDocument();
    expect(
      screen.queryByText("No code ran during this task."),
    ).not.toBeInTheDocument();
    expect(screen.getAllByText("Browser captures")).toHaveLength(1);
  });

  it("ignores a saved reference of an unknown kind", () => {
    message.custom = { taskDetails: { id: runId, threadId, kind: "other" } };
    const { container } = render(<MessageCodeRuns />);
    expect(container).toBeEmptyDOMElement();
  });

  it("lists a computing task's captures beside its code runs", async () => {
    message.custom = {
      computation: { id: runId, threadId },
      taskDetails: { id: runId, threadId, kind: "browser" },
    };
    readTask.mockResolvedValue({
      ...task,
      status: "completed",
      input: { ...task.input, compute: true },
      jobs: [],
    });
    render(<MessageCodeRuns />);
    // One disclosure and one snapshot read serve both.
    expect(screen.queryByText("Browser captures")).not.toBeInTheDocument();

    await userEvent.click(screen.getByText("Recent code runs"));

    const download = await screen.findByRole("link", {
      name: "Download screenshot of Pricing",
    });
    expect(readTask).toHaveBeenCalledTimes(1);
    expect(download).toHaveAttribute("href", screenshotPath);
    expect(screen.getByText("Browser captures")).toBeInTheDocument();
    expect(screen.queryByText("Terms")).not.toBeInTheDocument();
    expect(
      screen.getByText("No code ran during this task."),
    ).toBeInTheDocument();
  });

  it("lists no captures for a computing task that took none", async () => {
    message.custom = { computation: { id: runId, threadId } };
    readTask.mockResolvedValue({
      ...task,
      status: "completed",
      sources: [sources[1]],
      jobs: [],
    });
    render(<MessageCodeRuns />);
    await userEvent.click(screen.getByText("Recent code runs"));
    await waitFor(() =>
      expect(
        screen.getByText("No code ran during this task."),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("Browser captures")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});
