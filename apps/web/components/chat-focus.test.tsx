import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatThreadFocus,
  ChatThreadMessage,
} from "@/lib/workspace-query-options";

vi.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ loading: false, user: { id: "user-1" } }),
}));
vi.mock("@/lib/privacy-consent", () => ({
  PRIVACY_CONSENT_EVENT: "signloop:privacy-consent-change",
  hasPrivacyConsent: () => true,
}));
vi.mock("@/lib/usage-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/usage-client")>()),
  useUsage: () => ({ data: enrolled ? { tasks: usageTasks ?? { automatic: true }, account: { remaining: 30 } } : undefined }),
  syncUsage: vi.fn(),
}));
vi.mock("@/lib/use-workspace-list", () => ({
  refreshWorkspaceList: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/components/landing-hero", () => ({ LandingHero: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("next/link", () => ({
  default: ({ children, href, className }: { children: ReactNode; href: string; className?: string }) => (
    <a href={href} className={className}>{children}</a>
  ),
}));

import { ChatPanel, contractChatDraft } from "@/components/chat-panel";

const threadId = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const contractId = "33333333-3333-4333-8333-333333333333";
const at = "2026-11-22T00:00:00.000Z";
const message = (
  id: string,
  position: number,
  role: "user" | "assistant",
  content: string,
): ChatThreadMessage => ({ id, position, role, content, createdAt: at });

let enrolled = false;
/** The usage response's task access for enrolled owners; the default when undefined. */
let usageTasks: Record<string, unknown> | undefined;
let threadMessages: ChatThreadMessage[];
let threadFocus: ChatThreadFocus | null;
let requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
/** Extra fields of the done event the chat API answers with. */
let doneExtra: Record<string, unknown>;

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  enrolled = false;
  usageTasks = undefined;
  requests = [];
  threadMessages = [];
  threadFocus = null;
  doneExtra = {};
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
      const method = init?.method ?? "GET";
      requests.push({
        url,
        method,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
      });
      if (url === "/api/chat/threads" && method === "POST")
        return respond({ data: { id: threadId } }, 201);
      if (url === `/api/chat/threads/${threadId}`)
        return respond({
          data: { id: threadId, title: "Lease", hasMore: false, messages: threadMessages, focus: threadFocus },
        });
      if (url === "/api/chat" && method === "POST") {
        const stored = [
          message("q", threadMessages.length + 1, "user", "question"),
          message("a", threadMessages.length + 2, "assistant", "Clause 9 allows it."),
        ];
        return new Response(
          `${JSON.stringify({
            type: "done",
            message: "Clause 9 allows it.",
            storedMessages: stored,
            persisted: true,
            mode: "chat",
            ...doneExtra,
          })}\n`,
          { headers: { "Content-Type": "application/x-ndjson" } },
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type PanelProps = Parameters<typeof ChatPanel>[0];

/** Selects the thread a first message creates, as the dashboard does. */
function Host(props: PanelProps) {
  const [selected, setSelected] = useState(props.selectedThreadId ?? null);
  return (
    <ChatPanel
      {...props}
      selectedThreadId={selected}
      onThreadSelected={setSelected}
    />
  );
}

function renderPanel(props: PanelProps) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <Host {...props} />
    </QueryClientProvider>,
  );
  return {
    ...view,
    rerenderPanel: (next: PanelProps) =>
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <Host {...next} />
        </QueryClientProvider>,
      ),
  };
}

// Await findByText without asserting on the element it returns: a reply first renders as plain
// text and is replaced once the lazily loaded Markdown renderer arrives, detaching that element.
const composer = () => screen.getByRole("textbox", { name: "Chat message" });
const chatPosts = () => requests.filter((request) => request.url === "/api/chat");

