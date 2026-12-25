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
  type TestStream,
  type TurnServer,
} from "./chat-turn-test-server";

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

import type { LiveTurn } from "@/lib/chat-turn-events";
import { ChatPanel, unsentDraft } from "@/components/chat-panel";

const account = { limit: 30, used: 1, remaining: 29, resetAt: "2099-01-01T00:00:00Z", concurrency: { limit: 4, inUse: 0 } };
const withTurns = (turns: object = {}) => ({ account, service: "ok", shared: [], tasks: { automatic: true, files: true, compute: true }, turns });
let server: TurnServer;
let visibility: DocumentVisibilityState;

beforeEach(() => {
  state.usage = withTurns();
  server = createTurnServer();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.stubGlobal("fetch", server.fetch);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = () => {};
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let select: (id: string | null) => void;
let setActive: (active: boolean) => void;
function Host({ start, ...props }: { start: string | null } & Partial<Parameters<typeof ChatPanel>[0]>) {
  const [selected, setSelected] = useState(start);
  const [active, activate] = useState(true);
  select = setSelected;
  setActive = activate;
  return <ChatPanel active={active} {...props} selectedThreadId={selected} onThreadSelected={setSelected} />;
}
function open(start: string | null = ids.thread, props: Partial<Parameters<typeof ChatPanel>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (more: typeof props = {}) => <QueryClientProvider client={client}><Host start={start} {...props} {...more} /></QueryClientProvider>;
  const view = render(tree());
  return { ...view, client, again: (more?: typeof props) => view.rerender(tree(more)) };
}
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
const typeInto = async (el: HTMLElement, text: string) => {
  await userEvent.click(el);
  await userEvent.paste(text);
};
const ask = async (text: string) => {
  await waitFor(() => expect(box()).toBeEnabled());
  await typeInto(box(), text);
  await userEvent.keyboard("{Enter}");
};
const show = async (visible: boolean) => {
  visibility = visible ? "visible" : "hidden";
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
};
/** Accept the next message and hand its stream to the test. */
function acceptNext(change = {}) {
  const held: { stream?: TestStream } = {};
  server.onChat = (body, signal) => {
    held.stream = openStream(signal);
    held.stream.send(server.accept(body, change));
    return held.stream.response;
  };
  return held;
}
const send = (stream: TestStream | undefined, ...lines: object[]) => act(async () => stream!.send(...lines));
const effort = { type: "effort", step: 0, model: "claude-opus-5-6", level: "instant", by: "thread" };
const question = message("q", 1, "user", "What changed?", { turnId: ids.turn });
/** A chat with a turn another page started. */
const liveChat = (change = {}) =>
  server.chat({ messages: [question], liveTurn: liveTurn(change), activeRun: { id: ids.run, turnId: ids.turn } });

describe("sending", () => {
  it("offers no reply mode, sends protocol 2 with no task field, and streams the answer", async () => {
    const next = acceptNext();
    open(null);
    await screen.findByRole("button", { name: "Send message" });
    // The thinking level is the only thing that can be chosen, and it starts chosen.
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    expect(screen.getByRole("combobox", { name: "Thinking level: Auto · Instant" })).toBeVisible();
    expect(screen.queryByText(/minutes|offline/i)).toBeNull();
    await ask("Write a haiku");
    expect(await screen.findByText("Thinking…")).toBeVisible();
    expect(screen.getByText("Write a haiku")).toBeVisible();
    expect(server.sent).toHaveLength(1);
    expect(server.sent[0]).toMatchObject({ protocol: 2, stream: true, threadId: ids.thread, messages: [{ content: "Write a haiku" }] });
    expect(Object.keys(server.sent[0]!).filter((key) => /task/i.test(key))).toEqual([]);

    await send(next.stream, effort, { type: "delta", step: 0, text: "Paper leaves turning" });
    expect(await screen.findByText("Paper leaves turning")).toBeVisible();
    expect(screen.getByText("Opus 5.6 · Instant")).toBeVisible();
    expect(screen.queryByText("Thinking…")).toBeNull();
    server.settle(settled("Paper leaves turning"));
    await send(next.stream, { type: "done", status: "completed", messageId: "a" });
    expect(await screen.findByRole("button", { name: "Send message" })).toBeVisible();
    expect(screen.getAllByText("Paper leaves turning")).toHaveLength(1);
    expect(screen.queryByText(/Worked for|step/i)).toBeNull();
    // Its own stream showed all of it, so nothing was polled.
    expect(server.follows).toHaveLength(0);
  });

  it("keeps the composer open while it works, and does not send a second message", async () => {
    acceptNext();
    server.chat();
    open();
    await ask("First");
    await screen.findByRole("button", { name: "Stop" });
    await typeInto(box(), "My next thought");
    await userEvent.keyboard("{Enter}");
    expect(box()).toHaveValue("My next thought");
    expect(server.sent).toHaveLength(1);
  });

  it.each([
    [400, { error: "Check the message and its attached files.", code: "invalid" }],
    [404, { error: "Chat thread not found", code: "gone" }],
    [404, { error: "Contract not found", code: "contract" }],
    [409, { error: "A reply is already running in this chat.", code: "conflict" }],
    [409, { error: "This chat is not about that contract. Start a new chat to ask about it.", code: "focus" }],
    [409, { error: "Too many replies are in progress. Wait for one to finish, or stop it.", code: "too_many" }],
    [409, { error: "This reply has changed. Reload the chat to see where it stands.", code: "stale" }],
    [409, { error: "This reply can't continue right now. Try again later.", code: "closed" }],
    [429, { error: "Chat is busy with other replies. Please try again shortly.", reason: "busy", resetAt: "2099-01-01T00:00:00Z" }],
    [503, { error: "Chat is temporarily unavailable. Please try again shortly." }],
  ])("keeps the message when a %i refusal says %o", async (status, body) => {
    server.chat();
    server.onChat = () => json(body, status);
    open();
    await ask("Keep these words");
    expect(await screen.findByRole("alert")).toHaveTextContent(body.error);
    expect(box()).toHaveValue("Keep these words");
    expect(box()).toHaveFocus();
    expect(screen.queryByText("Thinking…")).toBeNull();
    // It can be sent again as it is.
    const next = acceptNext();
    await userEvent.type(box(), "{Enter}");
    await waitFor(() => expect(next.stream).toBeDefined());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(server.sent).toHaveLength(2);
  });

  it("offers sign-in after 401 and an update when the page is too old", async () => {
    server.chat();
    server.onChat = () => json({ error: "Unauthorized" }, 401);
    open();
    await ask("Hi");
    expect(await screen.findByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
    server.onChat = () => json({ error: "Update the page to send this message.", code: "update" }, 400);
    await userEvent.type(box(), "{Enter}");
    expect(await screen.findByRole("button", { name: "Update page" })).toBeVisible();
    expect(box()).toHaveValue("Hi");
  });

  it("gives refused files back with the text, and does not upload them twice", async () => {
    server.chat();
    server.onChat = () => json({ error: "Busy", code: "too_many" }, 409);
    const { container } = open();
    await waitFor(() => expect(box()).toBeEnabled());
    const file = new File(["terms"], "terms.txt", { type: "text/plain" });
    await userEvent.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, file);
    await ask("Read this");
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(await screen.findByText("terms.txt")).toBeVisible();
    acceptNext();
    await userEvent.type(box(), "{Enter}");
    await waitFor(() => expect(server.sent).toHaveLength(2));
    expect(server.sent[1]!.messages).toEqual(server.sent[0]!.messages);
    const uploads = server.fetch.mock.calls.filter(([url]) => String(url).startsWith("/api/chat/files"));
    expect(uploads).toHaveLength(1);
  });

  it("sends the same turn again after a lost answer, and shows one the server did accept", async () => {
    server.chat();
    server.onChat = () => Promise.reject(new TypeError("Failed to fetch"));
    open();
    await ask("Lost once");
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be reached");
    expect(box()).toHaveValue("Lost once");
    // This time the server accepts it, and only its answer is lost.
    server.onChat = (body) => {
      server.accept(body);
      return Promise.reject(new TypeError("Failed to fetch"));
    };
    await userEvent.type(box(), "{Enter}");
    expect(await screen.findByRole("button", { name: "Stop" })).toBeVisible();
    expect(box()).toHaveValue("");
    expect(server.sent[1]!.turnId).toBe(server.sent[0]!.turnId);
    await waitFor(() => expect(server.follows).toHaveLength(1));
    expect(screen.getAllByText("Lost once")).toHaveLength(1);
  });
});

describe("a turn another page works on", () => {
  it("paints what is saved at once and follows from there", async () => {
    liveChat({ answerText: "Half of", lastSeq: 7 });
    open();
    expect(await screen.findByText("Half of")).toBeVisible();
    expect(button("Stop")).toBeEnabled();
    expect(screen.queryByText("Parked")).toBeNull();
    await waitFor(() => expect(server.follows).toMatchObject([{ runId: ids.run, after: 7 }]));
    await send(server.follows[0]!.stream, { seq: 7, type: "delta", step: 0, text: " of" }, { seq: 8, type: "delta", step: 0, text: " it" });
    expect(await screen.findByText("Half of it")).toBeVisible();
    server.settle(settled("Half of it, done."));
    await send(server.follows[0]!.stream, { seq: 9, type: "done", status: "completed", messageId: "a" });
    expect(await screen.findByText("Half of it, done.")).toBeVisible();
    expect(screen.queryByText("Half of it")).toBeNull();
    expect(button("Send message")).toBeVisible();
  });

  it("connects again from its last event when a stream ends", async () => {
    await withFakeClock(async (advance) => {
      liveChat({ lastSeq: 2 });
      open();
      await waitFor(() => expect(server.follows).toHaveLength(1));
      await send(server.follows[0]!.stream, { seq: 3, type: "delta", step: 0, text: "One" });
      act(() => server.follows[0]!.stream.close());
      await advance(500);
      await waitFor(() => expect(server.follows).toHaveLength(2), { timeout: 2_000 });
      expect(server.follows[1]!.after).toBe(3);
    });
  });

  it("loads the turn again after a gap or a resync", async () => {
    await withFakeClock(async (advance) => {
      liveChat({ lastSeq: 2, answerText: "Old" });
      open();
      await waitFor(() => expect(server.follows).toHaveLength(1));
      liveChat({ lastSeq: 40, answerText: "Everything so far" });
      await send(server.follows[0]!.stream, { seq: 9, type: "delta", step: 0, text: "torn" });
      await advance(500);
      expect(await screen.findByText("Everything so far", undefined, { timeout: 2_000 })).toBeVisible();
      await waitFor(() => expect(server.follows[1]).toMatchObject({ after: 40 }));
      liveChat({ lastSeq: 50, answerText: "Newer" });
      await send(server.follows[1]!.stream, { type: "resync" });
      await advance(500);
      expect(await screen.findByText("Newer", undefined, { timeout: 2_000 })).toBeVisible();
    });
  });

  it("asks nothing while the tab is hidden, and catches up when it is shown", async () => {
    await withFakeClock(async (advance) => {
      liveChat({ lastSeq: 2, answerText: "So" });
      open();
      await waitFor(() => expect(server.follows).toHaveLength(1));
      await show(false);
      expect(server.follows[0]!.stream.left()).toBe(true);
      const calls = server.fetch.mock.calls.length;
      await advance(700);
      expect(server.fetch.mock.calls.length).toBe(calls);
      await show(true);
      await waitFor(() => expect(server.follows).toHaveLength(2));
      expect(server.follows[1]!.after).toBe(2);
      await send(server.follows[1]!.stream, { seq: 3, type: "delta", step: 0, text: " far" });
      expect(await screen.findByText("So far")).toBeVisible();
    });
  });

  it("says it is reconnecting, then goes on", async () => {
    await withFakeClock(async (advance) => {
      liveChat({ lastSeq: 2 });
      open();
      await waitFor(() => expect(server.follows).toHaveLength(1));
      await act(async () => server.follows[0]!.stream.drop());
      expect(await screen.findByText("Reconnecting to your reply…")).toBeVisible();
      await advance(1_000);
      await waitFor(() => expect(server.follows).toHaveLength(2), { timeout: 3_000 });
      await send(server.follows[1]!.stream, { seq: 3, type: "delta", step: 0, text: "Back" });
      await waitFor(() => expect(screen.queryByText("Reconnecting to your reply…")).toBeNull());
    });
  });
});

it("stops asking about a chat that was deleted", async () => {
  await withFakeClock(async (advance) => {
    liveChat({ lastSeq: 2 });
    open();
    await waitFor(() => expect(server.follows).toHaveLength(1));
    delete server.threads[ids.thread];
    await send(server.follows[0]!.stream, { type: "resync" });
    await advance(500);
    await waitFor(() => expect(button("Send message")).toBeVisible(), { timeout: 2_000 });
    const reads = server.reads;
    await advance(1_200);
    expect(server.reads).toBe(reads);
    expect(server.follows).toHaveLength(1);
  });
});

it("hears from another tab that a chat has a new turn, and not from itself", async () => {
  const channels: { onmessage?: (event: object) => void; postMessage: ReturnType<typeof vi.fn>; close: () => void }[] = [];
  vi.stubGlobal("BroadcastChannel", class {
    onmessage?: (event: object) => void;
    postMessage = vi.fn();
    close() {}
    constructor() { channels.push(this); }
  });
  server.chat();
  open();
  await waitFor(() => expect(box()).toBeEnabled());
  const listener = channels.find(({ onmessage }) => onmessage)!;
  liveChat({ answerText: "From the other tab" });
  await act(async () => listener.onmessage!({ data: { threadId: ids.thread, page: "another" } }));
  expect(await screen.findByText("From the other tab")).toBeVisible();
  server.onCommand = () => json({ ok: true, seq: 9, status: "cancelled" });
  await userEvent.click(button("Stop"));
  const said = await waitFor(() => {
    const sent = channels.flatMap(({ postMessage }) => postMessage.mock.calls);
    expect(sent.length).toBeGreaterThan(0);
    return sent[0]![0] as object;
  });
  expect(Object.keys(said)).toEqual(["threadId", "page"]);
  const reads = server.reads;
  await act(async () => listener.onmessage!({ data: said }));
  expect(server.reads).toBe(reads);
});

describe("the page's own stream", () => {
  it("replaces what it showed too early with the saved state when it breaks off", async () => {
    const next = acceptNext();
    server.chat();
    open();
    await ask("Go");
    await waitFor(() => expect(next.stream).toBeDefined());
    await send(next.stream, effort, { type: "delta", step: 0, text: "Saved. " }, { type: "sync", seq: 3 }, { type: "delta", step: 0, text: "Never saved." });
    expect(await screen.findByText(/Never saved/)).toBeVisible();
    const chat = server.threads[ids.thread]!;
    server.chat({ ...chat, liveTurn: { ...chat.liveTurn!, model: "claude-opus-5-6", lastSeq: 3, answerText: "Saved. " } });
    await act(async () => next.stream!.drop());
    await waitFor(() => expect(screen.queryByText(/Never saved/)).toBeNull());
    expect(screen.getByText("Saved.")).toBeVisible();
    await waitFor(() => expect(server.follows).toMatchObject([{ after: 3 }]));
    await send(server.follows[0]!.stream, { seq: 4, type: "delta", step: 0, text: "Said again." });
    expect(await screen.findByText("Saved. Said again.")).toBeVisible();
  });

  it("switching chats mid-answer stops looking, not the turn, and coming back shows it", async () => {
    const next = acceptNext();
    server.chat();
    server.chat({ messages: [message("o", 1, "user", "Another chat")] }, ids.other);
    open();
    await ask("Long one");
    await waitFor(() => expect(next.stream).toBeDefined());
    await send(next.stream, effort, { type: "delta", step: 0, text: "Working on" });
    await screen.findByText("Working on");
    act(() => select(ids.other));
    expect(await screen.findByText("Another chat")).toBeVisible();
    await waitFor(() => expect(next.stream!.left()).toBe(true));
    expect(server.commands).toEqual([]);
    expect(button("Send message")).toBeVisible();
    expect(screen.queryByText("Working on")).toBeNull();

    const chat = server.threads[ids.thread]!;
    server.chat({ ...chat, liveTurn: { ...chat.liveTurn!, lastSeq: 12, answerText: "Working on it still" } });
    act(() => select(ids.thread));
    expect(await screen.findByText("Working on it still")).toBeVisible();
    await waitFor(() => expect(server.follows).toHaveLength(1));
    // Whatever the log repeats from before the saved state is not shown twice.
    await send(server.follows[0]!.stream, { seq: 12, type: "delta", step: 0, text: " still" }, { seq: 13, type: "delta", step: 0, text: "." });
    expect(await screen.findByText("Working on it still.")).toBeVisible();
    expect(server.commands).toEqual([]);
  });

  it("another panel on screen only stops the reading, too", async () => {
    const next = acceptNext();
    server.chat();
    open();
    await ask("Long one");
    await waitFor(() => expect(next.stream).toBeDefined());
    act(() => setActive(false));
    await waitFor(() => expect(next.stream!.left()).toBe(true));
    expect(server.commands).toEqual([]);
    expect(server.follows).toEqual([]);
    act(() => setActive(true));
    await waitFor(() => expect(server.follows).toHaveLength(1));
  });

  it("still sends a message whose owner left before it was accepted, and keeps it if it is refused", async () => {
    server.chat();
    server.chat({ messages: [message("o", 1, "user", "Another chat")] }, ids.other);
    let answer = (_response: Response) => {};
    server.onChat = () => new Promise<Response>((resolve) => (answer = resolve));
    open();
    await ask("Do not lose me");
    await waitFor(() => expect(server.sent).toHaveLength(1));
    act(() => select(ids.other));
    await screen.findByText("Another chat");
    await act(async () => answer(json({ error: "Too many replies are in progress.", code: "too_many" }, 409)));
    expect(box()).toHaveValue("");
    act(() => select(ids.thread));
    await waitFor(() => expect(box()).toHaveValue("Do not lose me"));
    expect(screen.getByRole("alert")).toHaveTextContent("Too many replies");
  });
});

describe("Stop, Continue and Keep working", () => {
  it("stops a turn another device started, then moves focus to the composer", async () => {
    liveChat({ answerText: "Half" });
    server.onCommand = () => {
      server.settle(settled("Half", { status: "cancelled", workedMs: 80_000 }, { interrupted: "stopped" }));
      return json({ ok: true, seq: 9, status: "cancelled" });
    };
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(await screen.findByText(/Stopped after 1m 20s/)).toBeVisible();
    expect(server.commands).toMatchObject([{ type: "stop", runId: ids.run }]);
    expect(box()).toHaveFocus();
    expect(button("Send message")).toBeVisible();
    // The owner chose to stop, so nothing asks them to retry.
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("repeats an unanswered Stop with the same id", async () => {
    liveChat();
    server.onCommand = () => Promise.reject(new TypeError("Failed to fetch"));
    const baseNow = Date.now();
    let offsetMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => baseNow + offsetMs);
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not confirm that the reply stopped");
    offsetMs = 601;
    await userEvent.click(button("Stop"));
    await waitFor(() => expect(server.commands).toHaveLength(2));
    expect(server.commands[1]!.commandId).toBe(server.commands[0]!.commandId);
  });

  it("stops a message as soon as its turn has a name", async () => {
    server.chat();
    let accept = () => {};
    server.onChat = (body, signal) =>
      new Promise((resolve) => {
        accept = () => {
          const stream = openStream(signal);
          stream.send(server.accept(body));
          resolve(stream.response);
        };
      });
    server.onCommand = () => {
      server.settle(settled("Stopped before an answer was written.", { status: "cancelled" }));
      return json({ ok: true, seq: 3, status: "cancelled" });
    };
    open();
    await ask("Wait, no");
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(server.commands).toEqual([]);
    await act(async () => accept());
    expect(await screen.findByText("Stopped before an answer was written.")).toBeVisible();
    expect(server.commands).toMatchObject([{ type: "stop" }]);
  });

  it("still stops a message whose answer was lost after the server accepted it", async () => {
    server.chat();
    let fail = () => {};
    server.onChat = (body) => {
      server.accept(body);
      return new Promise((_resolve, reject) => {
        fail = () => reject(new TypeError("network"));
      });
    };
    server.onCommand = () => {
      server.settle(settled("Stopped before an answer was written.", { status: "cancelled" }));
      return json({ ok: true, seq: 3, status: "cancelled" });
    };
    open();
    await ask("Read it all");
    await waitFor(() => expect(server.sent).toHaveLength(1));
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(server.commands).toHaveLength(0);
    await act(async () => fail());
    expect(await screen.findByText("Stopped before an answer was written.")).toBeVisible();
    expect(server.commands).toMatchObject([{ type: "stop", runId: ids.run }]);
  });

  it("continues a waiting reply once, in place", async () => {
    const turn = { status: "waiting", waitReason: "handoff_off", activeMs: 150_000, toolActivity: [call("a")], lastSeq: 9 } satisfies Partial<LiveTurn>;
    liveChat(turn);
    const held: { stream?: TestStream } = {};
    server.onCommand = (_body, signal) => {
      held.stream = openStream(signal);
      held.stream.send({ type: "turn", run: { id: ids.run, threadId: ids.thread, turnId: ids.turn }, seq: 12, liveTurn: liveTurn({ ...turn, status: "working", waitReason: undefined, lastSeq: 12 }) });
      return held.stream.response;
    };
    open();
    expect(await screen.findByText(/Waiting to continue/)).toBeVisible();
    expect(button("Stop")).toBeEnabled();
    expect(screen.queryByText(/keeps working/)).toBeNull();
    await userEvent.dblClick(button("Continue"));
    await send(held.stream, { type: "delta", step: 1, text: "And the rest." });
    expect(await screen.findByText("And the rest.")).toBeVisible();
    expect(server.commands.map(({ type }) => type)).toEqual(["continue_inline"]);
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it.each([
    ["allowance", /limit for background work is used up\. This reply goes on by itself after \d/],
    ["capacity", /goes on by itself as soon as another reply has finished/],
  ] as const)("says why a reply waits (%s) and asks for no click", async (waitReason, words) => {
    liveChat({ status: "waiting", waitReason, resumeAt: "2099-01-01T00:04:00.000Z" });
    open();
    expect(await screen.findByText(words)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(button("Stop")).toBeEnabled();
    expect(screen.getByText(/also if you leave\. You can stop it/)).toBeVisible();
    expect(screen.getByText("Reply waiting. It goes on by itself.")).toBeInTheDocument();
  });

  describe("a waiting reply's page", () => {
    /** The page's long pauses, in minutes. They pass at once here, or never when `stay`. */
    function watchPauses(stay = false) {
      const pauses: number[] = [];
      const real = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0, ...rest: []) => {
        // React Query forgets unused data after exactly five minutes.
        const long = ms >= 60_000 && ms !== 300_000;
        if (long) pauses.push(ms / 60_000);
        return real(run, long && !stay ? 1 : ms, ...rest);
      }) as typeof setTimeout);
      return pauses;
    }
    const closeFollow = async (n: number) => {
      await waitFor(() => expect(server.follows).toHaveLength(n));
      server.follows[n - 1]!.stream.close();
    };
    afterEach(() => vi.mocked(globalThis.setTimeout).mockRestore());

    it("asks less and less while there is no news", async () => {
      const pauses = watchPauses();
      liveChat({ status: "waiting", waitReason: "handoff_off" });
      open();
      for (let n = 1; n <= 6; n++) await closeFollow(n);
      await waitFor(() => expect(pauses).toEqual([1, 2, 4, 8, 15, 15]));
    });

    it("loads the reply again at once when its place in the log is gone", async () => {
      const pauses = watchPauses(true);
      liveChat({ status: "waiting", waitReason: "handoff_off" });
      open();
      await waitFor(() => expect(server.follows).toHaveLength(1));
      const { reads } = server;
      await send(server.follows[0]!.stream, { type: "resync" });
      await waitFor(() => expect(server.follows).toHaveLength(2));
      expect(server.reads).toBeGreaterThan(reads);
      expect(pauses).toEqual([]);
    });

    it("asks when the reply goes on, and at once when someone looks again", async () => {
      const pauses = watchPauses(true);
      liveChat({ status: "waiting", waitReason: "allowance", resumeAt: new Date(Date.now() + 90_000).toISOString() });
      open();
      await closeFollow(1);
      await waitFor(() => expect(pauses).toHaveLength(1));
      window.dispatchEvent(new Event("online"));
      await closeFollow(2);
      await waitFor(() => expect(pauses).toHaveLength(2));
      // One minute comes before the 90 seconds. Another look, and it starts from one again.
      expect(pauses).toEqual([1, 1]);
    });

    it("stops asking once nobody is there, and asks at the first sign of life", async () => {
      const pauses = watchPauses(true);
      liveChat({ status: "waiting", waitReason: "handoff_off" });
      open();
      await waitFor(() => expect(server.follows).toHaveLength(1));
      const left = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => left + 21 * 60_000);
      await closeFollow(1);
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(pauses).toEqual([]);
      expect(server.follows).toHaveLength(1);
      window.dispatchEvent(new Event("pointermove"));
      await waitFor(() => expect(server.follows).toHaveLength(2));
      clock.mockRestore();
    });

    it("still looks once at the time a reply said it goes on", async () => {
      const pauses = watchPauses(true);
      const left = Date.now();
      liveChat({ status: "waiting", waitReason: "allowance", resumeAt: new Date(left + 141 * 60_000).toISOString() });
      open();
      await waitFor(() => expect(server.follows).toHaveLength(1));
      const clock = vi.spyOn(Date, "now").mockImplementation(() => left + 21 * 60_000);
      await closeFollow(1);
      await waitFor(() => expect(pauses).toHaveLength(1));
      expect(pauses[0]).toBeCloseTo(120, 0);
      clock.mockRestore();
    });
  });

  it("says why Continue did not work, on the reply", async () => {
    liveChat({ status: "waiting", waitReason: "interrupted" });
    server.onCommand = () => json({ error: "This reply can't continue right now. Try again later.", code: "closed" }, 409);
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("can't continue right now");
    expect(button("Continue")).toBeEnabled();
  });

  it("starts one linked turn from Keep working and leaves the earlier answer", async () => {
    server.chat({ messages: [question, settled("The first part.", { status: "partial", continuation: { expiresAt: "2099-01-01T00:00:00Z" } })] });
    server.onCommand = (body, signal) => {
      const stream = openStream(signal);
      stream.send(server.accept({ threadId: ids.thread, turnId: body.commandId, messages: [{ content: "Keep working" }] }, { runId: ids.next }));
      return stream.response;
    };
    open();
    expect(await screen.findByText(/Partly done/)).toBeVisible();
    await userEvent.dblClick(button("Keep working"));
    expect(await screen.findByRole("button", { name: "Stop" })).toBeVisible();
    expect(server.commands).toHaveLength(1);
    expect(screen.getByText("The first part.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Keep working" })).toBeNull();
  });

  it("asks a failed question again as a new turn, with its files", async () => {
    const files = [{ id: "f1", name: "terms.txt", mediaType: "text/plain", size: 1 }];
    server.chat({ messages: [{ ...question, files } as typeof question, settled("SignLoop couldn't finish this reply.", { status: "failed" }, { interrupted: "error" })] });
    acceptNext({ runId: ids.next });
    open();
    expect(await screen.findByText("Something went wrong", { exact: false })).toBeVisible();
    await userEvent.click(button("Retry"));
    await waitFor(() => expect(server.sent).toHaveLength(1));
    expect(server.sent[0]).toMatchObject({ messages: [{ content: "What changed?", fileIds: ["f1"] }] });
    expect(server.sent[0]!.turnId).not.toBe(ids.turn);
  });
});

describe("when turns are paused", () => {
  it("says so, and answers in the request as chats did before", async () => {
    state.usage = withTurns({ paused: "closed" });
    server.chat();
    let stream!: TestStream;
    server.onChat = (_body, signal) => (stream = openStream(signal)).response;
    open();
    expect(await screen.findByText(/Long work is paused today\. SignLoop can still answer\./)).toBeVisible();
    await ask("Short one");
    await waitFor(() => expect(server.sent).toHaveLength(1));
    await send(stream, { type: "delta", text: "Still " }, { type: "delta", text: "here" });
    expect(await screen.findByText("Still here")).toBeVisible();
    expect(button("Stop")).toBeVisible();
    const turnId = String(server.sent[0]!.turnId);
    const stored = [message("q1", 1, "user", "Short one", { turnId }), message("a1", 2, "assistant", "Still here.")];
    server.chat({ messages: stored });
    await send(stream, { type: "done", message: "Still here.", persisted: true, storedMessages: stored });
    expect(await screen.findByText("Still here.")).toBeVisible();
    expect(screen.getAllByText("Short one")).toHaveLength(1);
    expect(button("Send message")).toBeVisible();
    expect(server.commands).toEqual([]);
  });

  it("stopping it ends its request and shows what the server saved", async () => {
    await withFakeClock(async (advance) => {
      state.usage = withTurns({ paused: "closed" });
      server.chat();
      let stream!: TestStream;
      server.onChat = (_body, signal) => (stream = openStream(signal)).response;
      open();
      await ask("Short one");
      await waitFor(() => expect(server.sent).toHaveLength(1));
      await send(stream, { type: "delta", text: "Part" });
      await screen.findByText("Part");
      server.chat({ messages: [
        message("q1", 1, "user", "Short one", { turnId: String(server.sent[0]!.turnId) }),
        message("a1", 2, "assistant", "Part", { interrupted: "stopped" }),
      ] });
      await userEvent.click(button("Stop"));
      await advance(500);
      expect(await screen.findByText(/Reply interrupted/, undefined, { timeout: 3_000 })).toBeVisible();
      expect(stream.left()).toBe(true);
    });
  });

  it("keeps a reply that could not be saved until its owner restores the chat", async () => {
    state.usage = withTurns({ paused: "closed" });
    server.chat();
    let stream!: TestStream;
    server.onChat = (_body, signal) => (stream = openStream(signal)).response;
    open();
    await ask("Short one");
    await waitFor(() => expect(server.sent).toHaveLength(1));
    await send(stream, { type: "done", message: "Only here.", persisted: false });
    expect(await screen.findByText("Only here.")).toBeVisible();
    expect(box()).toBeDisabled();
    await userEvent.click(button("Restore saved chat"));
    await waitFor(() => expect(box()).toBeEnabled());
    expect(screen.queryByText("Only here.")).toBeNull();
  });
});

describe("older replies with turns on", () => {
  it("continues a reply that ran out of time", async () => {
    server.chat({ messages: [question, message("a", 2, "assistant", "Half way.", { paused: "out_of_time" })] });
    let stream!: TestStream;
    server.onChat = (_body, signal) => (stream = openStream(signal)).response;
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
    await waitFor(() => expect(server.sent).toEqual([{ threadId: ids.thread, continue: true, stream: true }]));
    const stored = [message("a", 2, "assistant", "Half way. All the way.")];
    server.chat({ messages: [question, ...stored] });
    await send(stream, { type: "done", message: "Half way. All the way.", persisted: true, storedMessages: stored });
    expect(await screen.findByText("Half way. All the way.")).toBeVisible();
    expect(screen.queryByText("Half way.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue in background" })).toBeNull();
  });

  it("answers an older approval request", async () => {
    server.chat({ messages: [question, message("a", 2, "assistant", "", { pendingApprovals: [{
      tool: "save_notes", approvalId: "ap", contractTitle: "Lease",
      input: { contractId: ids.contract, openQuestions: "Fee?", acceptanceReasons: "" },
    }] as never })] });
    server.onChat = () => json({ error: "This request expired.", code: "x" }, 409);
    open();
    await userEvent.click(await screen.findByRole("button", { name: /^Approve/ }));
    await waitFor(() => expect(server.sent).toEqual([{ threadId: ids.thread, approval: { approvalId: "ap", approved: true }, stream: true }]));
    expect(await screen.findByText("This request expired.")).toBeVisible();
  });

  it("shows a background task that is still running in its own card", async () => {
    server.chat({ activeRun: { id: ids.run, turnId: ids.turn } });
    open();
    expect(await screen.findByRole("region", { name: "Background task" })).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Chat message" })).toBeNull();
  });
});

