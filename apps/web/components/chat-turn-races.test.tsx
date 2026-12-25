import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createTurnServer,
  ids,
  json,
  liveTurn,
  message,
  openStream,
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

import { ChatPanel } from "@/components/chat-panel";

const account = { limit: 30, used: 1, remaining: 29, resetAt: "2099-01-01T00:00:00Z", concurrency: { limit: 4, inUse: 0 } };
const withTurns = (turns: object = {}) => ({ account, service: "ok", shared: [], tasks: { automatic: true, files: true, compute: true }, turns });
let server: TurnServer;

beforeEach(() => {
  state.usage = withTurns();
  server = createTurnServer();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.stubGlobal("fetch", server.fetch);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = () => {};
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let select: (id: string | null) => void;
function Host({ start, ...props }: { start: string | null } & Partial<Parameters<typeof ChatPanel>[0]>) {
  const [selected, setSelected] = useState(start);
  select = setSelected;
  return <ChatPanel active {...props} selectedThreadId={selected} onThreadSelected={setSelected} />;
}
function open(start: string | null = ids.thread, props: Partial<Parameters<typeof ChatPanel>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => <QueryClientProvider client={client}><Host start={start} {...props} /></QueryClientProvider>;
  const view = render(tree());
  return { ...view, client, again: () => view.rerender(tree()) };
}
const box = () => screen.getByRole("textbox", { name: "Chat message" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const ask = async (text: string) => {
  await waitFor(() => expect(box()).toBeEnabled());
  await userEvent.setup({ delay: null }).type(box(), text + "{Enter}");
};
const question = message("q", 1, "user", "What changed?", { turnId: ids.turn });
/** A chat with a turn another page started. */
const liveChat = (change = {}) =>
  server.chat({ messages: [question], liveTurn: liveTurn(change), activeRun: { id: ids.run, turnId: ids.turn } });

it("Stop belongs to the visible thread, even if another thread awaits POST headers", async () => {
  server.chat();
  server.chat({
    messages: [question], liveTurn: liveTurn({ runId: ids.next, answerText: "Visible work" }),
    activeRun: { id: ids.next, turnId: ids.turn },
  }, ids.other);
  let accept = () => {};
  server.onChat = (body, signal) => new Promise(resolve => {
    accept = () => {
      const stream = openStream(signal);
      stream.send(server.accept(body));
      resolve(stream.response);
    };
  });
  server.onCommand = () => json({ ok: true, status: "cancelled", seq: 2 });
  open();
  await ask("First chat");
  await waitFor(() => expect(server.sent).toHaveLength(1));
  act(() => select(ids.other));
  await screen.findByText("Visible work");
  await userEvent.setup({ delay: null }).click(button("Stop"));
  await act(async () => accept());
  await waitFor(() => expect(server.commands).toHaveLength(1));
  expect(server.commands[0]).toMatchObject({ runId: ids.next, type: "stop" });
});

it.each(["steer", "queue"])("a failed thread GET after an acknowledged %s cannot give it a second id", async mode => {
  liveChat({ answerText: "Working" });
  const seen = mode === "queue" ? server.queued : server.commands;
  server.onQueue = server.onCommand = () => {
    server.offline = true;
    return json({ ok: true, status: "working", seq: 2, added: "1" });
  };
  open();
  await screen.findByText("Working");
  const submit = () => mode === "queue" ? userEvent.setup({ delay: null }).click(button("Queue")) : userEvent.setup({ delay: null }).type(box(), "{Enter}");
  await userEvent.setup({ delay: null }).type(box(), "Mention fees");
  await submit();
  await waitFor(() => expect(seen).toHaveLength(1));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  server.offline = false;
  if ((box() as HTMLTextAreaElement).value) {
    await submit();
    await waitFor(() => expect(seen).toHaveLength(2));
  }
  expect(new Set(seen.map(({commandId}) => commandId)).size).toBe(1);
});
