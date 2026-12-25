import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatPlan } from "@/lib/chat-plan";
import type { ChatThreadMessage } from "@/lib/workspace-query-options";

vi.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ loading: false, user: { id: "user-1" } }),
}));
vi.mock("@/lib/privacy-consent", () => ({
  PRIVACY_CONSENT_EVENT: "signloop:privacy-consent-change",
  hasPrivacyConsent: () => true,
}));
vi.mock("@/lib/usage-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/usage-client")>()),
  useUsage: () => ({ data: undefined }),
  syncUsage: vi.fn(),
}));
vi.mock("@/lib/use-workspace-list", () => ({
  refreshWorkspaceList: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/components/landing-hero", () => ({ LandingHero: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import { ChatPanel } from "@/components/chat-panel";

const threadId = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const turnId = "6f1c2b9e-8d4a-4b7c-9e2f-0a1b2c3d4e5f";
const at = "2026-12-14T00:00:00.000Z";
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

const startedPlan: ChatPlan = {
  items: [
    { text: "Read the payment clause", status: "done" },
    { text: "Check the renewal notice", status: "in_progress" },
    { text: "Draft the questions", status: "pending" },
  ],
  updatedAt: at,
};
const finishedPlan: ChatPlan = {
  items: startedPlan.items.map((item) => ({
    ...item,
    status: "done" as const,
  })),
  updatedAt: "2026-12-14T00:01:00.000Z",
};

let threadMessages: ChatThreadMessage[];
let threadPlan: ChatPlan | null;
let chatRequests: Record<string, unknown>[];
let chatResponse: () => Response;

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function ndjson(...events: unknown[]) {
  return new Response(
    events.map((event) => `${JSON.stringify(event)}\n`).join(""),
    {
      headers: { "Content-Type": "application/x-ndjson" },
    },
  );
}

beforeEach(() => {
  chatRequests = [];
  threadPlan = null;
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
            title: "Lease",
            hasMore: false,
            messages: threadMessages,
            focus: null,
            plan: threadPlan,
          },
        });
      if (url === "/api/chat" && init?.method === "POST") {
        chatRequests.push(
          JSON.parse(String(init.body)) as Record<string, unknown>,
        );
        return chatResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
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

describe("resuming a batch of approvals", () => {
  it("refreshes an earlier approved contract when the last request is denied", async () => {
    const first = "ABCDEF12-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    threadMessages = [
      message("question", 1, "user", "Update both contracts.", { turnId }),
      message("pending", 2, "assistant", "", {
        pendingApprovals: [
          {
            tool: "save_notes",
            approvalId: "notes",
            contractTitle: "First contract",
            input: {
              contractId: first,
              openQuestions: "What is the fee?",
              acceptanceReasons: "",
            },
            decision: { approved: true },
          },
          {
            tool: "set_party",
            approvalId: "party",
            contractTitle: "Second contract",
            input: { contractId: second, party: "The Client" },
          },
        ],
      }),
    ];
    const text = "I saved only your notes.";
    chatResponse = () =>
      ndjson({
        type: "done",
        message: text,
        persisted: true,
        mode: "chat",
        storedMessages: [message("pending", 2, "assistant", text)],
      });
    const client = renderThread();
    const key = ["contract-notes", first.toLowerCase()];
    client.setQueryData(key, { openQuestions: "Old note" });
    client.setQueryData(["contract", second], { title: "Second contract" });
    await userEvent.setup({ delay: null }).click(await screen.findByRole("button", { name: "Deny" }));
    await screen.findByText(text);
    expect(chatRequests).toEqual([
      {
        threadId,
        approval: { approvalId: "party", approved: false },
        stream: true,
      },
    ]);
    await waitFor(() =>
      expect(client.getQueryState(key)?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(["contract", second])?.isInvalidated).toBe(
      false,
    );
    expect(
      screen.queryByRole("button", { name: "Approve" }),
    ).not.toBeInTheDocument();
  });
});

describe("a reply paused because it ran out of time", () => {
  it("keeps an unsaved continuation visible until the user restores the saved chat", async () => {
    threadMessages = [
      message("question", 1, "user", "Check my lease.", { turnId }),
      message("paused", 2, "assistant", "", { paused: "out_of_time" }),
    ];
    chatResponse = () =>
      ndjson({
        type: "done",
        message: "Your unsaved reply.",
        persisted: false,
        mode: "chat",
      });
    renderThread();
    await userEvent.setup({ delay: null }).click(
      await screen.findByRole("button", { name: "Continue" }),
    );
    const restore = await screen.findByRole("button", {
      name: "Restore saved chat",
    });
    expect(screen.getByText("Your unsaved reply.")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Continue" }),
    ).not.toBeInTheDocument();
    await userEvent.setup({ delay: null }).click(restore);
    expect(
      await screen.findByRole("button", { name: "Continue" }),
    ).toBeEnabled();
  });

  it("offers Continue, which resumes the turn in place and streams the plan", async () => {
    threadMessages = [
      message("question", 1, "user", "Check my lease before I sign.", {
        turnId,
      }),
      message("paused", 2, "assistant", "I have read the payment clause", {
        paused: "out_of_time",
      }),
    ];
    threadPlan = startedPlan;
    chatResponse = () =>
      ndjson(
        { type: "plan", plan: finishedPlan },
        { type: "delta", delta: "All three steps are done." },
        {
          type: "done",
          message: "All three steps are done.",
          storedMessages: [
            message("paused", 2, "assistant", "All three steps are done."),
          ],
          persisted: true,
          mode: "chat",
          plan: finishedPlan,
        },
      );
    renderThread();

    const notice = (await screen.findByText(/Paused: out of time\./)).closest(
      "[role=status]",
    ) as HTMLElement;
    expect(notice).toHaveTextContent(
      "Paused: out of time. Continue to let it finish from where it stopped.",
    );
    // The saved plan sits above the composer, collapsed to its progress and current step.
    const plan = screen.getByRole("region", { name: "Plan" });
    expect(plan).toHaveTextContent("1 of 3 done");
    expect(plan).toHaveTextContent("Check the renewal notice");

    await userEvent.setup({ delay: null }).click(
      within(notice).getByRole("button", { name: "Continue" }),
    );

    await waitFor(() => expect(chatRequests).toHaveLength(1));
    // Continue names the thread only: the server finds the paused reply itself.
    expect(chatRequests[0]).toEqual({ threadId, continue: true, stream: true });
    await screen.findByText("All three steps are done.");
    expect(screen.queryByText(/Paused: out of time/)).not.toBeInTheDocument();
    expect(
      screen.queryByText("I have read the payment clause"),
    ).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Plan" })).toHaveTextContent(
        "3 of 3 done",
      ),
    );
  });

  it("shows why Continue failed and keeps the reply paused", async () => {
    threadMessages = [
      message("question", 1, "user", "Check my lease before I sign.", {
        turnId,
      }),
      message("paused", 2, "assistant", "", { paused: "out_of_time" }),
    ];
    chatResponse = () =>
      respond(
        { error: "There is no paused reply to continue in this chat." },
        409,
      );
    renderThread();

    const notice = (await screen.findByText(/Paused: out of time\./)).closest(
      "[role=status]",
    ) as HTMLElement;
    await userEvent.setup({ delay: null }).click(
      within(notice).getByRole("button", { name: "Continue" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "There is no paused reply to continue in this chat.",
    );
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
  });

  it("says an older paused reply was not continued, without offering Continue", async () => {
    threadMessages = [
      message("question", 1, "user", "Check my lease before I sign.", {
        turnId,
      }),
      message("paused", 2, "assistant", "I have read the payment clause", {
        paused: "out_of_time",
      }),
      message("follow-up", 3, "user", "Never mind, what is the rent?"),
      message("answer", 4, "assistant", "The rent is 1,200 a month."),
    ];
    renderThread();

    await screen.findByText("The rent is 1,200 a month.");
    expect(
      screen.getByText("This reply ran out of time and was not continued."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Paused: out of time/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Continue" }),
    ).not.toBeInTheDocument();
    // No plan was saved with this chat.
    expect(
      screen.queryByRole("region", { name: "Plan" }),
    ).not.toBeInTheDocument();
  });
});