describe("moving between the two saved-chat panels", () => {
  it("takes along what was typed before usage arrived", async () => {
    state.usage = undefined;
    server.chat();
    const page = open();
    await waitFor(() => expect(box()).toBeEnabled());
    expect(button("Send message")).toBeVisible();
    await typeInto(box(), "Typed early");
    const before = box();
    state.usage = withTurns();
    page.again();
    act(() => setActive(false));
    act(() => setActive(true));
    await waitFor(() => expect(box()).not.toBe(before));
    await waitFor(() => expect(box()).toHaveValue("Typed early"));
    acceptNext();
    await userEvent.type(box(), "{Enter}");
    await waitFor(() => expect(server.sent[0]).toMatchObject({ protocol: 2, messages: [{ content: "Typed early" }] }));
  });

  describe("a message sent before the page knew that the account has turns", () => {
    /** The server as it answers the older panel, and after that the right one. */
    const refuseOld = (after: (body: Record<string, unknown>, signal?: AbortSignal | null) => Response) => {
      server.onChat = (body, signal) =>
        body.protocol === 2
          ? after(body, signal)
          : json({ error: "Update the page to send this message.", code: "update" }, 400);
    };
    const accepts = (body: Record<string, unknown>, signal?: AbortSignal | null) => {
      const stream = openStream(signal);
      stream.send(server.accept(body));
      return stream.response;
    };
    beforeEach(() => {
      state.usage = undefined;
    });

    it("is sent once by the right panel, in the chat made for it, with no error on the way", async () => {
      refuseOld(accepts);
      const alerts: string[] = [];
      const seen = new MutationObserver(() => {
        for (const alert of screen.queryAllByRole("alert")) alerts.push(alert.textContent ?? "");
        if (screen.queryByText(/Update (the )?page/)) alerts.push("update");
      });
      seen.observe(document.body, { childList: true, subtree: true, characterData: true });
      open(null);
      await ask("Asked at once");
      expect(await screen.findByRole("button", { name: "Stop" })).toBeVisible();
      expect(screen.getAllByText("Asked at once")).toHaveLength(1);
      expect(box()).toHaveValue("");
      expect(server.sent.filter(({ protocol }) => protocol === 2)).toMatchObject([
        { threadId: ids.thread, messages: [{ content: "Asked at once" }] },
      ]);
      expect(server.sent).toHaveLength(2);
      expect(server.created).toBe(1);
      expect(alerts).toEqual([]);
      seen.disconnect();
    });

    it("is sent once when the usage answer comes in the same moment", async () => {
      let refuse = () => {};
      const page = open(null);
      server.onChat = (body, signal) =>
        body.protocol === 2
          ? accepts(body, signal)
          : new Promise((resolve) => {
              refuse = () => resolve(json({ error: "Update the page to send this message.", code: "update" }, 400));
            });
      await ask("Asked at once");
      await waitFor(() => expect(server.sent).toHaveLength(1));
      await typeInto(box(), "And one more thing");
      state.usage = withTurns();
      // Any change of its props lets the panel read the new answer.
      page.again({ onScreen: false });
      await act(async () => refuse());
      expect(await screen.findByRole("button", { name: "Stop" })).toBeVisible();
      expect(server.sent).toHaveLength(2);
      expect(screen.getAllByText("Asked at once")).toHaveLength(1);
      // What was typed meanwhile is still being written.
      await waitFor(() => expect(box()).toHaveValue("And one more thing"));
    });

    it("keeps its files, which are uploaded once, and the contract it is about", async () => {
      refuseOld(accepts);
      const { container } = open(null, { focusContract: { contractId: ids.contract, title: "Lease" }, focusDraft: null });
      await waitFor(() => expect(box()).toBeEnabled());
      await userEvent.upload(
        container.querySelector<HTMLInputElement>('input[type="file"]')!,
        new File(["terms"], "terms.txt", { type: "text/plain" }),
      );
      await ask("Compare these");
      await waitFor(() => expect(server.sent).toHaveLength(2));
      expect(server.sent[1]).toMatchObject({
        protocol: 2,
        focusContractId: ids.contract,
        messages: [{ content: "Compare these", fileIds: ["77e3e947-f71f-4ecd-a901-adbf24edbb8a"] }],
      });
      expect(server.fetch.mock.calls.filter(([url]) => String(url).startsWith("/api/chat/files"))).toHaveLength(1);
    });

    it("is not lost when an older usage answer still says there are no turns", async () => {
      state.usage = { ...withTurns(), turns: undefined };
      server.chat();
      refuseOld(accepts);
      open();
      await ask("Asked at once");
      expect(await screen.findByRole("button", { name: "Stop" })).toBeVisible();
      expect(server.sent).toHaveLength(2);
    });

    it("comes back to the composer when the right panel cannot send it either", async () => {
      server.chat();
      refuseOld(() => json({ error: "Chat is temporarily unavailable. Please try again shortly." }, 503));
      open();
      await ask("Asked at once");
      expect(await screen.findByRole("alert")).toHaveTextContent("temporarily unavailable");
      expect(box()).toHaveValue("Asked at once");
      expect(server.sent).toHaveLength(2);
    });
  });

  it("gives back a message this page sent the old way before it knew", () => {
    const file = new File(["x"], "x.txt");
    const runtime = (requestError?: object) => ({
      thread: {
        composer: { getState: () => ({ text: "Typed since", attachments: [] }) },
        getState: () => ({
          messages: [
            { role: "user", content: [{ type: "text", text: "Sent too early" }], attachments: [{ file }] },
            { role: "assistant", status: { type: "incomplete" }, metadata: { custom: { requestError } } },
          ],
        }),
      },
    }) as unknown as Parameters<typeof unsentDraft>[0];
    expect(unsentDraft(runtime({ status: 400 }))).toEqual({ text: "Sent too early\n\nTyped since", files: [file] });
    // Any other end of a reply left its question in the chat.
    expect(unsentDraft(runtime())).toEqual({ text: "Typed since", files: [] });
  });

  it("shows a live turn, never a Parked card, also when new turns are off for the account", async () => {
    state.usage = { ...withTurns(), turns: undefined };
    liveChat({ answerText: "Started before" });
    open();
    expect(await screen.findByText("Started before")).toBeVisible();
    expect(screen.queryByText("Parked")).toBeNull();
    await waitFor(() => expect(server.follows).toHaveLength(1));
    server.settle(settled("Started before, ended after."));
    await send(server.follows[0]!.stream, { seq: 2, type: "done", status: "completed", messageId: "a" });
    expect(await screen.findByText("Started before, ended after.")).toBeVisible();
    // Then the account's own composer is back.
    expect(await screen.findByRole("combobox", { name: "Reply mode" })).toBeVisible();
  });

  it("changes nothing for an account without turns", async () => {
    state.usage = { ...withTurns(), turns: undefined };
    server.chat();
    server.onChat = () => {
      const stream = openStream();
      stream.send({ type: "done", message: "Hello.", persisted: true });
      return stream.response;
    };
    open();
    expect(await screen.findByRole("combobox", { name: "Reply mode" })).toBeVisible();
    await ask("Hello");
    await waitFor(() => expect(server.sent).toHaveLength(1));
    expect(server.sent[0]).not.toHaveProperty("protocol");
    expect(server.sent[0]).toHaveProperty("task");
  });
});

