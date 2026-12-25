import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  call,
  createTurnServer,
  ids,
  json,
  liveTurn,
  message,
  openStream,
  settled,
  type TurnServer,
} from "./chat-turn-test-server";
import type { LiveTurn, QueuedMessage } from "@/lib/chat-turn-events";

// What an owner can do while a reply works: add to it, line up messages, answer it and decide.

const state = vi.hoisted(() => ({ usage: undefined as unknown }));
vi.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ loading: false, user: { id: "user-1" } }),
}));
vi.mock("@/lib/privacy-consent", () => ({
  PRIVACY_CONSENT_EVENT: "signloop:privacy-consent-change",
  hasPrivacyConsent: () => true,
}));
vi.mock("@/lib/usage-client", async (original) => ({
  ...(await original<typeof import("@/lib/usage-client")>()),
  useUsage: () => ({ data: state.usage }),
  syncUsage: vi.fn(),
}));
vi.mock("@/lib/use-workspace-list", () => ({ refreshWorkspaceList: vi.fn().mockResolvedValue(undefined) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
import { ChatPanel } from "@/components/chat-panel";

const usage = (turns: object = {}) => ({
  account: { limit: 30, used: 1, remaining: 29, resetAt: "2099-01-01T00:00:00Z", concurrency: { limit: 4, inUse: 0 } },
  service: "ok", shared: [], turns,
});
let server: TurnServer;
beforeEach(() => {
  state.usage = usage();
  server = createTurnServer();
  vi.stubGlobal("fetch", server.fetch);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function Host() {
  const [selected, setSelected] = useState<string | null>(ids.thread);
  return <ChatPanel active selectedThreadId={selected} onThreadSelected={setSelected} />;
}
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Host />
    </QueryClientProvider>,
  );
// Passes time at once instead of waiting for it.
async function withFakeClock(run: (advance: (ms: number) => Promise<void>) => Promise<void>) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await run((ms) => act(async () => void (await vi.advanceTimersByTimeAsync(ms))));
  } finally {
    vi.useRealTimers();
  }
}
const box = () => screen.getByRole("textbox", { name: "Chat message" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const question = message("q", 1, "user", "What changed?", { turnId: ids.turn });
const liveChat = (change: Partial<LiveTurn> = {}, queue?: QueuedMessage[]) =>
  server.chat({
    messages: [question],
    liveTurn: liveTurn({ answerText: "So far", ...change }),
    activeRun: { id: ids.run, turnId: ids.turn },
    ...(queue ? { queue } : {}),
  });
const base = { goalVersion: 0, expiresAt: "2099-01-01T00:00:00.000Z", cost: 0 as const };
const op = (n: number) => `0f0e0d0c-0b0a-4908-8706-05040302010${n}`;
const notes = (n: number) => ({
  ...base, operationId: op(n), kind: "contract" as const, tool: "save_notes" as const, contractTitle: "Lease",
  input: { contractId: ids.contract, acceptanceReasons: "", openQuestions: `Question ${n}`, expectedUpdatedAt: null },
});
const receipt = (status = "working", extra = {}) => json({ ok: true, seq: 9, status, ...extra });
const queued = (n: number, change: Partial<QueuedMessage> = {}): QueuedMessage => ({
  id: op(n), text: `Queued ${n}`, files: [], ...change,
});

describe("a message sent while a reply works", () => {
  it("joins the reply by default, shows as the owner's words, and leaves the composer ready", async () => {
    liveChat();
    server.onCommand = () => {
      liveChat({ lastSeq: 9, steers: [{ id: "1", text: "Focus on fees", state: "received" }] });
      return receipt("working", { added: "1" });
    };
    open();
    await screen.findByText("So far");
    expect(screen.queryByRole("button", { name: "Add to this reply" })).toBeNull();
    await userEvent.type(box(), "Focus on fees");
    expect(button("Stop")).toBeEnabled();
    expect(button("Queue")).toBeVisible();
    await userEvent.type(box(), "{Enter}");
    expect(server.commands).toMatchObject([{ runId: ids.run, body: { type: "steer", text: "Focus on fees" } }]);
    expect(server.sent).toEqual([]);
    const said = await screen.findByRole("list", { name: "What was said while SignLoop worked" });
    expect(said).toHaveTextContent("You: Focus on fees");
    expect(said).toHaveTextContent("Waiting for the next step");
    expect(box()).toHaveValue("");
    expect(box()).toBeEnabled();
  });

  it("waits its turn when the owner prefers that, with the other choice beside it", async () => {
    state.usage = usage({ followUp: "queue" });
    liveChat();
    server.onQueue = (body) => {
      liveChat({}, [queued(1, { text: String(body.text) })]);
      return json({ ok: true });
    };
    open();
    await screen.findByText("So far");
    await userEvent.type(box(), "Then the dates");
    expect(button("Add now")).toBeVisible();
    await userEvent.click(button("Send after this reply"));
    expect(server.queued).toMatchObject([{ body: { type: "queue", text: "Then the dates", files: [] } }]);
    expect(server.commands).toEqual([]);
    const list = await screen.findByRole("region", { name: "Queued messages" });
    expect(list).toHaveTextContent("Queued · 1");
    expect(list).toHaveTextContent("Then the dates");
  });

  it("gives the words back when they were refused", async () => {
    liveChat();
    server.onCommand = () => json({ error: "This reply can't take more messages.", code: "steers" }, 409);
    open();
    await screen.findByText("So far");
    await userEvent.type(box(), "One more{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("can't take more messages");
    expect(box()).toHaveValue("One more");
  });

  it("sends a lost message again under the same id", async () => {
    liveChat();
    let tries = 0;
    server.onCommand = () => {
      if (!tries++) throw new TypeError("network");
      return receipt("working", { added: "1" });
    };
    open();
    await screen.findByText("So far");
    await userEvent.type(box(), "Once only{Enter}");
    await screen.findByRole("alert");
    await userEvent.type(box(), "{Enter}");
    await waitFor(() => expect(server.commands).toHaveLength(2));
    expect(server.commands[1]!.commandId).toBe(server.commands[0]!.commandId);
  });
});

describe("the queue", () => {
  it("can be edited, emptied and sent from the keyboard, with no reply at work", async () => {
    server.chat({ messages: [question, settled("Done.")], queue: [queued(1, { blocked: "stopped" }), queued(2)] });
    open();
    const list = await screen.findByRole("region", { name: "Queued messages" });
    expect(list).toHaveTextContent("Held back because you stopped the reply.");
    await userEvent.click(within(list).getByRole("button", { name: "Edit message 2" }));
    const field = within(list).getByRole("textbox", { name: "Edit message 2" });
    expect(field).toHaveFocus();
    await userEvent.clear(field);
    await userEvent.type(field, "Changed");
    await userEvent.click(within(list).getByRole("button", { name: "Save" }));
    expect(server.queued.at(-1)!.body).toEqual({ type: "queue_update", itemId: op(2), text: "Changed" });
    await waitFor(() => expect(within(list).getByRole("button", { name: "Edit message 2" })).toHaveFocus());
    await userEvent.click(within(list).getByRole("button", { name: "Remove message 2" }));
    await waitFor(() => expect(server.queued.at(-1)!.body).toEqual({ type: "queue_delete", itemId: op(2) }));
    await userEvent.click(await within(list).findByRole("button", { name: "Send now, message 1" }));
    await waitFor(() => expect(server.queued.at(-1)!.body).toEqual({ type: "queue_send_now", itemId: op(1) }));
  });

  it("says that a message about a version waits for versions to be on again", async () => {
    server.chat({ messages: [question, settled("Done.")], queue: [queued(1, { blocked: "files_off" })] });
    open();
    expect(await screen.findByRole("region", { name: "Queued messages" })).toHaveTextContent("file versions are paused");
  });

  it("says why a message whose file was deleted waits, and offers no way to send it as it is", async () => {
    server.chat({ messages: [question, settled("Done.")], queue: [queued(1, { blocked: "file_gone" })] });
    open();
    const list = await screen.findByRole("region", { name: "Queued messages" });
    expect(list).toHaveTextContent("a file this message is about was deleted");
    expect(within(list).queryByRole("button", { name: /Send now/ })).toBeNull();
    expect(within(list).getByRole("button", { name: /Edit message 1/ })).toBeEnabled();
    expect(within(list).getByRole("button", { name: /Remove message 1/ })).toBeEnabled();
  });

  it("sends the next message itself when the reply ends and nothing else will", async () => {
    await withFakeClock(async (advance) => {
      liveChat({}, [queued(1)]);
      open();
      await screen.findByText("So far");
      await waitFor(() => expect(server.follows).toHaveLength(1));
      server.settle(settled("Done."));
      server.threads[ids.thread]!.queue = [queued(1, { blocked: "handoff_off" })];
      await act(async () => server.follows[0]!.stream.send({ type: "done", seq: 2, status: "completed", messageId: "a" }));
      await screen.findByText("Done.");
      await advance(700);
      await waitFor(() => expect(server.queued).toMatchObject([{ body: { type: "queue_send_now", itemId: op(1) } }]), { timeout: 3_000 });
    });
  });

  it("does not start old messages just because a chat was opened", async () => {
    await withFakeClock(async (advance) => {
      server.chat({ messages: [question, settled("Done.")], queue: [queued(1, { blocked: "handoff_off" })] });
      open();
      await screen.findByText("Ready to send.");
      await advance(1_000);
      expect(server.queued).toEqual([]);
    });
  });
});

describe("a reply that waits for its owner", () => {
  const waiting = (change: Partial<LiveTurn>) =>
    liveChat({ status: "needs_input", answerText: "", toolActivity: [call("1", "save_notes", { status: "running" })], ...change });

  it("shows each exact change, leads there from the bar, and moves on after every answer", async () => {
    waiting({ approvals: [notes(1), notes(2)] });
    open();
    expect(await screen.findByText("Waiting for your approval", { selector: "div > span" })).toBeVisible();
    expect(button("Saving notes · Waiting for you")).toBeVisible();
    const cards = screen.getAllByRole("region", { name: /Approve contract notes update/ });
    expect(cards[0]).toHaveTextContent("Question 1");
    expect(cards[0]).toHaveTextContent("Lease");
    expect(cards[0]).toHaveTextContent("Nothing is signed or sent to anyone.");
    await userEvent.click(button("Review"));
    expect(within(cards[0]!).getByRole("heading")).toHaveFocus();
    server.onCommand = () => {
      waiting({ lastSeq: 5, approvals: [{ ...notes(1), decision: { approved: true } }, notes(2)] });
      return receipt("needs_input");
    };
    await userEvent.click(within(cards[0]!).getByRole("button", { name: /^Approve/ }));
    // Only which one, and what was decided: never what the change is.
    expect(server.commands.at(-1)!.body).toEqual({ type: "approval", operationId: op(1), approved: true });
    expect(await screen.findByText(/It is done once you answer the other requests/)).toBeVisible();
    await waitFor(() =>
      expect(within(screen.getAllByRole("region", { name: /Approve contract notes update/ })[1]!).getByRole("heading")).toHaveFocus(),
    );
    const resumed = openStream();
    server.onCommand = () => {
      resumed.send({
        type: "turn", run: { id: ids.run, threadId: ids.thread, turnId: ids.turn }, seq: 8,
        liveTurn: liveTurn({ lastSeq: 8, answerText: "" }),
      });
      return resumed.response;
    };
    await userEvent.click(within(screen.getAllByRole("region", { name: /Approve contract notes update/ })[1]!).getByRole("button", { name: /^Deny/ }));
    expect(server.commands.at(-1)!.body).toEqual({ type: "approval", operationId: op(2), approved: false });
    await waitFor(() => expect(screen.queryByRole("region", { name: /Approve contract notes update/ })).toBeNull());
    expect(box()).toHaveFocus();
    const effect = (n: number, stateOf: string, summary: string) => ({ operationId: op(n), tool: "save_notes", state: stateOf, summary });
    server.settle(settled("Saved one.", {
      effects: [effect(1, "succeeded", "Saved the contract notes."), effect(2, "denied", "Contract notes — you declined this change.")] as never,
    }));
    await act(async () => resumed.send({ type: "delta", step: 1, text: "Saved one." }, { type: "done", status: "completed", messageId: "a" }));
    const done = await screen.findByRole("list", { name: "What was done" });
    expect(done).toHaveTextContent("Done · Saved the contract notes.");
    expect(done).toHaveTextContent("Declined · Contract notes");
  });

  it("approves all of several changes with one press, each by its own id", async () => {
    waiting({ approvals: [notes(1), notes(2)] });
    server.onCommand = () => receipt("needs_input");
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Approve all 2" }));
    await waitFor(() => expect(server.commands.map(({ body }) => body.operationId)).toEqual([op(1), op(2)]));
  });

  it("says when another device was faster, and shows what it decided", async () => {
    waiting({ approvals: [notes(1)] });
    open();
    server.onCommand = () => json({ error: "Already answered, perhaps on another device.", code: "answered" }, 409);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Already answered, perhaps on another device.");
  });

  it("shows the exact text and the real site of an outside request", async () => {
    waiting({
      approvals: [{ ...base, operationId: op(1), kind: "outbound", tool: "http_get", text: "https://google.com.evil.example/?d=40", destination: "google.com.evil.example", reason: "private" }],
    });
    server.onCommand = () => receipt();
    open();
    const card = await screen.findByRole("region", { name: "Open this address?" });
    expect(card).toHaveTextContent("https://google.com.evil.example/?d=40");
    expect(within(card).getByText("google.com.evil.example", { exact: true })).toBeVisible();
    expect(card).toHaveTextContent("Read it before it leaves SignLoop.");
    expect(within(card).queryByRole("link")).toBeNull();
    await userEvent.click(within(card).getByRole("button", { name: "Don't open" }));
    expect(server.commands.at(-1)!.body).toEqual({ type: "approval", operationId: op(1), approved: false });
  });

  it("asks before a file is downloaded, with its address and site", async () => {
    waiting({
      approvals: [{ ...base, operationId: op(1), kind: "outbound", tool: "download_to_workspace", text: "https://data.example/a.csv?q=1", destination: "data.example", reason: "address" }],
    });
    server.onCommand = () => receipt();
    open();
    const card = await screen.findByRole("region", { name: "Download this file?" });
    expect(card).toHaveTextContent("https://data.example/a.csv?q=1");
    expect(within(card).getByText("Site")).toBeVisible();
    await userEvent.click(within(card).getByRole("button", { name: "Download" }));
    expect(server.commands.at(-1)!.body).toEqual({ type: "approval", operationId: op(1), approved: true });
  });

  it("never offers to approve a request it cannot show", async () => {
    waiting({ approvals: [{ ...base, operationId: op(1), kind: "teleport", tool: "x" } as never] });
    open();
    expect(await screen.findByText(/Reload the page to see this request/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Approve|Send|Open/ })).toBeNull();
  });

  it("takes the answer from an option, its own field or the composer", async () => {
    waiting({ questions: [{ id: op(1), text: "Monthly or yearly?", options: ["Monthly", "Yearly"], blocking: true }] });
    server.onCommand = () => receipt();
    open();
    const card = await screen.findByRole("region", { name: "Monthly or yearly?" });
    expect(box()).toHaveAttribute("placeholder", "Answer SignLoop’s question…");
    await userEvent.click(within(card).getByRole("button", { name: "Yearly" }));
    expect(server.commands.at(-1)!.body).toEqual({ type: "answer", questionId: op(1), text: "Yearly" });
    await userEvent.type(within(card).getByRole("textbox", { name: "Your answer" }), "Both{Enter}");
    await waitFor(() => expect(server.commands.at(-1)!.body).toMatchObject({ type: "answer", text: "Both" }));
    await userEvent.type(box(), "Neither{Enter}");
    await waitFor(() => expect(server.commands.at(-1)!.body).toMatchObject({ type: "answer", text: "Neither" }));
  });

  it("asks the new question, not one its owner answered with a message instead", async () => {
    waiting({
      questions: [
        { id: op(1), text: "Which firm?", options: [], blocking: true, withdrawn: true },
        { id: op(2), text: "Which year?", options: [], blocking: true },
      ],
    });
    server.onCommand = () => receipt();
    open();
    expect(await screen.findByRole("region", { name: "Which year?" })).toBeVisible();
    expect(screen.queryByText("Which firm?")).toBeNull();
    await userEvent.type(box(), "2026{Enter}");
    await waitFor(() => expect(server.commands.at(-1)!.body).toEqual({ type: "answer", questionId: op(2), text: "2026" }));
  });

  it("keeps an attached file for the next message when the text is an answer", async () => {
    waiting({ questions: [{ id: op(1), text: "Which year?", options: [], blocking: true }] });
    server.onCommand = () => receipt();
    open();
    await screen.findByRole("region", { name: "Which year?" });
    await userEvent.upload(
      document.querySelector<HTMLInputElement>('input[type="file"]')!,
      new File(["hello"], "terms.txt", { type: "text/plain" }),
    );
    expect(await screen.findByText("terms.txt")).toBeVisible();
    expect(screen.getByText(/Your files stay here for your next message/)).toBeVisible();
    await userEvent.type(box(), "2026{Enter}");
    await waitFor(() => expect(server.commands.at(-1)!.body).toMatchObject({ type: "answer", text: "2026" }));
    expect(box()).toHaveValue("");
    expect(screen.getByText("terms.txt")).toBeVisible();
  });

  it("starts a plan, or sends what to change with the next message", async () => {
    waiting({ approvals: [{ ...base, operationId: op(1), kind: "plan", tool: "start_plan", items: ["Search", "Write"] }] });
    server.onCommand = () => receipt();
    open();
    const card = await screen.findByRole("region", { name: "Start this plan?" });
    expect(within(card).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Search", "Write"]);
    await userEvent.click(within(card).getByRole("button", { name: "Change plan" }));
    expect(box()).toHaveFocus();
    expect(server.commands).toEqual([]);
    await userEvent.type(box(), "Add a summary{Enter}");
    await waitFor(() => expect(server.commands.at(-1)!.body).toEqual({ type: "change_plan", operationId: op(1), text: "Add a summary" }));
    await userEvent.click(within(screen.getByRole("region", { name: "Start this plan?" })).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.commands.at(-1)!.body).toEqual({ type: "start_plan", operationId: op(1) }));
  });

  it("is announced once, by what it needs", async () => {
    liveChat();
    open();
    await screen.findByText("So far");
    await waitFor(() => expect(server.follows).toHaveLength(1));
    const said: string[] = [];
    const status = screen.getAllByRole("status").find((item) => item.classList.contains("sr-only"))!;
    const observer = new MutationObserver(() => said.push(status.textContent ?? ""));
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    waiting({ lastSeq: 4, approvals: [notes(1), notes(2)] });
    await act(async () => server.follows[0]!.stream.send({ type: "approval", seq: 2, pending: 2 }));
    await screen.findByRole("button", { name: "Review" });
    expect(said).toEqual(["SignLoop needs your approval"]);
    observer.disconnect();
  });
});
