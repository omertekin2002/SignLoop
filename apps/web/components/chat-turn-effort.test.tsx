import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  call, createTurnServer, ids, json, liveTurn, message, openStream, settled, type TurnServer,
} from "./chat-turn-test-server";

vi.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ loading: false, user: { id: "user-1" } }),
}));
vi.mock("@/lib/privacy-consent", () => ({
  PRIVACY_CONSENT_EVENT: "signloop:privacy-consent-change",
  hasPrivacyConsent: () => true,
}));
vi.mock("@/lib/usage-client", async (original) => ({
  ...(await original<typeof import("@/lib/usage-client")>()),
  useUsage: () => ({ data: {
    account: { limit: 30, used: 1, remaining: 29, resetAt: "2099-01-01T00:00:00Z", concurrency: { limit: 4, inUse: 0 } },
    service: "ok", shared: [], turns: {},
  } }),
  syncUsage: vi.fn(),
}));
vi.mock("@/lib/use-workspace-list", () => ({ refreshWorkspaceList: vi.fn().mockResolvedValue(undefined) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

import { ChatPanel } from "@/components/chat-panel";
import { ChatPreferencesCard } from "@/components/chat-preferences-card";
import { ChatTurnActivity } from "@/components/chat-turn-activity";
import { apiClient } from "@/lib/api-client";
import { pendingTurnView, type TurnView } from "@/lib/chat-turn-view";

// The level in the composer, on a reply and in Settings, as a person uses them.

let server: TurnServer;
beforeEach(() => {
  server = createTurnServer();
  vi.stubGlobal("fetch", server.fetch);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.hasPointerCapture = () => false;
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
const open = (start: string | null = ids.thread, props = {}) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Host start={start} {...props} />
    </QueryClientProvider>,
  );
const box = () => screen.getByRole("textbox", { name: "Chat message" });
const level = () => screen.getByRole("combobox", { name: /^Thinking level/ });
const choose = async (name: string) => {
  await userEvent.setup({ delay: null }).click(level());
  await userEvent.setup({ delay: null }).click(await screen.findByRole("option", { name: new RegExp(`^${name}`) }));
};
const ask = async (text: string) => {
  await waitFor(() => expect(box()).toBeEnabled());
  await userEvent.setup({ delay: null }).type(box(), text + "{Enter}");
};
const accepts = () => {
  server.onChat = (body, signal) => {
    const stream = openStream(signal);
    stream.send(server.accept(body));
    return stream.response;
  };
};

describe("the level control", () => {
  it("begins at Auto, at Thinking in a contract chat, and explains each choice", async () => {
    const view = open(null);
    await waitFor(() => expect(level()).toHaveAccessibleName("Thinking level: Auto · Instant"));
    await userEvent.setup({ delay: null }).click(level());
    const options = await screen.findAllByRole("option");
    expect(options.map(({ textContent }) => textContent)).toEqual([
      "AutoStarts at Thinking for contracts and Instant otherwise.",
      "InstantFastest. Can still search the web.",
      "ThinkingTakes more time to reason and plan.",
      "DeepFor long research, analysis and documents.",
    ]);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    view.unmount();
    open(null, { focusContract: { contractId: ids.contract, title: "Lease" } });
    await waitFor(() => expect(level()).toHaveAccessibleName("Thinking level: Auto · Thinking"));
  });

  it("works with the keyboard alone and gives the focus back", async () => {
    server.chat();
    open();
    await waitFor(() => expect(level()).toBeEnabled());
    level().focus();
    await userEvent.setup({ delay: null }).keyboard("{Enter}");
    await screen.findByRole("listbox");
    await userEvent.setup({ delay: null }).keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(level()).toHaveFocus();
    await userEvent.setup({ delay: null }).keyboard("{Enter}");
    await screen.findByRole("listbox");
    const nav = userEvent.setup({ delay: null });
    for (const key of ["{ArrowDown}", "{ArrowDown}", "{ArrowDown}", "{Enter}"]) {
      await nav.keyboard(key);
    }
    expect(level()).toHaveAccessibleName("Thinking level: Deep");
    expect(level()).toHaveFocus();
  });

  it("sends the level, which the chat then remembers, and keeps an unsent choice to its chat", async () => {
    server.chat({ effort: { choice: "auto", level: "thinking" } });
    server.chat({ effort: { choice: "instant", level: "instant" } }, ids.other);
    accepts();
    open();
    await waitFor(() => expect(level()).toHaveAccessibleName("Thinking level: Auto · Thinking"));
    await choose("Deep");
    select(ids.other);
    await waitFor(() => expect(level()).toHaveAccessibleName("Thinking level: Instant"));
    select(ids.thread);
    await waitFor(() => expect(level()).toHaveAccessibleName("Thinking level: Deep"));
    await ask("A report");
    await waitFor(() => expect(server.sent).toHaveLength(1));
    expect(server.sent[0]).toMatchObject({ level: "deep" });
    expect(level()).toHaveAccessibleName("Thinking level: Deep");
  });

  it("carries a new chat's choice into the chat, and shows what another page chose later", async () => {
    accepts();
    open(null);
    await waitFor(() => expect(level()).toBeEnabled());
    await choose("Thinking");
    await ask("Compare");
    await waitFor(() => expect(server.sent[0]).toMatchObject({ level: "thinking", threadId: ids.thread }));
    await waitFor(() => expect(level()).toHaveAccessibleName("Thinking level: Thinking"));
    // Another tab sent its message at Instant; this one chose nothing since.
    server.chat({ ...server.threads[ids.thread], effort: { choice: "instant", level: "instant" } });
    server.chat({}, ids.other);
    select(ids.other);
    await waitFor(() => expect(level()).toHaveAccessibleName("Thinking level: Auto · Instant"));
    select(ids.thread);
    await waitFor(() => expect(level()).toHaveAccessibleName("Thinking level: Instant"));
  });

  it("queues a message with its level, and asks a failed question again at the chat's", async () => {
    server.chat({
      messages: [message("q", 1, "user", "First")], liveTurn: liveTurn(),
      queue: [{ id: ids.next, text: "Waiting", files: [], level: "deep", blocked: "stopped" }],
    });
    const view = open();
    await screen.findByText("Waiting");
    expect(within(screen.getByRole("region", { name: "Queued messages" })).getByText("Deep")).toBeVisible();
    await choose("Thinking");
    await userEvent.setup({ delay: null }).type(box(), "Next one");
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Queue" }));
    await waitFor(() => expect(server.queued[0]?.body).toMatchObject({ type: "queue", text: "Next one", level: "thinking" }));
    view.unmount();

    server.chat({
      messages: [message("q", 1, "user", "First", { turnId: ids.turn }), settled("Broken", { status: "failed" })],
      effort: { choice: "deep", level: "deep" },
    });
    accepts();
    open();
    await userEvent.setup({ delay: null }).click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(server.sent.at(-1)).toMatchObject({ level: "deep" }));
  });
});

describe("an offer to think longer", () => {
  const effortOffer = {
    id: ids.next, from: "instant" as const, to: "thinking" as const,
    reason: "Comparing three official texts", expiresAt: "2099-01-01T00:00:00Z",
  };
  const chat = (change = {}) =>
    server.chat({
      messages: [message("q", 1, "user", "Compare"), settled("Short.", { effortOffer: { ...effortOffer, ...change } })],
      effort: { choice: "auto", level: "instant" },
    });
  const card = () => screen.findByRole("region", { name: "SignLoop suggests Thinking for this: Comparing three official texts." });

  it("is on the saved reply, and Think longer works on it once", async () => {
    chat();
    let stream: ReturnType<typeof openStream> | undefined;
    server.onCommand = (_command, signal) => {
      stream = openStream(signal);
      stream.send(server.accept({ threadId: ids.thread, turnId: ids.other, messages: [{ content: "Think longer about this and answer again." }] }));
      return stream.response;
    };
    open();
    const press = within(await card()).getByRole("button", { name: "Think longer" });
    await userEvent.setup().dblClick(press);
    expect(await screen.findByText("Think longer about this and answer again.")).toBeVisible();
    expect(server.commands).toHaveLength(1);
    expect(server.commands[0]).toMatchObject({ runId: ids.run, body: { type: "accept_effort", offerId: ids.next } });
    // The first answer stays, without the offer.
    expect(screen.getByText("Short.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Think longer" })).toBeNull();
    expect(box()).toHaveFocus();
  });

  it("goes away with Keep Instant, and says why it could not be taken up", async () => {
    chat();
    server.onCommand = () => json({ error: "This reply has changed. Reload the chat to see where it stands.", code: "stale" }, 409);
    open();
    await userEvent.setup({ delay: null }).click(within(await card()).getByRole("button", { name: "Think longer" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This reply has changed.");
    server.onCommand = () => {
      chat({ declined: true });
      return json({ ok: true, seq: 1, status: "completed" });
    };
    await waitFor(() => expect(screen.getByRole("button", { name: "Keep Instant" })).toBeEnabled());
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Keep Instant" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Think longer" })).toBeNull());
    expect(server.commands.at(-1)!.body).toEqual({ type: "decline_effort", offerId: ids.next });
    expect(box()).toHaveFocus();
  });

  it.each([{ usedBy: "x" }, { declined: true }, { expiresAt: "2020-01-01T00:00:00Z" }])("is not shown with %o", async (change) => {
    chat(change);
    open();
    expect(await screen.findByText("Short.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Think longer" })).toBeNull();
  });
});

