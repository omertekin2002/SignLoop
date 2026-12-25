import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskAccess } from "@/lib/chat-runs/choice";
import type { RunSnapshot } from "@/lib/chat-runs/types";
import type { ChatThreadMessage } from "@/lib/workspace-query-options";

const { usage, useChatTask } = vi.hoisted(() => ({
  usage: { tasks: undefined as TaskAccess | undefined },
  useChatTask: vi.fn(),
}));
vi.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ loading: false, user: { id: "user-1" } }),
}));
vi.mock("@/lib/privacy-consent", () => ({
  PRIVACY_CONSENT_EVENT: "signloop:privacy-consent-change",
  hasPrivacyConsent: () => true,
}));
vi.mock("@/lib/usage-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/usage-client")>()),
  useUsage: () => ({
    data: {
      account: {
        limit: 30,
        used: 1,
        remaining: 29,
        resetAt: "2026-12-16T01:00:00.000Z",
      },
      shared: [],
      service: "available",
      ...(usage.tasks ? { tasks: usage.tasks } : {}),
    },
  }),
  syncUsage: vi.fn(),
}));
vi.mock("@/lib/use-workspace-list", () => ({
  refreshWorkspaceList: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/components/landing-hero", () => ({ LandingHero: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
// The card's live state is not under test: it shows one fixed snapshot.
vi.mock("@/components/use-chat-task", () => ({ useChatTask }));

import { ChatPanel } from "@/components/chat-panel";
import {
  EscalateReplyButton,
  escalationFailure,
} from "@/components/chat-escalation";
import { TaskRequestError } from "@/lib/chat-runs/client";

const threadId = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const turnId = "6f1c2b9e-8d4a-4b7c-9e2f-0a1b2c3d4e5f";
const messageId = "0d7f3a52-61c8-4b1e-8f0a-93b6c2d4e5f1";
const questionId = "5c2e9b10-7a34-4d6f-a1b2-c3d4e5f60718";
const runId = "2f6c8a1e-5b3d-4c7e-9a2f-1d4b6e8c0a35";
const at = "2026-12-16T00:00:00.000Z";
const receipt = { run: { id: runId, threadId, turnId, status: "starting" } };

const message = (
  id: string,
  position: number,
  role: "user" | "assistant",
  content: string,
  extra: Partial<ChatThreadMessage> = {},
): ChatThreadMessage => ({
  id,
  position,
  role,
  content,
  createdAt: at,
  ...extra,
});
const pausedThread = (reply: Partial<ChatThreadMessage> = {}) => [
  message(questionId, 1, "user", "Compare these three vendors.", { turnId }),
  message(messageId, 2, "assistant", "I read two of the pricing pages.", {
    paused: "out_of_time",
    ...reply,
  }),
];
const snapshot: RunSnapshot = {
  id: runId,
  threadId,
  turnId,
  version: 1,
  goalVersion: 1,
  lastSeq: 1,
  status: "starting",
  message: "Starting your task",
  input: {
    text: "Compare these three vendors.",
    files: [],
    budgetMinutes: 60,
    escalation: { messageId },
  },
  amendments: [],
  requirements: [],
  assumptions: [],
  files: [],
  sources: [],
  queued: null,
  remainingMs: 60 * 60_000,
  asOf: at,
  expiresAt: null,
};

const respond = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const refusal = (code: string, status = 409) =>
  respond({ error: "Server wording that the dialog replaces.", code }, status);

type Thread = {
  messages: ChatThreadMessage[];
  activeRun?: { id: string; turnId: string };
};
let thread: Thread;
let escalations: { url: string; body: unknown }[];
let escalation: () => Response | Promise<Response>;

beforeEach(() => {
  usage.tasks = { automatic: false, escalation: true };
  escalations = [];
  escalation = () => respond(receipt, 202);
  useChatTask.mockReturnValue({
    state: { task: snapshot, received: Date.now() },
    connection: undefined,
    feedback: undefined,
    pending: undefined,
    submit: vi.fn(),
    retry: vi.fn(),
  });
  // assistant-ui's viewport measures and scrolls, which jsdom does not implement.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollTo = () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `/api/chat/threads/${threadId}`)
        return respond({
          data: {
            id: threadId,
            title: "Vendors",
            hasMore: false,
            focus: null,
            plan: null,
            ...thread,
          },
        });
      if (url.endsWith("/escalate") && init?.method === "POST") {
        escalations.push({ url, body: JSON.parse(String(init.body)) });
        return escalation();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function renderButton(onStarted = vi.fn()) {
  render(
    <>
      <EscalateReplyButton
        threadId={threadId}
        messageId={messageId}
        turnId={turnId}
        onStarted={onStarted}
      />
      <button type="button">Elsewhere</button>
    </>,
  );
  return onStarted;
}
const trigger = () =>
  screen.getByRole("button", { name: "Continue in background" });
const open = async () => {
  await userEvent.setup({ delay: null }).click(trigger());
  return screen.findByRole("dialog", { name: "Continue in the background?" });
};
const confirm = (dialog: HTMLElement) =>
  within(dialog).getByRole("button", { name: "Continue in background" });

describe("the Continue in background dialog", () => {
  it("explains the task, offers 30 or 60 minutes and starts it with the chosen limit", async () => {
    const onStarted = renderButton();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const dialog = await open();
    expect(dialog).toHaveAccessibleDescription(
      "SignLoop keeps working on this request for up to the time you choose, even if you close the app. It starts from the steps this reply already finished and doesn’t use another request. Pages are read again before they’re cited, and the answer is checked before it replaces this reply. If the task can’t finish, this reply stays and you can still continue it.",
    );
    const limits = within(dialog).getByRole("group", { name: "Time limit" });
    const [thirty, sixty] = within(limits).getAllByRole("radio");
    expect(within(limits).getAllByRole("radio")).toHaveLength(2);
    expect(thirty).toHaveAccessibleName("30 minutes");
    expect(sixty).toHaveAccessibleName("60 minutes");
    expect(thirty).toBeChecked();
    expect(escalations).toEqual([]);

    // The radios are one keyboard group: an arrow key moves the choice.
    thirty!.focus();
    await userEvent.setup({ delay: null }).keyboard("{ArrowRight}");
    expect(sixty).toBeChecked();
    expect(thirty).not.toBeChecked();
    await userEvent.setup({ delay: null }).keyboard("{Enter}");

    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
    expect(onStarted).toHaveBeenCalledWith(receipt.run);
    expect(escalations).toEqual([
      {
        url: `/api/chat/threads/${threadId}/escalate`,
        body: { messageId, turnId, budgetMinutes: 60 },
      },
    ]);
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    // The panel replaces the trigger with the task card, so focus is not sent back to it.
    expect(trigger()).not.toHaveFocus();
  });

  it("closes on Cancel and on Escape without a request, returning focus to its trigger", async () => {
    const onStarted = renderButton();
    await userEvent.setup({ delay: null }).click(
      within(await open()).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(trigger()).toHaveFocus();
    await open();
    await userEvent.setup({ delay: null }).keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(trigger()).toHaveFocus();
    expect(escalations).toEqual([]);
    expect(onStarted).not.toHaveBeenCalled();
  });

  it("shows Starting… and ignores a second press and Escape while the request is in flight", async () => {
    let finish!: (response: Response) => void;
    escalation = () => new Promise<Response>((resolve) => (finish = resolve));
    const onStarted = renderButton();
    const dialog = await open();
    await userEvent.setup({ delay: null }).click(confirm(dialog));
    const busy = await within(dialog).findByRole("button", {
      name: "Starting…",
    });
    expect(busy).toBeDisabled();
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toBeDisabled();
    for (const radio of within(dialog).getAllByRole("radio"))
      expect(radio).toBeDisabled();
    await userEvent.setup({ delay: null }).keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(escalations).toHaveLength(1);
    finish(respond(receipt, 202));
    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["closed", 409, "New background tasks are paused. Use Continue instead."],
    [
      "exhausted",
      429,
      "Background tasks have used today’s allowance. Use Continue instead.",
    ],
    [
      "ineligible",
      409,
      "This reply can’t move to the background. Use Continue instead.",
    ],
    [
      "unavailable",
      409,
      "This reply can’t move to the background. Use Continue instead.",
    ],
    ["conflict", 409, "This reply has changed. Reload the chat and try again."],
    ["stale", 409, "Unable to start the task right now. Please retry."],
  ])(
    "explains a %s refusal in the dialog and lets the owner retry",
    async (code, status, text) => {
      escalation = () => refusal(code, status);
      const onStarted = renderButton();
      const dialog = await open();
      await userEvent.setup({ delay: null }).click(confirm(dialog));
      const alert = await within(dialog).findByRole("alert");
      expect(alert).toHaveTextContent(text);
      expect(alert).not.toHaveTextContent("Server wording");
      expect(onStarted).not.toHaveBeenCalled();
      expect(confirm(dialog)).toBeEnabled();

      escalation = () => respond(receipt, 202);
      await userEvent.setup({ delay: null }).click(confirm(dialog));
      await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
      expect(escalations).toHaveLength(2);
    },
  );

  it("treats a failed request, a missing task and a malformed receipt as a retryable failure", async () => {
    const generic = "Unable to start the task right now. Please retry.";
    const failures: (() => Response | Promise<Response>)[] = [
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => respond({ error: "Task not found." }, 404),
      () =>
        respond(
          { error: "Unable to check the task right now. Please retry." },
          503,
        ),
      () => respond({ run: { ...receipt.run, turnId: questionId } }, 202),
      () => respond({ run: { ...receipt.run, status: "moved" } }, 202),
      () => respond({}, 202),
    ];
    const onStarted = renderButton();
    const dialog = await open();
    for (const [index, failure] of failures.entries()) {
      escalation = failure;
      await userEvent.setup({ delay: null }).click(confirm(dialog));
      await waitFor(() => expect(escalations).toHaveLength(index + 1));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(
        generic,
      );
      await waitFor(() => expect(confirm(dialog)).toBeEnabled());
    }
    expect(onStarted).not.toHaveBeenCalled();
    expect(
      escalationFailure(
        new TaskRequestError(
          "Your session has expired. Sign in to continue.",
          401,
        ),
      ),
    ).toBe("Your session has expired. Sign in to continue.");
    // A reopened dialog starts without the earlier error.
    await userEvent.setup({ delay: null }).click(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );
    expect(within(await open()).queryByRole("alert")).not.toBeInTheDocument();
  });
});

function renderThread() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ChatPanel selectedThreadId={threadId} />
    </QueryClientProvider>,
  );
  return queryClient;
}
const notice = async () =>
  (await screen.findByText(/Paused: out of time\./)).closest(
    "[role=status]",
  ) as HTMLElement;
const MOVED = "Moved to a background task. Follow its progress below.";

describe("a paused reply in the chat", () => {
  it("offers Continue in background beside Continue, and moves the reply to a task card that takes focus", async () => {
    thread = { messages: pausedThread() };
    renderThread();
    const paused = await notice();
    expect(
      within(paused)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Continue", "Continue in background"]);

    await userEvent.setup({ delay: null }).click(
      within(paused).getByRole("button", { name: "Continue in background" }),
    );
    const dialog = await screen.findByRole("dialog");
    // What the server stores once the request commits.
    escalation = () => {
      thread = {
        activeRun: { id: runId, turnId },
        messages: pausedThread({ paused: undefined, escalated: { runId } }),
      };
      return respond(receipt, 202);
    };
    await userEvent.setup({ delay: null }).click(confirm(dialog));

    const card = await screen.findByRole("region", { name: "Background task" });
    const progress = within(card).getByText("Starting your task");
    await waitFor(() =>
      expect(progress.closest("[role=status]")).toHaveFocus(),
    );
    expect(escalations).toEqual([
      {
        url: `/api/chat/threads/${threadId}/escalate`,
        body: { messageId, turnId, budgetMinutes: 30 },
      },
    ]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // The reply stays, with a status line in place of both buttons.
    expect(
      screen.getByText("I read two of the pricing pages."),
    ).toBeInTheDocument();
    const moved = await screen.findByText(MOVED);
    expect(moved).toHaveAttribute("role", "status");
    expect(screen.queryByText(/Paused: out of time/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Continue" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Continue in background" }),
    ).not.toBeInTheDocument();
    expect(useChatTask).toHaveBeenCalledWith(
      threadId,
      runId,
      expect.any(Function),
      expect.any(Function),
    );
    // Focus stays on the card after the thread is read again.
    await waitFor(() => expect(screen.getAllByText(MOVED)).toHaveLength(1));
    expect(progress.closest("[role=status]")).toHaveFocus();
  });

  it("shows the moved line and the card on another device, without taking focus", async () => {
    thread = {
      activeRun: { id: runId, turnId },
      messages: pausedThread({ paused: undefined, escalated: { runId } }),
    };
    renderThread();
    expect(await screen.findByText(MOVED)).toBeInTheDocument();
    const card = await screen.findByRole("region", { name: "Background task" });
    expect(
      within(card).getByText("Starting your task").closest("[role=status]"),
    ).not.toHaveFocus();
    expect(
      screen.queryByRole("button", { name: "Continue" }),
    ).not.toBeInTheDocument();
  });

  it("does not call an ordinary task's finished turn moved", async () => {
    thread = {
      messages: [
        message(questionId, 1, "user", "Compare these three vendors.", {
          turnId,
        }),
        message(messageId, 2, "assistant", "Here is the comparison."),
      ],
    };
    renderThread();
    expect(
      await screen.findByText("Here is the comparison."),
    ).toBeInTheDocument();
    expect(screen.queryByText(MOVED)).not.toBeInTheDocument();
  });

  it.each<[string, () => void]>([
    [
      "the deployment does not offer it",
      () => (usage.tasks = { automatic: false }),
    ],
    ["tasks are unavailable", () => (usage.tasks = undefined)],
    [
      "new tasks are paused",
      () =>
        (usage.tasks = {
          automatic: false,
          escalation: true,
          paused: "closed",
        }),
    ],
    [
      "the allowance is used up",
      () =>
        (usage.tasks = {
          automatic: false,
          escalation: true,
          paused: "allowance",
        }),
    ],
    [
      "the reply's task already ended without an answer",
      () =>
        (thread = {
          messages: pausedThread({ escalated: { runId, status: "blocked" } }),
        }),
    ],
    [
      "the question has no turn ID",
      () =>
        (thread = {
          messages: [
            message(questionId, 1, "user", "Compare these three vendors."),
            pausedThread()[1]!,
          ],
        }),
    ],
  ])("offers only Continue when %s", async (_name, arrange) => {
    thread = { messages: pausedThread() };
    arrange();
    renderThread();
    const paused = await notice();
    expect(
      within(paused)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Continue"]);
    expect(screen.queryByText(MOVED)).not.toBeInTheDocument();
  });

  it("offers nothing on an older paused reply", async () => {
    thread = {
      messages: [
        ...pausedThread(),
        message("later-question", 3, "user", "Thanks.", {
          turnId: "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        }),
        message("later-reply", 4, "assistant", "You're welcome."),
      ],
    };
    renderThread();
    expect(
      await screen.findByText(
        "This reply ran out of time and was not continued.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Continue in background" }),
    ).not.toBeInTheDocument();
  });
});
