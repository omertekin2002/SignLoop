import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import type {
  CalendarTaskApproval,
  TaskApproval,
  TaskEffect,
} from "@/lib/chat-approval";
import { calendarMode } from "@/lib/chat-runs/calendar/intent";
import type {
  CalendarMode,
  CalendarTask,
} from "@/lib/chat-runs/calendar/types";
import { initialWork, type RunSnapshot } from "@/lib/chat-runs/types";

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

describe("a parked reply", () => {
  it("shows the saved question and one line, with no clock and no controls", async () => {
    const parked: RunSnapshot = {
      ...task,
      status: "waiting",
      message: "This reply is parked. Your question is saved.",
      sources: [],
      parked: true,
    };
    useChatTask.mockReturnValue({
      state: { task: parked, received: Date.now() },
      connection: "",
      feedback: "",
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
    const card = screen.getByRole("region", { name: "Background task" });
    expect(within(card).getByText("Parked")).toBeInTheDocument();
    expect(within(card).getByRole("status")).toHaveTextContent(parked.message);
    expect(within(card).getByText(parked.input.text)).toBeInTheDocument();
    expect(within(card).queryByText(/of 30 min/)).not.toBeInTheDocument();
    // The details toggle is the only button: nothing here can change the reply.
    expect(within(card).getAllByRole("button")).toHaveLength(1);
  });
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

    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: /Task details/ }));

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

    await userEvent.setup({ delay: null }).click(screen.getByText("Browser captures"));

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

    await userEvent.setup({ delay: null }).click(screen.getByText("Recent code runs"));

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
    await userEvent.setup({ delay: null }).click(screen.getByText("Recent code runs"));
    await waitFor(() =>
      expect(
        screen.getByText("No code ran during this task."),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("Browser captures")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  describe("a browser session's captures", () => {
    const faq = "https://pricing.example/faq";
    const team = "https://pricing.example/team";
    const openedId = "4d6f8a0c-2e4b-4c6d-9e8f-0a1b2c3d4e5f";
    const steppedId = "9c1e3a5b-7d2f-4e6a-8b0c-1d3f5a7b9c2e";
    const movedId = "e2c4a6b8-0d1f-4a3c-8e5b-7f9a1c3e5d7b";
    const opened = { label: "Opened the page", url: faq };
    const session: RunSnapshot["sources"] = [
      {
        id: openedId,
        url: faq,
        title: "Billing FAQ",
        status: 200,
        browserState: "Public page as opened",
        browserLocation: faq,
        browserSteps: [opened],
      },
      {
        id: steppedId,
        url: team,
        title: "Team plan",
        status: 200,
        browserState: "Monthly billing selected",
        browserLocation: team,
        browserSteps: [
          opened,
          { label: "Followed “Back to the team plan”", url: team },
          { label: "Selected “Monthly”" },
        ],
      },
      {
        id: movedId,
        url: team,
        title: "Team plan",
        status: 200,
        browserState: "Annual billing selected",
        browserLocation: team + "?billing=annual",
        browserSteps: [opened, { label: "Selected “Annual”" }],
      },
    ];
    const capture = (items: HTMLElement[], id: string) =>
      items.find((item) =>
        item.querySelector("a[download]")?.getAttribute("href")?.includes(id),
      )!;

    function expectSessionCaptures(items: HTMLElement[]) {
      const first = capture(items, openedId);
      const stepped = capture(items, steppedId);
      const moved = capture(items, movedId);
      // The observed state reads as before, for every kind of capture.
      expect(first).toHaveTextContent("Observed · Public page as opened");
      expect(stepped).toHaveTextContent("Observed · Monthly billing selected");
      expect(moved).toHaveTextContent("Observed · Annual billing selected");
      // A page that only opened has no list, and an address equal to the page's adds nothing.
      expect(
        within(first).queryByRole("list", { name: "Steps taken" }),
      ).not.toBeInTheDocument();
      expect(first).not.toHaveTextContent("Address");
      expect(first).not.toHaveTextContent("Opened the page");
      expect(stepped).not.toHaveTextContent("Address");
      const steps = within(stepped).getByRole("list", { name: "Steps taken" });
      expect(steps.tagName).toBe("OL");
      expect(
        within(steps)
          .getAllByRole("listitem")
          .map((item) => item.textContent),
      ).toEqual([
        "Opened the page · " + faq,
        "Followed “Back to the team plan” · " + team,
        "Selected “Monthly”",
      ]);
      // The list is evidence to read, not a control.
      expect(within(steps).queryByRole("link")).not.toBeInTheDocument();
      expect(within(steps).queryByRole("button")).not.toBeInTheDocument();
      expect(moved).toHaveTextContent("Address · " + team + "?billing=annual");
      expect(
        within(within(moved).getByRole("list", { name: "Steps taken" }))
          .getAllByRole("listitem")
          .map((item) => item.textContent),
      ).toEqual(["Opened the page · " + faq, "Selected “Annual”"]);
      for (const item of [first, stepped, moved])
        expect(
          within(item).getAllByRole("link", { name: /Download screenshot/ }),
        ).toHaveLength(1);
    }

    it("lists the steps in order and the address only when it differs from the page, in the task details", async () => {
      showTask({ ...task, sources: session });
      render(taskCard());
      await userEvent.setup({ delay: null }).click(
        screen.getByRole("button", { name: /Task details/ }),
      );
      const card = screen.getByRole("region", { name: "Background task" });
      const sourceList = within(card).getByRole("heading", {
        name: "Recent sources",
      }).nextElementSibling as HTMLElement;
      const items = within(sourceList)
        .getAllByRole("listitem")
        .filter((item) => item.parentElement === sourceList);
      expect(items).toHaveLength(3);
      expectSessionCaptures(items);
      expect(
        within(card).getAllByRole("list", { name: "Steps taken" }),
      ).toHaveLength(2);
    });

    it("shows the same steps and address when a finished task's captures are reopened from its reply", async () => {
      message.custom = {
        taskDetails: { id: runId, threadId, kind: "browser" },
      };
      readTask.mockResolvedValue({
        ...task,
        status: "completed",
        sources: session,
      });
      render(<MessageCodeRuns />);
      await userEvent.setup({ delay: null }).click(screen.getByText("Browser captures"));
      await screen.findByRole("link", {
        name: "Download screenshot of Billing FAQ",
      });
      const captures = screen
        .getAllByRole("listitem")
        .filter((item) => item.querySelector("a[download]"));
      expect(captures).toHaveLength(3);
      expectSessionCaptures(captures);
    });
  });
});

const contractId = "3a7c9e1f-4b2d-4f6a-8c0e-9d1b3f5a7c2e";
const expiresAt = "2026-12-16T10:00:00.000Z";
const decisionApproval: TaskApproval = {
  kind: "contract",
  operationId: "8d2f4b6a-1c3e-4a5b-9d7f-0e2c4a6b8d1f",
  goalVersion: 2,
  expiresAt,
  cost: 0,
  tool: "record_decision",
  contractTitle: "Studio services agreement",
  input: {
    contractId,
    itemLabel: "Liability cap",
    state: "accepted",
    reason: "Capped at 12 months of fees.",
  },
};
const partyApproval: TaskApproval = {
  kind: "contract",
  operationId: "4e6a8c0b-2d4f-4b7c-8e9a-1f3b5d7e9a2c",
  goalVersion: 2,
  expiresAt,
  cost: 0,
  tool: "set_party",
  contractTitle: "Studio services agreement",
  input: { contractId, party: "The Client" },
};
const waiting: RunSnapshot = {
  ...task,
  goalVersion: 2,
  status: "needs_input",
  message: "Waiting for your approval",
  input: { ...task.input, focusContractId: contractId },
  expiresAt,
  approvals: [decisionApproval, partyApproval],
};

function showTask(
  snapshot: RunSnapshot,
  submit: Mock = vi.fn().mockResolvedValue(true),
) {
  useChatTask.mockReturnValue({
    state: { task: snapshot, received: Date.now() },
    connection: undefined,
    feedback: undefined,
    pending: undefined,
    submit,
    retry: vi.fn(),
  });
  return submit;
}

const taskCard = () => (
  <ChatTaskCard
    threadId={threadId}
    id={runId}
    onEnd={async () => true}
    onQuotaChange={() => {}}
    canQueue
  />
);

function value(region: HTMLElement, term: string) {
  return within(region).getByText(term, { selector: "dt" }).nextElementSibling;
}

describe("approvals in a task", () => {
  it("shows each pending change with its exact values, account, destination, expiry and cost, never as a question", () => {
    showTask({
      ...waiting,
      approvals: [decisionApproval, { ...partyApproval, goalVersion: 1 }],
    });
    render(taskCard());

    const card = screen.getByRole("region", { name: "Background task" });
    expect(
      within(card).getByRole("button", { name: /^Needs your approval/ }),
    ).toBeInTheDocument();
    expect(
      within(card).queryByText(/Needs your input/),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("Waiting for your approval").closest("[role=status]"),
    ).toHaveTextContent("Needs your approval. Waiting for your approval");
    // An approval is answered on its card, not through the question editor, and time already waits.
    expect(
      screen.queryByRole("button", { name: "Answer question" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Pause/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Change direction" }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();

    const group = screen.getByRole("group", {
      name: "2 changes need your approval",
    });
    expect(group).toHaveTextContent(
      "Approving doesn't sign the contract or send anything to anyone.",
    );
    expect(group).toHaveTextContent(
      "0 of 2 answered. The task continues once you answer them all.",
    );

    const decision = within(group).getByRole("region", {
      name: "Approve checklist decision, change 1 of 2",
    });
    expect(value(decision, "Contract")).toHaveTextContent(
      "Studio services agreement",
    );
    expect(value(decision, "Item")).toHaveTextContent("Liability cap");
    expect(value(decision, "New state")).toHaveTextContent("Accepted");
    expect(value(decision, "Reason")).toHaveTextContent(
      "Capped at 12 months of fees.",
    );
    expect(value(decision, "Account")).toHaveTextContent(
      "Your SignLoop account",
    );
    expect(value(decision, "Destination")).toHaveTextContent(
      "The contract's Before you sign checklist in SignLoop. Nothing is signed or sent.",
    );
    expect(value(decision, "Expires")).toHaveTextContent(
      `${new Date(expiresAt).toLocaleString()}. If you don't answer by then, nothing is saved.`,
    );
    expect(value(decision, "Cost")).toHaveTextContent("No charge");
    expect(
      within(decision).queryByText("Proposed", { selector: "dt" }),
    ).not.toBeInTheDocument();
    expect(
      within(decision).getByRole("button", { name: "Approve change 1 of 2" }),
    ).toBeEnabled();
    expect(
      within(decision).getByRole("button", { name: "Deny change 1 of 2" }),
    ).toBeEnabled();

    const party = within(group).getByRole("region", {
      name: "Approve confirmed party, change 2 of 2",
    });
    expect(value(party, "Confirmed party")).toHaveTextContent("The Client");
    expect(value(party, "Destination")).toHaveTextContent(
      "The contract's confirmed party in SignLoop. Nothing is signed or sent.",
    );
    // A request made before the owner's latest update says so.
    expect(value(party, "Proposed")).toHaveTextContent(
      "Before your latest update",
    );
  });

  it("keeps an answered sibling readable while the other waits, and sends only the operation and the answer", async () => {
    const submit = showTask({
      ...waiting,
      approvals: [
        { ...decisionApproval, decision: { approved: true } },
        partyApproval,
      ],
    });
    render(taskCard());

    const decision = screen.getByRole("region", {
      name: "Approve checklist decision, change 1 of 2",
    });
    expect(decision).toHaveTextContent("Answer recorded");
    expect(decision).toHaveTextContent(
      "Approved. SignLoop makes this change after you answer the other requests.",
    );
    expect(value(decision, "Item")).toHaveTextContent("Liability cap");
    expect(within(decision).queryByRole("button")).not.toBeInTheDocument();
    expect(
      screen.getByText(/^1 of 2 answered/, { selector: "[role=status]" }),
    ).toBeInTheDocument();

    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Deny change 2 of 2" }),
    );
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({
      type: "approval",
      operationId: partyApproval.operationId,
      approved: false,
    });
  });

  it("disables every answer while one is sent, then moves focus to the next request and finally to progress", async () => {
    let settle!: (ok: boolean) => void;
    const submit = vi.fn(
      () => new Promise<boolean>((resolve) => (settle = resolve)),
    );
    showTask(waiting, submit);
    const view = render(taskCard());

    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Approve change 1 of 2" }),
    );
    expect(submit).toHaveBeenCalledWith({
      type: "approval",
      operationId: decisionApproval.operationId,
      approved: true,
    });
    expect(
      screen.getByRole("button", { name: "Approving… change 1 of 2" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Deny change 1 of 2" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Approve change 2 of 2" }),
    ).toBeDisabled();
    // Stop stays available while an answer is in flight.
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    await act(async () => settle(true));

    showTask(
      {
        ...waiting,
        version: 4,
        approvals: [
          { ...decisionApproval, decision: { approved: true } },
          partyApproval,
        ],
      },
      submit,
    );
    view.rerender(taskCard());
    expect(
      screen.getByRole("heading", {
        name: "Approve confirmed party, change 2 of 2",
      }),
    ).toHaveFocus();

    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Approve change 2 of 2" }),
    );
    await act(async () => settle(true));
    showTask(
      {
        ...waiting,
        version: 5,
        status: "working",
        message: "Saving the approved changes",
        expiresAt: null,
        approvals: undefined,
      },
      submit,
    );
    view.rerender(taskCard());
    expect(
      screen.queryByRole("group", { name: /need your approval/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Saving the approved changes")).toHaveFocus();
  });

  it("keeps focus and the request's buttons when an answer is refused", async () => {
    const submit = showTask(waiting, vi.fn().mockResolvedValue(false));
    const view = render(taskCard());
    const approve = screen.getByRole("button", {
      name: "Approve change 2 of 2",
    });
    await userEvent.setup({ delay: null }).click(approve);
    expect(submit).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(approve).toBeEnabled());
    showTask({ ...waiting, version: 4 }, submit);
    view.rerender(taskCard());
    expect(approve).toHaveFocus();
  });

  it("names a single request without numbering", () => {
    showTask({ ...waiting, approvals: [partyApproval] });
    render(taskCard());
    expect(
      screen.getByRole("group", { name: "A change needs your approval" }),
    ).not.toHaveTextContent("answered");
    const party = screen.getByRole("region", {
      name: "Approve confirmed party",
    });
    expect(
      within(party).getByRole("button", { name: "Approve" }),
    ).toBeEnabled();
    expect(within(party).getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it("offers only Deny for a request this page cannot show", async () => {
    const submit = showTask({
      ...waiting,
      approvals: [
        partyApproval,
        {
          kind: "calendar",
          operationId: "9b1d3f5a-7c2e-4a6b-8d0f-2e4a6c8b0d3f",
          goalVersion: 2,
          expiresAt,
          cost: 0,
        } as unknown as TaskApproval,
      ],
    });
    render(taskCard());
    const unknown = screen.getByRole("region", {
      name: "A change this page can't show, change 2 of 2",
    });
    expect(
      within(unknown).queryByRole("button", { name: /Approve/ }),
    ).not.toBeInTheDocument();
    // Approval copy for contract changes would be false for another kind of request.
    expect(
      screen.getByRole("group", { name: "2 changes need your approval" }),
    ).not.toHaveTextContent("doesn't sign the contract");
    await userEvent.setup({ delay: null }).click(
      within(unknown).getByRole("button", { name: "Deny change 2 of 2" }),
    );
    expect(submit).toHaveBeenCalledWith({
      type: "approval",
      operationId: "9b1d3f5a-7c2e-4a6b-8d0f-2e4a6c8b0d3f",
      approved: false,
    });
  });

  it("tells the owner that changing direction sets pending approvals aside", async () => {
    showTask(waiting);
    render(taskCard());
    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Change direction" }),
    );
    expect(
      screen.getByRole("textbox", { name: "Update the current task" }),
    ).toHaveAccessibleDescription(
      "Approvals apply only to the current direction. After a change, SignLoop asks again before saving anything.",
    );
    expect(
      screen.getByRole("button", { name: /Apply change/ }),
    ).toBeInTheDocument();
  });

  it("keeps a question on the answer editor", async () => {
    showTask({ ...waiting, message: "Which party are you?", approvals: [] });
    render(taskCard());
    expect(
      screen.getByRole("button", { name: /^Needs your input/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Answer question" }),
    );
    expect(
      screen.getByRole("textbox", { name: "Your answer" }),
    ).not.toHaveAccessibleDescription();
  });

  it("labels committed, denied, failed and unknown outcomes, and stops showing approvals once the wait ends", () => {
    const effects: TaskEffect[] = [
      {
        operationId: decisionApproval.operationId,
        tool: "record_decision",
        state: "succeeded",
        summary: "Liability cap marked Accepted",
      },
      {
        operationId: partyApproval.operationId,
        tool: "set_party",
        state: "denied",
        summary: "Confirmed party left unchanged",
      },
      {
        operationId: "1a3c5e7f-9b2d-4c6e-8a0b-3d5f7a9c1e4b",
        tool: "save_notes",
        state: "failed",
        summary: "Contract notes were not saved",
      },
      {
        operationId: "6c8e0a2b-4d6f-4e8a-9c1d-5f7b9d1e3a6c",
        tool: "calendar_send",
        state: "unknown",
        summary: "Invitation to the Client",
      },
    ];
    showTask({
      ...waiting,
      status: "stopping",
      message: "Stopping",
      approvals: [{ ...decisionApproval, decision: { approved: true } }],
      effects,
    });
    render(taskCard());
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    const items = within(
      screen.getByRole("heading", { name: "Changes" }).parentElement!,
    ).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Saved · Liability cap marked Accepted",
      "Denied · not made · Confirmed party left unchanged",
      "Failed · not made · Contract notes were not saved",
      "Outcome unknown · check it before trying again · Invitation to the Client",
    ]);
  });
});

const invitation: CalendarTaskApproval = {
  kind: "calendar",
  operationId: "5c7e9a1b-3d5f-4a7c-9e1b-4d6f8a0c2e5b",
  goalVersion: 2,
  expiresAt,
  cost: 0,
  tool: "send_invitation",
  draftId: "0f2b4d6e-8a1c-4e3f-9b5d-7c9e1a3b5d8f",
  account: {
    id: "2b4d6f8a-0c2e-4b5d-8f1a-3c5e7a9b1d4f",
    email: "owner@studio.test",
    send: true,
  },
  input: {
    title: "Contract review call",
    description: "Agenda:\n1. Liability cap\n\n2. Payment terms",
    attendees: ["client@example.test", "Counsel.Name+review@firm.example"],
    start: "2026-12-18T14:00:00+03:00",
    end: "2026-12-18T14:30:00+03:00",
    timeZone: "Europe/Istanbul",
  },
};
/** A calendar task's access, with the window and guests the composer's fields bound. */
const calendarInput = (
  mode: CalendarMode,
  patch: Partial<CalendarTask> = {},
): CalendarTask => ({
  account: invitation.account,
  mode,
  window: {
    start: invitation.input.start,
    end: invitation.input.end,
    timeZone: invitation.input.timeZone,
  },
  guests:
    mode === "availability"
      ? []
      : ["client@example.test", "counsel.name+review@firm.example"],
  ...patch,
});
const inviting: RunSnapshot = {
  ...waiting,
  input: {
    ...task.input,
    calendar: calendarInput("invite"),
  },
  message: "Waiting for your approval to send the invitation",
  approvals: [invitation],
};
const malformed = (patch: Record<string, unknown>) =>
  ({ ...invitation, ...patch }) as unknown as TaskApproval;
const withInput = (patch: Record<string, unknown>) =>
  malformed({ input: { ...invitation.input, ...patch } });
const expiredNote =
  "The approval window has ended. Refresh to see this task's latest state, then stop it or change its direction.";
const invitationIntro =
  "SignLoop checks your primary calendar again just before sending. If the slot is still free and the connection hasn't changed, approving adds this event and asks Google to email each guest. Otherwise nothing is sent. Google may add a Meet link if your Google Calendar settings add one automatically.";

describe("calendar invitation approvals", () => {
  // The card compares its expiry with the clock, so the clock stands a day before it.
  beforeEach(() => {
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the exact invitation, sender, calendar, times, guest access, expiry and cost", () => {
    showTask(inviting);
    render(taskCard());

    const group = screen.getByRole("group", {
      name: "An invitation needs your approval",
    });
    // Approving never adds the event by itself: the send rechecks the calendar first, and the
    // owner's own Google settings may add a Meet link the card doesn't show.
    expect(group).toHaveTextContent(invitationIntro);
    expect(group).not.toHaveTextContent("exactly as shown");
    // Contract copy would be false here, and a lone request carries no count.
    expect(group).not.toHaveTextContent("doesn't sign the contract");
    expect(group).not.toHaveTextContent("answered");

    const card = within(group).getByRole("region", {
      name: "Send calendar invitation",
    });
    expect(card).toHaveTextContent("Approval required");
    expect(value(card, "Title")!.textContent).toBe("Contract review call");
    // Plain text with its line breaks kept, never Markdown.
    const description = value(card, "Description")!;
    expect(description.textContent).toBe(invitation.input.description);
    expect(description).toHaveClass("whitespace-pre-wrap");
    expect(
      within(value(card, "Guests") as HTMLElement)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(invitation.input.attendees);
    expect(within(card).queryByRole("link")).not.toBeInTheDocument();
    expect(value(card, "When")!.textContent).not.toBe("");
    expect(value(card, "Start")!.textContent).toBe("2026-12-18T14:00:00+03:00");
    expect(value(card, "End")!.textContent).toBe("2026-12-18T14:30:00+03:00");
    expect(value(card, "Time zone")!.textContent).toBe("Europe/Istanbul");
    expect(value(card, "Google account")!.textContent).toBe(
      "owner@studio.test",
    );
    expect(value(card, "Calendar")).toHaveTextContent("Primary calendar");
    expect(value(card, "Guest access")).toHaveTextContent(
      "SignLoop asks Google to email this invitation to each guest. Guests can't invite others, change the event or see the guest list.",
    );
    expect(value(card, "Expires")).toHaveTextContent(
      `${new Date(expiresAt).toLocaleString()}. If you don't answer by then, nothing is sent.`,
    );
    expect(value(card, "Cost")).toHaveTextContent("No charge");
    expect(
      within(card).queryByText("Proposed", { selector: "dt" }),
    ).not.toBeInTheDocument();
    expect(card).not.toHaveTextContent(invitation.draftId);
    expect(card).not.toHaveTextContent(invitation.account.id);

    const send = within(card).getByRole("button", { name: "Send invitation" });
    expect(send).toBeEnabled();
    expect(send).toHaveAccessibleDescription(
      "Once sent, SignLoop can't take it back. To call the meeting off, cancel it in Google Calendar.",
    );
    expect(within(card).getByRole("button", { name: "Deny" })).toBeEnabled();
    expect(
      within(card).queryByRole("button", { name: /Approve/ }),
    ).not.toBeInTheDocument();
    // The wait is answered on the card; Stop and Change direction stay available.
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Change direction" }),
    ).toBeEnabled();
  });

  it("says when the invitation was proposed before the owner's latest update", () => {
    showTask({ ...inviting, approvals: [{ ...invitation, goalVersion: 1 }] });
    render(taskCard());
    const card = screen.getByRole("region", {
      name: "Send calendar invitation",
    });
    expect(value(card, "Proposed")).toHaveTextContent(
      "Before your latest update",
    );
  });

  it("sends only the operation and the answer, disables both buttons while sending, then moves focus to progress", async () => {
    let settle!: (ok: boolean) => void;
    const submit = vi.fn(
      () => new Promise<boolean>((resolve) => (settle = resolve)),
    );
    showTask(inviting, submit);
    const view = render(taskCard());

    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Send invitation" }),
    );
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({
      type: "approval",
      operationId: invitation.operationId,
      approved: true,
    });
    expect(screen.getByRole("button", { name: "Approving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    await act(async () => settle(true));

    // The approval command's own progress, before the send is claimed.
    showTask(
      {
        ...inviting,
        version: 4,
        status: "working",
        message: "Decisions saved. Continuing your task.",
        expiresAt: null,
        approvals: undefined,
      },
      submit,
    );
    view.rerender(taskCard());
    expect(
      screen.queryByRole("group", { name: /needs your approval/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("Decisions saved. Continuing your task."),
    ).toHaveFocus();
  });

  it("says an approved invitation is checked again before it is sent", () => {
    // An invitation is always the only request of its step, so the server moves on as soon as it
    // is answered; the answered card is shown only if a snapshot ever carries it.
    showTask({ ...inviting, approvals: [{ ...invitation, decision: { approved: true } }] });
    render(taskCard());
    const card = screen.getByRole("region", {
      name: "Send calendar invitation",
    });
    expect(card).toHaveTextContent("Answer recorded");
    expect(card).toHaveTextContent(
      "Approved. SignLoop checks your calendar again before sending.",
    );
    expect(card).not.toHaveTextContent("sends this invitation next");
    expect(within(card).queryByRole("button")).not.toBeInTheDocument();
  });

  it("denies with the operation alone", async () => {
    const submit = showTask(
      inviting,
      vi.fn(() => new Promise<boolean>(() => {})),
    );
    render(taskCard());
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Deny" }));
    expect(submit).toHaveBeenCalledWith({
      type: "approval",
      operationId: invitation.operationId,
      approved: false,
    });
    expect(screen.getByRole("button", { name: "Denying…" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Send invitation" }),
    ).toBeDisabled();
  });

  it("keeps focus and both buttons when an answer is refused", async () => {
    const submit = showTask(inviting, vi.fn().mockResolvedValue(false));
    const view = render(taskCard());
    const send = screen.getByRole("button", { name: "Send invitation" });
    await userEvent.setup({ delay: null }).click(send);
    expect(submit).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(send).toBeEnabled());
    showTask({ ...inviting, version: 4 }, submit);
    view.rerender(taskCard());
    expect(send).toHaveFocus();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it.each<[string, TaskApproval]>([
    [
      "the account lacks invitation permission",
      malformed({ account: { ...invitation.account, send: false } }),
    ],
    [
      "the account email is missing",
      malformed({ account: { ...invitation.account, email: "" } }),
    ],
    ["the draft is missing", malformed({ draftId: "" })],
    ["the tool is unknown", malformed({ tool: "update_event" })],
    ["it has a cost", malformed({ cost: 1 })],
    ["the expiry is unreadable", malformed({ expiresAt: "tomorrow" })],
    ["the title is empty", withInput({ title: " " })],
    [
      "the title reads differently from what is sent",
      withInput({ title: "Review ‮fdp.exe" }),
    ],
    ["the description is missing", withInput({ description: undefined })],
    ["the start has no offset", withInput({ start: "2026-12-18T14:00:00" })],
    [
      "the start has no seconds",
      withInput({ start: "2026-12-18T14:00+03:00" }),
    ],
    [
      "the end is not after the start",
      withInput({ end: "2026-12-18T14:00:00+03:00" }),
    ],
    ["the time zone is unknown", withInput({ timeZone: "Mars/Olympus" })],
    ["there are no guests", withInput({ attendees: [] })],
    [
      "a guest address isn't literal",
      withInput({ attendees: ["Client <client@example.test>"] }),
    ],
    [
      "a guest address hides a character",
      withInput({ attendees: ["client​@example.test"] }),
    ],
    [
      "a guest is listed twice",
      withInput({
        attendees: ["client@example.test", "Client@Example.test"],
      }),
    ],
  ])("offers only Deny when %s", async (_, approval) => {
    const submit = showTask({ ...inviting, approvals: [approval] });
    render(taskCard());
    const group = screen.getByRole("group", {
      name: "A change needs your approval",
    });
    expect(group).toHaveTextContent(
      "SignLoop makes only the changes you approve, exactly as shown.",
    );
    const unknown = within(group).getByRole("region", {
      name: "A change this page can't show",
    });
    expect(
      within(group).queryByRole("button", { name: /Send invitation|Approve/ }),
    ).not.toBeInTheDocument();
    await userEvent.setup({ delay: null }).click(
      within(unknown).getByRole("button", { name: "Deny" }),
    );
    expect(submit).toHaveBeenCalledWith({
      type: "approval",
      operationId: invitation.operationId,
      approved: false,
    });
  });

  it("offers only Deny for an invitation that shares its step with another request", () => {
    showTask({ ...waiting, approvals: [partyApproval, invitation] });
    render(taskCard());
    const group = screen.getByRole("group", {
      name: "2 changes need your approval",
    });
    expect(
      within(group).getByRole("region", {
        name: "A change this page can't show, change 2 of 2",
      }),
    ).toBeInTheDocument();
    expect(
      within(group).queryByRole("button", { name: /Send invitation/ }),
    ).not.toBeInTheDocument();
    // The contract change beside it is still shown in full.
    expect(
      within(group).getByRole("button", { name: "Approve change 1 of 2" }),
    ).toBeEnabled();
  });

  it("offers only Deny for an unknown kind of request on its own", async () => {
    const operationId = "3e5a7c9b-1d3f-4b5c-8e7a-9c1b3d5f7a2e";
    const submit = showTask({
      ...inviting,
      approvals: [
        {
          kind: "browser_submit",
          operationId,
          goalVersion: 2,
          expiresAt,
          cost: 0,
        } as unknown as TaskApproval,
      ],
    });
    render(taskCard());
    const group = screen.getByRole("group", {
      name: "A change needs your approval",
    });
    expect(group).not.toHaveTextContent("doesn't sign the contract");
    expect(group).not.toHaveTextContent("checks your primary calendar");
    const unknown = within(group).getByRole("region", {
      name: "A change this page can't show",
    });
    expect(within(unknown).getAllByRole("button")).toHaveLength(1);
    await userEvent.setup({ delay: null }).click(
      within(unknown).getByRole("button", { name: "Deny" }),
    );
    expect(submit).toHaveBeenCalledWith({
      type: "approval",
      operationId,
      approved: false,
    });
  });

  it("disables both answers and says nothing was sent once the approval has expired", () => {
    vi.setSystemTime(new Date(expiresAt));
    // The server read the task at the expiry.
    showTask({ ...inviting, asOf: expiresAt });
    render(taskCard());
    const card = screen.getByRole("region", {
      name: "Send calendar invitation",
    });
    const send = within(card).getByRole("button", { name: "Send invitation" });
    expect(send).toBeDisabled();
    // The card offers no answer, so it names the way on.
    expect(send).toHaveAccessibleDescription(expiredNote);
    expect(within(card).getByRole("button", { name: "Deny" })).toBeDisabled();
    expect(card).not.toHaveTextContent("can't take it back");
    // Focus moves only when it was on an answer.
    expect(
      within(card).getByRole("heading", { name: "Send calendar invitation" }),
    ).not.toHaveFocus();
    // The task itself can still be redirected or stopped.
    expect(
      screen.getByRole("button", { name: "Change direction" }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
  });

  it("disables both answers when the approval expires while shown, however far off it was", () => {
    const day = 86_400_000;
    vi.useFakeTimers();
    // Thirty days is longer than one setTimeout can wait (2^31 - 1 ms, about 24.9 days).
    const now = new Date(Date.parse(expiresAt) - 30 * day);
    vi.setSystemTime(now);
    showTask({ ...inviting, asOf: now.toISOString() });
    render(taskCard());
    const send = screen.getByRole("button", { name: "Send invitation" });
    const deny = screen.getByRole("button", { name: "Deny" });
    deny.focus();

    act(() => {
      vi.advanceTimersByTime(30 * day - 1);
    });
    expect(send).toBeEnabled();
    expect(deny).toBeEnabled();
    expect(deny).toHaveFocus();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(send).toBeDisabled();
    expect(deny).toBeDisabled();
    // Focus on a disabled answer would drop to the page, so it moves to the request's heading.
    expect(
      screen.getByRole("heading", { name: "Send calendar invitation" }),
    ).toHaveFocus();
    // Announced politely, as the description Send invitation already points to.
    expect(send).toHaveAccessibleDescription(expiredNote);
    expect(screen.getByText(expiredNote)).toHaveAttribute(
      "aria-live",
      "polite",
    );
  });

  it("keeps the answers while the server's clock leaves time, though this device's clock runs ahead", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    // The server read the task an hour behind this device's clock, 30 minutes before the expiry.
    showTask({
      ...inviting,
      asOf: "2026-12-15T09:00:00.000Z",
      approvals: [{ ...invitation, expiresAt: "2026-12-15T09:30:00.000Z" }],
    });
    render(taskCard());
    const send = screen.getByRole("button", { name: "Send invitation" });
    const deny = screen.getByRole("button", { name: "Deny" });
    expect(send).toBeEnabled();
    expect(deny).toBeEnabled();
    expect(send).not.toHaveAccessibleDescription(expiredNote);

    act(() => {
      vi.advanceTimersByTime(30 * 60_000 - 1);
    });
    expect(send).toBeEnabled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(send).toBeDisabled();
    expect(deny).toBeDisabled();
  });

  it("stops offering answers once the server's clock passed the expiry, though this device's clock runs behind", () => {
    // The server read the task an hour ahead of this device's clock, 30 minutes after the expiry.
    showTask({
      ...inviting,
      asOf: "2026-12-15T11:00:00.000Z",
      approvals: [{ ...invitation, expiresAt: "2026-12-15T10:30:00.000Z" }],
    });
    render(taskCard());
    const send = screen.getByRole("button", { name: "Send invitation" });
    expect(send).toBeDisabled();
    expect(send).toHaveAccessibleDescription(expiredNote);
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
  });
});

const sendEffect = (
  state: TaskEffect["state"],
  summary: string,
): TaskEffect => ({
  operationId: invitation.operationId,
  tool: "send_invitation",
  state,
  summary,
});
const inFlight = sendEffect(
  "executing",
  "Calendar invitation — sending now. SignLoop checks Google Calendar before doing anything else.",
);
const unknownSend = sendEffect(
  "unknown",
  "Outcome unknown. Check Google Calendar before trying again.",
);
/** The task once the owner approves, before the worker claims the send. */
const approved: RunSnapshot = {
  ...inviting,
  status: "working",
  message: "Decisions saved. Continuing your task.",
  expiresAt: null,
  approvals: undefined,
};
/** The claim's progress event, as the server records it. */
const sending: RunSnapshot = {
  ...approved,
  lastSeq: 5,
  message:
    "Sending the approved invitation. SignLoop checks Google Calendar before anything else.",
  effects: [inFlight],
};
const changes = () =>
  within(
    screen.getByRole("heading", { name: "Changes" }).parentElement!,
  ).getAllByRole("listitem");
/** Why a task whose invitation is decided takes no new direction, and no answer while it waits. */
const noDirection = (outcome: string) =>
  `${outcome}, so this task can’t take a new direction. Start a new task for a different invitation.`;
const noAnswer = (outcome: string) =>
  `${outcome}, so this task can’t take an answer or a new direction. Stop it, then start a new task for a different invitation.`;
const sentNote = noDirection("The invitation was sent");

describe("an approved invitation being sent", () => {
  it("withdraws Pause and Change direction from the claim's progress event until the outcome is read back", () => {
    const submit = showTask(approved);
    const view = render(taskCard());
    // Nothing is in flight yet, so the task can still be paused or redirected.
    expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Change direction" }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("heading", { name: "Changes" }),
    ).not.toBeInTheDocument();

    showTask(sending, submit);
    view.rerender(taskCard());
    expect(
      screen.getByText(sending.message).closest("[role=status]"),
    ).toHaveTextContent(`Working. ${sending.message}`);
    expect(changes().map((item) => item.textContent)).toEqual([
      "Sending · checking the result · Calendar invitation — sending now. SignLoop checks Google Calendar before doing anything else.",
    ]);
    // The server refuses both while the send may be in flight.
    expect(
      screen.queryByRole("button", { name: "Pause" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Change direction|Answer question/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Queue next" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();

    // An interrupted send's progress event: its outcome stays unknown until it is read back,
    // which the worker tries first. Until the task waits, the owner has nothing to check.
    showTask({ ...sending, lastSeq: 6, effects: [unknownSend] }, submit);
    view.rerender(taskCard());
    expect(
      screen.getByRole("button", { name: /^Working/ }),
    ).toBeInTheDocument();
    expect(changes().map((item) => item.textContent)).toEqual([
      "Outcome unknown · check it before trying again · Outcome unknown. Check Google Calendar before trying again.",
    ]);
    expect(
      screen.queryByRole("button", {
        name: /^Pause$|Change direction|Answer question|Check Google Calendar/,
      }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();

    // The read-back found nothing, so the task waits for the owner to check Google Calendar.
    showTask(
      {
        ...sending,
        version: 4,
        lastSeq: 7,
        status: "needs_input",
        message: "Outcome unknown. Check Google Calendar before trying again.",
        expiresAt,
        effects: [unknownSend],
      },
      submit,
    );
    view.rerender(taskCard());
    expect(
      screen.getByRole("button", { name: /^Outcome unknown/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Check Google Calendar" }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("button", {
        name: /^Pause$|Change direction|Answer question/,
      }),
    ).not.toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  // A snapshot sequence the server doesn't produce today, kept safe anyway: Resume leaves one
  // commit after the resumed task's send turns out unsettled, so focus it held isn't dropped.
  it("moves focus from Resume to progress when a resumed task's send is unsettled", () => {
    const submit = showTask({ ...sending, status: "paused", expiresAt, effects: [unknownSend] });
    const view = render(taskCard());
    screen.getByRole("button", { name: "Resume" }).focus();
    showTask({ ...sending, lastSeq: 9, effects: [unknownSend] }, submit);
    view.rerender(taskCard());
    expect(screen.queryByRole("button", { name: /^(Pause|Resume)$/ })).not.toBeInTheDocument();
    expect(screen.getByText(sending.message)).toHaveFocus();
  });

  it("returns focus to progress after queuing a follow-up while Change direction is withheld", async () => {
    const view: { current?: ReturnType<typeof render> } = {};
    const submit = vi.fn(async () => {
      // The snapshot that shows the queued follow-up arrives before the field closes.
      showTask({ ...sending, lastSeq: 9, queued: "Send the notes afterwards." }, submit);
      view.current!.rerender(taskCard());
      return true;
    });
    showTask(sending, submit);
    view.current = render(taskCard());
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Queue next" }));
    await userEvent.setup({ delay: null }).type(
      screen.getByRole("textbox", { name: "Next task · uses one request and the same time limit" }),
      "Send the notes afterwards.",
    );
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: /Add to queue/ }));
    expect(submit).toHaveBeenCalledWith({ type: "queue_next", text: "Send the notes afterwards." });
    expect(screen.queryByRole("button", { name: /Queue next|Change direction/ })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(sending.message)).toHaveFocus());
  });

  it("shows the send as in progress and offers no change of direction from then on", async () => {
    const submit = showTask(approved);
    const view = render(taskCard());
    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Change direction" }),
    );
    const update = screen.getByRole("textbox", {
      name: "Update the current task",
    });
    await userEvent.setup({ delay: null }).type(update, "Move it to Thursday");
    expect(update).toHaveFocus();

    showTask(sending, submit);
    view.rerender(taskCard());
    // The server refuses a change of direction while the send may be in flight.
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    // The focus the update held moves to progress rather than to the page.
    const progress = screen.getByText(sending.message);
    expect(progress).toHaveFocus();
    expect(
      screen.queryByRole("button", {
        name: /Change direction|Answer question/,
      }),
    ).not.toBeInTheDocument();
    // Only an unknown outcome, once the task waits, is checked by the owner.
    expect(
      screen.queryByRole("button", { name: "Check Google Calendar" }),
    ).not.toBeInTheDocument();
    // Pausing would abort the send and leave its outcome unknown, so the server refuses it too.
    expect(
      screen.queryByRole("button", { name: "Pause" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Queue next" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();

    const [item, ...rest] = within(
      screen.getByRole("heading", { name: "Changes" }).parentElement!,
    ).getAllByRole("listitem");
    expect(rest).toHaveLength(0);
    expect(item!.textContent).toBe(
      "Sending · checking the result · Calendar invitation — sending now. SignLoop checks Google Calendar before doing anything else.",
    );
    // A neutral tone: neither a failure nor an unknown outcome yet.
    expect(
      within(item!).getByText("Sending · checking the result"),
    ).toHaveClass("text-subtle-foreground");

    // Once the invitation is sent, the closed update stays closed and focus stays put. The server
    // accepts Pause again, but never a new direction: a task sends only one invitation.
    showTask(
      { ...sending, effects: [sendEffect("succeeded", "Calendar invitation sent")] },
      submit,
    );
    view.rerender(taskCard());
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(progress).toHaveFocus();
    expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
    expect(
      screen.queryByRole("button", {
        name: /Change direction|Answer question/,
      }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(sentNote)).toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  it("closes an open update when the send starts without moving focus held elsewhere", async () => {
    const submit = showTask(approved);
    const view = render(taskCard());
    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Change direction" }),
    );
    const stop = screen.getByRole("button", { name: "Stop" });
    stop.focus();

    showTask(sending, submit);
    view.rerender(taskCard());
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(stop).toHaveFocus();
  });

  it.each(["Pause", "Change direction"])(
    "moves the focus %s held to progress as the send's start withdraws it",
    (name) => {
      const submit = showTask(approved);
      const view = render(taskCard());
      const control = screen.getByRole("button", { name });
      control.focus();

      showTask(sending, submit);
      view.rerender(taskCard());
      expect(control).not.toBeInTheDocument();
      // Not dropped to the page: progress now says the invitation is being sent.
      expect(screen.getByText(sending.message)).toHaveFocus();
    },
  );

  it("keeps focus on Queue next when the send's start withdraws Pause and Change direction", () => {
    const submit = showTask(approved);
    const view = render(taskCard());
    const queue = screen.getByRole("button", { name: "Queue next" });
    queue.focus();

    showTask(sending, submit);
    view.rerender(taskCard());
    expect(
      screen.queryByRole("button", { name: "Pause" }),
    ).not.toBeInTheDocument();
    expect(queue).toHaveFocus();
  });

  it.each<[string, RunSnapshot["status"], TaskEffect, string, number]>([
    ["an unknown outcome the task waits on", "needs_input", unknownSend, "Outcome unknown", 1],
    ["an unknown outcome before the task waits", "working", unknownSend, "Working", 0],
    ["a send in flight while the task waits", "needs_input", inFlight, "Needs your input", 0],
  ])(
    "offers no pause or change of direction for %s, and the check only when it can be made",
    (_, status, effect, label, checks) => {
      showTask({ ...sending, status, effects: [effect] });
      render(taskCard());
      expect(
        screen.getByRole("button", { name: new RegExp(`^${label}`) }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", {
          name: /^Pause$|Change direction|Answer question/,
        }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryAllByRole("button", { name: "Check Google Calendar" }),
      ).toHaveLength(checks);
      expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    },
  );

  it("keeps Resume for a task paused while its send's outcome is unknown", async () => {
    // Pausing an unsettled send is refused now, but a task paused before that rule may still
    // wait. Resuming reads the event back before anything else.
    const submit = showTask({
      ...sending,
      status: "paused",
      message: "Paused. Resume within 24 hours.",
      expiresAt,
      effects: [unknownSend],
    });
    render(taskCard());
    expect(
      screen.queryByRole("button", {
        name: /Change direction|Answer question|Check Google Calendar/,
      }),
    ).not.toBeInTheDocument();
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Resume" }));
    expect(submit).toHaveBeenCalledWith({ type: "resume" });
  });

  it("checks Google Calendar for an unknown outcome with the operation alone", async () => {
    const submit = showTask({
      ...sending,
      status: "needs_input",
      effects: [unknownSend],
    });
    render(taskCard());
    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Check Google Calendar" }),
    );
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({
      type: "reconcile",
      operationId: invitation.operationId,
    });
  });
});

describe("a task whose invitation was sent, declined or refused", () => {
  const sent = sendEffect(
    "succeeded",
    "Google Calendar confirmed the event and was asked to notify the approved guests.",
  );
  const declined = sendEffect(
    "denied",
    "Calendar invitation — you declined it. Nothing was sent.",
  );
  const refused = sendEffect(
    "failed",
    "Your calendar was no longer free. The invitation was not sent.",
  );
  const outcomes: [string, TaskEffect, string][] = [
    ["sent", sent, "The invitation was sent"],
    ["declined", declined, "You declined the invitation"],
    ["refused", refused, "The invitation couldn’t be sent"],
  ];

  it.each(outcomes)(
    "keeps Pause but offers no change of direction once the invitation was %s",
    (_, effect, outcome) => {
      showTask({ ...approved, effects: [effect] });
      render(taskCard());
      // The server refuses every new direction once the task's one invitation is decided.
      expect(
        screen.queryByRole("button", {
          name: /Change direction|Answer question/,
        }),
      ).not.toBeInTheDocument();
      expect(screen.getByText(noDirection(outcome))).toBeInTheDocument();
      // It still accepts Pause, and the task can queue its next one or stop.
      expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Queue next" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    },
  );

  it.each(outcomes)(
    "offers no answer to a question once the invitation was %s, and names Stop as the way on",
    (_, effect, outcome) => {
      const submit = showTask({
        ...approved,
        status: "needs_input",
        message: "Should I find another time?",
        expiresAt,
        effects: [effect],
      });
      render(taskCard());
      expect(
        screen.getByRole("button", { name: /^Needs your input/ }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", {
          name: /Answer question|Change direction|^Pause$|Check Google Calendar/,
        }),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      expect(screen.getByText(noAnswer(outcome))).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
      expect(submit).not.toHaveBeenCalled();
    },
  );

  it("keeps Resume, but no change of direction, for a paused task whose invitation was sent", async () => {
    const submit = showTask({
      ...approved,
      status: "paused",
      message: "Paused. Resume within 24 hours.",
      expiresAt,
      effects: [sent],
    });
    render(taskCard());
    expect(
      screen.queryByRole("button", { name: /Change direction/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(sentNote)).toBeInTheDocument();
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Resume" }));
    expect(submit).toHaveBeenCalledWith({ type: "resume" });
  });

  it("says nothing about a new direction once the task is stopping", () => {
    showTask({
      ...approved,
      status: "stopping",
      message: "Stopping your task",
      effects: [sent],
    });
    render(taskCard());
    expect(screen.queryByText(sentNote)).not.toBeInTheDocument();
  });

  it("moves the focus Change direction held to progress when the invitation is refused before it is sent", () => {
    const submit = showTask(approved);
    const view = render(taskCard());
    const change = screen.getByRole("button", { name: "Change direction" });
    change.focus();

    // The send's recheck found the calendar busy, so nothing was ever claimed.
    const busy: RunSnapshot = {
      ...approved,
      lastSeq: 5,
      message: refused.summary,
      effects: [refused],
    };
    showTask(busy, submit);
    view.rerender(taskCard());
    expect(change).not.toBeInTheDocument();
    expect(screen.getByText(busy.message)).toHaveFocus();
    expect(
      screen.getByText(noDirection("The invitation couldn’t be sent")),
    ).toBeInTheDocument();
  });

  it("leaves the focus Pause holds in place when the invitation is sent", () => {
    const submit = showTask(approved);
    const view = render(taskCard());
    const pause = screen.getByRole("button", { name: "Pause" });
    pause.focus();

    showTask({ ...approved, lastSeq: 5, effects: [sent] }, submit);
    view.rerender(taskCard());
    expect(pause).toHaveFocus();
    expect(
      screen.queryByRole("button", { name: "Change direction" }),
    ).not.toBeInTheDocument();
  });

  it("closes an update left open when the owner declines the invitation, and moves its focus to progress", async () => {
    const submit = showTask(inviting);
    const view = render(taskCard());
    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Change direction" }),
    );
    await userEvent.setup({ delay: null }).type(
      screen.getByRole("textbox", { name: "Update the current task" }),
      "Move it to Thursday",
    );
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Deny" }));
    expect(submit).toHaveBeenCalledWith({
      type: "approval",
      operationId: invitation.operationId,
      approved: false,
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled(),
    );

    showTask({ ...approved, version: 4, effects: [declined] }, submit);
    view.rerender(taskCard());
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText(approved.message)).toHaveFocus();
    expect(
      screen.queryByRole("button", { name: "Change direction" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(noDirection("You declined the invitation")),
    ).toBeInTheDocument();
    expect(submit).toHaveBeenCalledTimes(1);
  });
});

describe("a calendar task's slot and guests", () => {
  const calendarTask = (calendar: CalendarTask): RunSnapshot => ({
    ...task,
    input: { ...task.input, text: "Contract review call.", calendar },
  });
  const openDetails = async () => {
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: /Task details/ }));
    return screen.getByRole("heading", { name: "Calendar" }).parentElement!;
  };

  it("shows the fixed slot on the meeting's own clock with its zone named, and the guests", async () => {
    showTask(
      calendarTask(
        calendarInput("invite", {
          // Late evening in Istanbul, where this test machine may be, but 10:00 in New York.
          window: {
            start: "2026-12-29T10:00:00-05:00",
            end: "2026-12-29T10:30:00-05:00",
            timeZone: "America/New_York",
          },
        }),
      ),
    );
    render(taskCard());
    const details = await openDetails();
    const [mode, when, guests] = within(details).getAllByRole("paragraph");
    expect(mode).toHaveTextContent("Invite after approval · owner@studio.test");
    expect(when).toHaveTextContent(/^When · .*10:00.*10:30.* \(America\/New_York\)$/);
    expect(when).not.toHaveTextContent("18:00");
    expect(when).not.toHaveTextContent("T10:00:00");
    // In the viewer's own locale. The text matcher collapses the range's thin spaces.
    const range = new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: "America/New_York",
    }).formatRange(
      new Date("2026-12-29T15:00:00Z"),
      new Date("2026-12-29T15:30:00Z"),
    );
    expect(when).toHaveTextContent(
      `When · ${range} (America/New_York)`.replace(/\s+/g, " "),
    );
    expect(guests).toHaveTextContent(
      "Guests · client@example.test, counsel.name+review@firm.example",
    );
  });

  it.each<[CalendarMode, string[]]>([
    ["draft", ["Private draft · owner@studio.test", "When ·", "Guest · client@example.test"]],
    ["availability", ["Check availability · owner@studio.test", "Checking ·"]],
  ])("names the %s mode, and only the guests a mode takes", async (mode, lines) => {
    showTask(
      calendarTask(
        calendarInput(mode, mode === "draft" ? { guests: ["client@example.test"] } : {}),
      ),
    );
    render(taskCard());
    const details = await openDetails();
    const paragraphs = within(details).getAllByRole("paragraph");
    expect(
      paragraphs.map((paragraph, index) =>
        paragraph.textContent!.slice(0, lines[index]?.length),
      ),
    ).toEqual(lines);
    expect(paragraphs[1]).toHaveTextContent("(Europe/Istanbul)");
  });

  it("adds no calendar details to a task without calendar access", async () => {
    showTask(task);
    render(taskCard());
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: /Task details/ }));
    expect(screen.getByRole("heading", { name: "Your request" })).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Calendar" }),
    ).not.toBeInTheDocument();
  });
});

describe("updating a calendar task", () => {
  const fixed =
    "The date, time, time zone and guests are fixed for this task. To change them, stop it and start a new one.";
  const text =
    " A message can change only the invitation’s title or description.";
  const veto =
    " “Draft only” or “don’t send” keeps it a private draft for good.";
  const calendarTask = (
    mode: CalendarMode,
    patch: Partial<RunSnapshot> = {},
  ): RunSnapshot => ({
    ...task,
    input: { ...task.input, calendar: calendarInput(mode) },
    ...patch,
  });
  const question = {
    status: "needs_input",
    message: "What should the invitation's title be?",
    expiresAt,
  } as const;
  const update = "Update the current task";

  it.each<[string, RunSnapshot, string, string, string]>([
    ["a working invite task", calendarTask("invite"), "Change direction", update, fixed + text + veto],
    [
      "a paused invite task",
      calendarTask("invite", { status: "paused", message: "Paused. Resume within 24 hours.", expiresAt }),
      "Change direction",
      update,
      fixed + text + veto,
    ],
    ["an invite task's question", calendarTask("invite", question), "Answer question", "Your answer", fixed + text + veto],
    [
      "an invite task waiting on its invitation",
      inviting,
      "Change direction",
      update,
      fixed + text + veto + " Sending requires a new approval.",
    ],
    ["a draft task", calendarTask("draft"), "Change direction", update, fixed + text],
    ["a draft task's question", calendarTask("draft", question), "Answer question", "Your answer", fixed + text],
    [
      "an availability task",
      calendarTask("availability"),
      "Change direction",
      update,
      "The date, time and time zone are fixed for this task. To change them, stop it and start a new one.",
    ],
    [
      "an availability task's question",
      calendarTask("availability", question),
      "Answer question",
      "Your answer",
      "The date, time and time zone are fixed for this task. To change them, stop it and start a new one.",
    ],
  ])(
    "says what a message can still change when updating %s",
    async (_, snapshot, trigger, field, note) => {
      showTask(snapshot);
      render(taskCard());
      await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: trigger }));
      expect(
        screen.getByRole("textbox", { name: field }),
      ).toHaveAccessibleDescription(note);
    },
  );

  it("promises only what the request rules do: “draft only” or “don’t send” keeps a private draft for good", () => {
    const run = (text: string, amendments: string[] = []) => ({
      input: { ...calendarTask("invite").input, text },
      work: { ...initialWork(), amendments },
      asOf: new Date(task.asOf),
    });
    const request = "Contract review call. Walk the client through the liability cap.";
    expect(calendarMode(run(request))).toBe("invite");
    expect(calendarMode(run(`Draft only. ${request}`))).toBe("draft");
    expect(calendarMode(run(request, ["Don’t send it."]))).toBe("draft");
    // Nothing lifts the veto, not even a later message that says to send it.
    expect(calendarMode(run(`Draft only. ${request}`, ["Send it."]))).toBe("draft");
    expect(calendarMode(run(request, ["Don’t send it.", "Send it now."]))).toBe("draft");
  });
});

describe("queuing the next task", () => {
  const nextTask = "Next task · uses one request and the same time limit";

  it("describes the field of a calendar task's next task as starting without calendar access", async () => {
    showTask({
      ...task,
      input: {
        ...task.input,
        calendar: calendarInput("invite"),
      },
    });
    render(taskCard());
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Queue next" }));
    expect(
      screen.getByRole("textbox", { name: nextTask }),
    ).toHaveAccessibleDescription("A queued task starts without calendar access.");
  });

  it("adds no calendar note to the next task of a task without calendar access", async () => {
    showTask(task);
    render(taskCard());
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Queue next" }));
    expect(
      screen.getByRole("textbox", { name: nextTask }),
    ).not.toHaveAccessibleDescription();
    expect(screen.queryByText(/calendar access/)).not.toBeInTheDocument();
  });
});