describe("choosing background work", () => {
  it("keeps temporary chat request-scoped until the owner copies just the draft", async () => {
    const copy = vi.fn();
    const text = "Create a PDF and a TXT.";
    enrolled = true;
    const user = userEvent.setup({ delay: null });
    const temporary = renderPanel({ temporary: true, onCopyDraft: copy });
    await user.type(composer(), text);
    expect(screen.queryByRole("combobox", { name: "Reply mode" })).toBeNull();
    expect(copy).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Copy to saved chat" }));
    expect(copy).toHaveBeenCalledExactlyOnceWith({ text, budget: 30 });
    temporary.unmount();
    renderPanel({ copiedDraft: copy.mock.calls[0]![0] });
    await waitFor(() => expect(composer()).toHaveValue(text));
    expect(screen.getByRole("combobox", { name: "Reply mode" })).toHaveValue("30");
    expect(requests).toEqual([]);
    await user.selectOptions(screen.getByRole("combobox", { name: "Reply mode" }), "short");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(chatPosts()).toHaveLength(1));
    expect(chatPosts()[0]!.body).toMatchObject({
      threadId, task: "short", messages: [{ role: "user", content: text }],
    });
  });

  it("moves only the completed turns with explicit consent and retries a lost reply with the same id", async () => {
    const copy = vi.fn();
    const promoted = vi.fn();
    enrolled = true;
    const baseFetch = globalThis.fetch;
    const saves: { promotionId: string; messages: unknown[] }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input !== "/api/chat/threads/promote") return baseFetch(input, init);
      const payload = JSON.parse(String(init?.body));
      saves.push(payload);
      if (saves.length === 1) throw Error("Response lost");
      return respond({ data: { id: payload.promotionId } }, 201);
    }));
    const user = userEvent.setup({ delay: null });
    const view = renderPanel({ temporary: true, onCopyDraft: copy, onPromotedThread: promoted });
    await user.type(composer(), "First question");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Clause 9 allows it.");
    const followUp = "Create a PDF and a TXT.";
    await user.type(composer(), followUp);
    const moveButton = screen.getByRole("button", { name: "Move conversation to saved chat" });
    expect(saves).toHaveLength(0);
    await user.click(moveButton);
    await screen.findByText(/Could not confirm the save/);
    expect(promoted).not.toHaveBeenCalled();
    expect(composer()).toHaveValue(followUp);
    await user.click(moveButton);
    const id = saves[0]!.promotionId;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(saves).toEqual(Array(2).fill({
      promotionId: id,
      messages: [
        { role: "user", content: "First question" },
        { role: "assistant", content: "Clause 9 allows it." },
      ],
    }));
    await waitFor(() => expect(promoted).toHaveBeenCalledExactlyOnceWith({
      threadId: id, draft: { text: followUp, budget: 30 },
    }));
    expect(copy).not.toHaveBeenCalled();
    view.unmount();
    threadMessages = [message("q", 1, "user", "First question"), message("a", 2, "assistant", "Clause 9 allows it.")];
    renderPanel({ selectedThreadId: threadId, copiedDraft: promoted.mock.calls[0]![0].draft });
    await screen.findByText("Clause 9 allows it.");
    await waitFor(() => expect(composer()).toHaveValue(followUp));
    expect(composer()).toHaveFocus();
    expect(screen.getByRole("combobox", { name: "Reply mode" })).toHaveValue("30");
    expect(chatPosts()).toHaveLength(1);
  });

  it("freezes the draft during a move and ignores a late success after a reset", async () => {
    enrolled = true;
    const baseFetch = globalThis.fetch;
    let finish!: () => void;
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input !== "/api/chat/threads/promote") return baseFetch(input, init);
      signal = init?.signal;
      const { promotionId } = JSON.parse(String(init?.body));
      return new Promise<Response>((resolve) => {
        finish = () => resolve(respond({ data: { id: promotionId } }, 201));
      });
    }));
    const props = { temporary: true, onCopyDraft: vi.fn(), onPromotedThread: vi.fn() };
    const user = userEvent.setup({ delay: null });
    const view = renderPanel(props);
    await user.type(composer(), "First question");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Clause 9 allows it.");
    await user.type(composer(), "Create a PDF and a TXT.");
    await user.click(screen.getByRole("button", { name: "Move conversation to saved chat" }));
    expect(composer()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Copy to saved chat" })).toBeDisabled();
    view.rerenderPanel({ ...props, temporarySessionKey: 1 });
    expect(signal?.aborted).toBe(true);
    finish();
    await user.type(composer(), "Replacement draft");
    expect(composer()).toHaveValue("Replacement draft");
    expect(props.onPromotedThread).not.toHaveBeenCalled();
    expect(chatPosts()).toHaveLength(1);
  });

  it("hides the offer while task starts are paused", async () => {
    enrolled = true;
    usageTasks = { automatic: false, paused: "closed" };
    renderPanel({ temporary: true, onCopyDraft: vi.fn(), onPromotedThread: vi.fn() });
    await userEvent.setup({ delay: null }).type(composer(), "Create a PDF and a TXT.");
    expect(screen.queryByRole("button", { name: "Copy to saved chat" })).toBeNull();
    expect(screen.queryByText("Background task options")).toBeNull();
  });

  it("lets the owner choose background work when a draft gets no suggestion", async () => {
    enrolled = true;
    usageTasks = { automatic: false };
    const copy = vi.fn();
    const move = vi.fn();
    const user = userEvent.setup({ delay: null });
    renderPanel({ temporary: true, onCopyDraft: copy, onPromotedThread: move });
    expect(screen.queryByText("Background task options")).toBeNull();
    await user.type(composer(), "First question");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Clause 9 allows it.");
    const text = "Please finish the list.";
    await user.type(composer(), text);
    const toggle = screen.getByText("Background task options");
    expect(toggle.closest("details")).not.toHaveAttribute("open");
    await user.click(toggle);
    expect(screen.getByRole("button", { name: "Move conversation to saved chat" })).toBeVisible();
    expect(screen.getByText(/30-minute limit/)).toBeVisible();
    expect(copy).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Copy to saved chat" }));
    expect(copy).toHaveBeenCalledExactlyOnceWith({ text, budget: 30 });
    expect(move).not.toHaveBeenCalled();
    expect(requests.map((r) => r.url)).toEqual(["/api/chat"]);
  });

  it("keeps the selector out of focused contract chat, including for enrolled owners", async () => {
    enrolled = true;
    renderPanel({ focusContract: { contractId, title: "Office lease" } });
    await waitFor(() => expect(composer()).toHaveValue(contractChatDraft("Office lease")));
    expect(screen.queryByRole("combobox", { name: "Reply mode" })).toBeNull();
    expect(requests).toEqual([]);
  });

  it.each([
    ["closed", "New background tasks are paused. Quick replies still work."],
    ["allowance", "Background tasks have used today’s allowance. Quick replies still work."],
  ])("offers only quick replies in a contract chat while starts are paused (%s)", async (paused, caption) => {
    enrolled = true;
    usageTasks = { automatic: true, contracts: true, paused };
    const user = userEvent.setup({ delay: null });
    renderPanel({ focusContract: { contractId, title: "Office lease" } });
    await waitFor(() => expect(composer()).toHaveValue(contractChatDraft("Office lease")));
    expect(screen.getByText(caption)).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Reply mode" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(chatPosts()).toHaveLength(1));
    expect(chatPosts()[0]!.body).toMatchObject({ task: "short" });
  });
});