it("announces each phase once, and never a chat's history", async () => {
  server.chat({ messages: [question, settled("Old answer")] });
  const next = acceptNext({ runId: ids.next });
  open();
  await screen.findByText("Old answer");
  const status = document.querySelector('[role="status"].sr-only')!;
  expect(status).toHaveTextContent("");
  const said: string[] = [];
  const watch = new MutationObserver(() => said.push(status.textContent ?? ""));
  watch.observe(status, { childList: true, characterData: true, subtree: true });
  await ask("Search twice");
  await waitFor(() => expect(next.stream).toBeDefined());
  const tool = (id: string, status: string) => ({ type: "tool", activity: { ...call(id, "search_web"), status } });
  await send(next.stream, effort, tool("a", "running"));
  await send(next.stream, tool("a", "complete"), tool("b", "running"), tool("b", "complete"));
  await send(next.stream, { type: "step", step: 0, commentary: true }, { type: "delta", step: 1, text: "Found it." });
  server.settle(settled("Found it.", { runId: ids.next }, { id: "b" }));
  await send(next.stream, { type: "done", status: "completed", messageId: "b" });
  await waitFor(() => expect(status).toHaveTextContent("Reply ready"));
  watch.disconnect();
  expect(said).toEqual(["Generating reply", "Working on your reply", "Reply ready"]);
  expect(within(status as HTMLElement).queryByText(/Found it/)).toBeNull();
});

