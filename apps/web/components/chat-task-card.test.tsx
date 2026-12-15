import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { TaskApproval, TaskEffect } from "@/lib/chat-approval";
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

    await userEvent.click(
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

    await userEvent.click(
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

    await userEvent.click(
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
    await userEvent.click(approve);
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
    await userEvent.click(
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
    await userEvent.click(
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
    await userEvent.click(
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