describe("a new saved chat about a contract", () => {
  it("shows the contract and an editable draft, and sends nothing until the user presses Send", async () => {
    renderPanel({ focusContract: { contractId, title: "Office lease" } });

    await waitFor(() => expect(composer()).toHaveValue(contractChatDraft("Office lease")));
    expect(contractChatDraft("Office lease")).toBe("About “Office lease”: ");
    const link = screen.getByRole("link", { name: "Office lease" });
    expect(link).toHaveAttribute("href", `/contracts/${contractId}`);
    expect(link.parentElement).toHaveTextContent("About: Office lease");
    // No thread and no chat request exist yet.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toEqual([]);

    const user = userEvent.setup({ delay: null });
    await user.type(composer(), "can I end it early?");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(chatPosts()).toHaveLength(1));
    expect(requests[0]).toMatchObject({ url: "/api/chat/threads", method: "POST" });
    expect(chatPosts()[0]!.body).toMatchObject({
      threadId,
      focusContractId: contractId,
      messages: [{ role: "user", content: "About “Office lease”: can I end it early?" }],
    });
    // The new thread keeps the scope line.
    await screen.findByText("Clause 9 allows it.");
    expect(screen.getByRole("link", { name: "Office lease" })).toBeInTheDocument();
  });

  it("caches the newly persisted focus so reopening the thread after a panel remount keeps the About line", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <Host focusContract={{ contractId, title: "Office lease" }} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(composer()).toHaveValue(contractChatDraft("Office lease")));
    const user = userEvent.setup({ delay: null });
    await user.type(composer(), "can I end it early?");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Clause 9 allows it.");
    // Wait for the adapter's post-stream cache write to finish before remounting.
    await waitFor(() =>
      expect(
        queryClient.getQueryData<{ messages?: unknown[]; focus?: unknown }>([
          "chat-thread",
          threadId,
        ])?.messages,
      ).toHaveLength(2),
    );
    const fetchesBeforeRemount = requests.filter(
      (request) => request.url === `/api/chat/threads/${threadId}`,
    ).length;

    // Remount ChatPanel (as clicking New Chat does) and reopen the thread within the freshness window.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <Host key="remounted" selectedThreadId={threadId} />
      </QueryClientProvider>,
    );

    await screen.findByText("Clause 9 allows it.");
    expect(screen.getByRole("link", { name: "Office lease" })).toHaveAttribute(
      "href",
      `/contracts/${contractId}`,
    );
    // Served from the fresh cache without needing a refetch.
    expect(
      requests.filter((request) => request.url === `/api/chat/threads/${threadId}`),
    ).toHaveLength(fetchesBeforeRemount);
  });

  it("retries an empty thread detail when a focused first turn is stopped before headers arrive", async () => {
    const baseFetch = globalThis.fetch;
    let threadGetCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/chat" && method === "POST") {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
            );
          });
        }
        if (url === `/api/chat/threads/${threadId}`) {
          threadGetCount += 1;
          // Initial empty GETs before `persistInterruptedTurn` commits, then the persisted turn.
          const committed = threadGetCount >= 3;
          return respond({
            data: {
              id: threadId,
              title: "Lease",
              hasMore: false,
              messages: committed ? [message("q", 1, "user", "About “Office lease”: stop early")] : [],
              focus: committed ? { contractId, title: "Office lease" } : null,
            },
          });
        }
        return baseFetch(input, init);
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <Host focusContract={{ contractId, title: "Office lease" }} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(composer()).toHaveValue(contractChatDraft("Office lease")));
    const user = userEvent.setup({ delay: null });
    await user.type(composer(), "stop early");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await user.click(await screen.findByRole("button", { name: "Cancel generation" }));

    // Immediately remount and reopen while the server's interrupted save is still committing.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <Host key="reopened" selectedThreadId={threadId} />
      </QueryClientProvider>,
    );

    await waitFor(
      () =>
        expect(screen.getByRole("link", { name: "Office lease" })).toHaveAttribute(
          "href",
          `/contracts/${contractId}`,
        ),
      { timeout: 3000 },
    );
  });

  it("leaves a draft the user already started alone", async () => {
    const view = renderPanel({ focusContract: { contractId } });
    await waitFor(() => expect(composer()).toBeEnabled());
    const user = userEvent.setup({ delay: null });
    await user.type(composer(), "My own words");
    view.rerenderPanel({ focusContract: { contractId, title: "Office lease" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(composer()).toHaveValue("My own words");
  });

  it("says when the contract is not available, and sends an ordinary chat without a draft", async () => {
    renderPanel({ focusContract: { contractId, title: null } });

    await screen.findByText("This contract is not available, so this chat will not be about it.");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(composer()).toHaveValue("");

    const user = userEvent.setup({ delay: null });
    await user.type(composer(), "Hello");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(chatPosts()).toHaveLength(1));
    expect(chatPosts()[0]!.body).not.toHaveProperty("focusContractId");
    await screen.findByText("Clause 9 allows it.");
  });

  it("starts with an item's draft once it is built, and sends it only when the user presses Send", async () => {
    const itemDraft =
      "About “Office lease”: Explain the finding “Auto-renewal trap”: which clause it relies on, and what I should clarify before signing. Quote the clause, or say none was found.";
    // While the draft is still being built, the composer waits instead of taking the plain draft.
    const view = renderPanel({
      focusContract: { contractId, title: "Office lease" },
      focusDraft: null,
    });
    await waitFor(() => expect(composer()).toBeEnabled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(composer()).toHaveValue("");

    view.rerenderPanel({
      focusContract: { contractId, title: "Office lease" },
      focusDraft: itemDraft,
    });
    await waitFor(() => expect(composer()).toHaveValue(itemDraft));
    expect(screen.getByRole("link", { name: "Office lease" }).parentElement).toHaveTextContent(
      "About: Office lease",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toEqual([]);

    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(chatPosts()).toHaveLength(1));
    expect(chatPosts()[0]!.body).toMatchObject({
      threadId,
      focusContractId: contractId,
      messages: [{ role: "user", content: itemDraft }],
    });
    await screen.findByText("Clause 9 allows it.");
  });

  it("never applies an item's draft to temporary chat", async () => {
    renderPanel({
      temporary: true,
      focusContract: { contractId, title: "Office lease" },
      focusDraft: "About “Office lease”: Ask question 1",
    });
    await waitFor(() => expect(composer()).toBeEnabled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(composer()).toHaveValue("");
  });

  it("never applies a focus to temporary chat", async () => {
    renderPanel({ temporary: true, focusContract: { contractId, title: "Office lease" } });

    await waitFor(() => expect(composer()).toBeEnabled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(composer()).toHaveValue("");
    expect(screen.queryByText("About:")).not.toBeInTheDocument();
  });
});

describe("a reloaded saved chat about a contract", () => {
  it("shows its scope from the thread and keeps sending its focus on follow-ups", async () => {
    threadMessages = [
      message("q1", 1, "user", "What is the notice period?"),
      message("a1", 2, "assistant", "Sixty days."),
    ];
    threadFocus = { contractId, title: "Office lease" };
    renderPanel({ selectedThreadId: threadId });

    await screen.findByText("Sixty days.");
    expect(screen.getByRole("link", { name: "Office lease" })).toHaveAttribute(
      "href",
      `/contracts/${contractId}`,
    );
    // A reloaded thread gets no draft.
    expect(composer()).toHaveValue("");

    const user = userEvent.setup({ delay: null });
    await user.type(composer(), "And the deposit?");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(chatPosts()).toHaveLength(1));
    expect(chatPosts()[0]!.body).toMatchObject({ threadId, focusContractId: contractId });
    await screen.findByText("Clause 9 allows it.");
    // The saved turn updates the cached thread without dropping what it is about.
    expect(screen.getByRole("link", { name: "Office lease" })).toBeInTheDocument();
  });

  it("still opens once the contract is deleted, says so, and sends new turns unfocused", async () => {
    threadMessages = [
      message("q1", 1, "user", "What is the notice period?"),
      message("a1", 2, "assistant", "Sixty days."),
    ];
    threadFocus = { contractId, title: null };
    renderPanel({ selectedThreadId: threadId });

    await screen.findByText("Sixty days.");
    expect(
      screen.getByText(
        "The contract this chat was about is no longer available. New messages are not about it.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /lease/i })).not.toBeInTheDocument();

    const user = userEvent.setup({ delay: null });
    await user.type(composer(), "Anything else?");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(chatPosts()).toHaveLength(1));
    expect(chatPosts()[0]!.body).not.toHaveProperty("focusContractId");
    await screen.findByText("Clause 9 allows it.");
  });

  it("shows no scope line for an ordinary chat", async () => {
    threadMessages = [message("q1", 1, "user", "Hello"), message("a1", 2, "assistant", "Hi.")];
    renderPanel({ selectedThreadId: threadId });

    await screen.findByText("Hi.");
    expect(screen.queryByText("About:")).not.toBeInTheDocument();
  });
});

describe("quotation checks under a reply about a contract", () => {
  const quoteChecks = {
    contractId,
    revision: `sha256:${"b".repeat(64)}`,
    checks: [
      { quote: "Either party may end this lease on sixty days' notice", status: "found" },
      { quote: `The Tenant may leave at any time ${"and more ".repeat(30)}`, status: "not_found" },
    ],
  };

  function expectQuotationRows() {
    const list = screen.getByRole("list", { name: "Quotations" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Either party may end this lease on sixty days' notice");
    expect(rows[0]).toHaveTextContent("Found in the contract");
    expect(rows[1]).toHaveTextContent(
      "Not found in the contract: check the wording against the original",
    );
    // A long quotation is shortened in its row.
    expect(rows[1]!.querySelector("q")!.textContent!.endsWith("…")).toBe(true);
    expect(Array.from(rows[1]!.querySelector("q")!.textContent!).length).toBeLessThanOrEqual(160);
  }

  it("lists each stored check under its reply after a reload, and nothing under a reply without checks", async () => {
    threadMessages = [
      message("q1", 1, "user", "What is the notice period?"),
      { ...message("a1", 2, "assistant", "Sixty days."), quoteChecks } as ChatThreadMessage,
      message("q2", 3, "user", "Thanks"),
      message("a2", 4, "assistant", "You are welcome."),
    ];
    threadFocus = { contractId, title: "Office lease" };
    renderPanel({ selectedThreadId: threadId });

    await screen.findByText("You are welcome.");
    expectQuotationRows();
  });

  it("lists the checks a finished reply's done event carries", async () => {
    doneExtra = { quoteChecks };
    renderPanel({ focusContract: { contractId, title: "Office lease" } });
    await waitFor(() => expect(composer()).toHaveValue(contractChatDraft("Office lease")));

    const user = userEvent.setup({ delay: null });
    await user.type(composer(), "can I end it early?");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await screen.findByText("Clause 9 allows it.");
    await waitFor(() => expect(screen.getByRole("list", { name: "Quotations" })).toBeInTheDocument());
    expectQuotationRows();
  });

  it("shows no list for a reply whose done event has no checks", async () => {
    renderPanel({ focusContract: { contractId, title: "Office lease" } });
    await waitFor(() => expect(composer()).toHaveValue(contractChatDraft("Office lease")));

    const user = userEvent.setup({ delay: null });
    await user.type(composer(), "hello");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await screen.findByText("Clause 9 allows it.");
    expect(screen.queryByRole("list", { name: "Quotations" })).not.toBeInTheDocument();
  });

  it("replaces streamed draft text in the UI when a revision event arrives before done", async () => {
    const encoder = new TextEncoder();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const previousFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "/api/chat" && init?.method === "POST") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "application/x-ndjson" },
          });
        }
        return previousFetch(input, init);
      }),
    );

    renderPanel({ focusContract: { contractId, title: "Office lease" } });
    await waitFor(() => expect(composer()).toHaveValue(contractChatDraft("Office lease")));

    const user = userEvent.setup({ delay: null });
    await user.type(composer(), "what is the notice period?");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(streamController).toBeDefined());
    streamController.enqueue(
      encoder.encode(`${JSON.stringify({ type: "delta", text: "Draft with bad quote." })}\n`),
    );
    await screen.findByText("Draft with bad quote.");

    streamController.enqueue(
      encoder.encode(`${JSON.stringify({ type: "revision", text: "Verified sixty-day notice clause." })}\n`),
    );
    await screen.findByText("Verified sixty-day notice clause.");
    expect(screen.queryByText("Draft with bad quote.")).not.toBeInTheDocument();

    streamController.enqueue(
      encoder.encode(
        `${JSON.stringify({
          type: "done",
          message: "Verified sixty-day notice clause.",
          storedMessages: [
            message("q", 1, "user", "what is the notice period?"),
            message("a", 2, "assistant", "Verified sixty-day notice clause."),
          ],
          persisted: true,
          mode: "chat",
        })}\n`,
      ),
    );
    streamController.close();
    await screen.findByText("Verified sixty-day notice clause.");
    expect(screen.queryByText("Draft with bad quote.")).not.toBeInTheDocument();
  });
});