describe("a change of level on a reply", () => {
  const view = (change: Partial<TurnView>): TurnView => ({
    ...pendingTurnView(), runId: "run", status: "working", model: "claude-opus-5-6", level: "thinking",
    effortTrail: [
      { step: 0, model: "m", level: "instant", by: "thread" },
      { step: 1, model: "m", level: "thinking", by: "model", reason: "Comparing three texts" },
    ],
    ...change,
  });
  const divider = "Thinking harder · Comparing three texts";

  it("stands alone when no tool was used, and beside a short reply's one line", async () => {
    const { rerender } = render(<ChatTurnActivity view={view({ status: "completed" })} />);
    expect(screen.getByRole("listitem")).toHaveTextContent(divider);
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<ChatTurnActivity view={view({ status: "completed", toolActivity: [call("a", "search_web", { step: 1 })] })} />);
    const line = screen.getByRole("button", { name: "Searched 1 query" });
    const seen = () => screen.getAllByText(divider).filter((item) => !item.closest("[hidden]"));
    expect(seen()).toHaveLength(1);
    await userEvent.setup({ delay: null }).click(line);
    expect(seen()).toHaveLength(1);
    expect(screen.getAllByRole("listitem").map(({ textContent }) => textContent)).toEqual([divider, "Searched: target aDone"]);
  });
});

it("saves Think longer automatically", async () => {
  const put = vi.spyOn(apiClient, "put").mockResolvedValue({ data: {} } as never);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatPreferencesCard chat={{ followUp: "steer", longWorkAsk: false, effortAuto: true }} />
    </QueryClientProvider>,
  );
  const box = screen.getByRole("checkbox", { name: /^Think longer automatically/ });
  expect(box).toBeChecked();
  await userEvent.setup({ delay: null }).click(box);
  expect(put).toHaveBeenCalledWith("/settings", { effortAuto: false });
  expect(screen.getByRole("checkbox", { name: /^Starting long work/ })).not.toBeChecked();
});