describe("what its owner has seen", () => {
  const run = (n: number) => `${n}`.repeat(8) + "-f71f-4ecd-a901-adbf24edbb8a";
  const ended = (runId: string) => server.chat({ messages: [question, settled("Done.", { runId })] });

  it("reports a reply once it is on screen in a focused tab, and only once", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    ended(run(1));
    open();
    expect(await screen.findByText("Done.")).toBeVisible();
    expect(server.seen).toEqual([]);
    focus.mockReturnValue(true);
    await show(false);
    expect(server.seen).toEqual([]);
    await show(true);
    expect(server.seen).toEqual([{ threadId: ids.thread, runId: run(1), showing: "reply" }]);
    await show(true);
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(server.seen).toHaveLength(1);
  });

  it("clears the chat's news on the page only when the server holds nothing newer", async () => {
    await withFakeClock(async (advance) => {
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      const listed = { pages: [{ data: [{ id: ids.thread, unread: true, activity: "failed" }, { id: "x", unread: true }] }], pageParams: [0] };
      const known = { busy: false, threads: [{ id: ids.thread, unread: true }, { id: "x", unread: true }] };
      for (const [n, news] of [[6, { unread: true }], [7, {}]] as const) {
        server.news = news;
        ended(run(n));
        const { client, unmount } = open(null);
        client.setQueryData(["chat-threads"], listed);
        client.setQueryData(["chat-threads", "activity"], known);
        act(() => select(ids.thread));
        await screen.findByText("Done.");
        await advance(250);
        await waitFor(() => expect(server.seen).toHaveLength(n - 5));
        await act(async () => {});
        const left = "unread" in news;
        await waitFor(() =>
          expect(client.getQueryData(["chat-threads", "activity"])).toEqual(left ? known : { busy: false, threads: [{ id: "x", unread: true }] }));
        expect(client.getQueryData(["chat-threads"])).toEqual(
          left ? listed : { pages: [{ data: [{ id: ids.thread }, { id: "x", unread: true }] }], pageParams: [0] });
        expect(client.getQueryState(["chat-threads"])!.isInvalidated).toBe(left);
        unmount();
      }
    });
  });

  it("does not report a chat that another part of the workspace covers", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    ended(run(2));
    open(ids.thread, { onScreen: false });
    expect(await screen.findByText("Done.")).toBeInTheDocument();
    expect(server.seen).toEqual([]);
  });

  it("waits until the end of the reply is scrolled into view", async () => {
    await withFakeClock(async (advance) => {
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      let below = 400;
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        // The list of messages goes on below the box that scrolls it.
        const list = this.querySelector(":scope > [data-message-id]");
        return new DOMRect(0, 0, 600, list ? 500 + below : 500);
      });
      ended(run(8));
      open();
      expect(await screen.findByText("Done.")).toBeInTheDocument();
      await advance(400);
      expect(server.seen).toEqual([]);
      const scroll = () => act(async () => void document.querySelector("[data-message-id]")!.parentElement!.parentElement!.dispatchEvent(new Event("scroll")));
      below = 200;
      await scroll();
      expect(server.seen).toEqual([]);
      below = 0;
      await scroll();
      expect(server.seen).toEqual([{ threadId: ids.thread, runId: run(8), showing: "reply" }]);
    });
  });

  it("reports each thing a live reply asks, but not its work", async () => {
    await withFakeClock(async (advance) => {
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      liveChat({ runId: run(3), answerText: "Half" });
      const page = open();
      expect(await screen.findByText("Half")).toBeVisible();
      expect(server.seen).toEqual([]);
      page.unmount();
      const asked = (id: string) =>
        liveChat({ runId: run(3), status: "needs_input", questions: [{ id, text: "Which one?", options: [], blocking: true }] });
      asked("a");
      const { client } = open();
      await screen.findByText("Which one?");
      await advance(250);
      await waitFor(() => expect(server.seen).toHaveLength(1));
      asked("b");
      await act(() => client.invalidateQueries());
      await advance(250);
      await waitFor(() => expect(server.seen).toHaveLength(2));
      // It names what was on screen, so the server can tell it from what came later.
      expect(server.seen).toMatchObject([
        { showing: "requests", requests: ["a"] },
        { showing: "requests", requests: ["b"] },
      ]);
    });
  });

  it("brings the reply a notification names into view when it is not the newest", async () => {
    await withFakeClock(async (advance) => {
      const into = vi.fn();
      Element.prototype.scrollIntoView = into;
      server.chat({
        messages: [
          question,
          settled("The first.", { runId: run(4) }),
          message("q2", 3, "user", "And?"),
          { ...settled("The second.", { runId: run(5) }), id: "a2", position: 4 },
        ],
      });
      open(ids.thread, { focusReplyId: run(4) });
      await screen.findByText("The first.");
      await advance(100);
      await waitFor(() => expect(into).toHaveBeenCalledOnce());
      expect(into.mock.contexts[0]).toHaveTextContent("The first.");
    });
  });
});
