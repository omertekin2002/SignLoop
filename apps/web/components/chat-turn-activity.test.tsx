import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatMessage, toRuntimeMessages } from "@/components/chat-message";
import { ChatTurnActivity, ChatTurnHeader } from "@/components/chat-turn-activity";
import { pendingTurnView, type TurnView } from "@/lib/chat-turn-view";
import type { ChatThreadMessage } from "@/lib/workspace-query-options";
import { call, message, settled } from "./chat-turn-test-server";

const view = (change: Partial<TurnView> = {}): TurnView => ({
  ...pendingTurnView(), runId: "run", status: "working", model: "claude-opus-5-6", level: "instant", ...change,
});
const calls = (n: number, last: Parameters<typeof call>[2] = {}) =>
  Array.from({ length: n }, (_, index) => call(`${index + 1}`, "read_url", { step: index, ...(index === n - 1 ? last : {}) }));
const toggle = () => screen.getByRole("button", { expanded: undefined, name: /Worked for|steps|Read|Search|Used/ });

describe("the steps of a reply", () => {
  it("shows nothing for a reply that used no tool", () => {
    const { container, rerender } = render(<ChatTurnActivity view={view({ answering: true })} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<ChatTurnActivity view={view({ status: "completed", answering: true, activeMs: 9_000 })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows two searches as one line that opens", async () => {
    const searches = [call("cloud rules", "search_web"), call("switching", "search_web")];
    render(<ChatTurnActivity view={view({ status: "completed", toolActivity: searches })} />);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByRole("listitem")).toBeNull();
    const line = screen.getByRole("button", { name: "Searched 2 queries", expanded: false });
    await userEvent.setup({ delay: null }).tab();
    expect(line).toHaveFocus();
    await userEvent.setup({ delay: null }).keyboard("{Enter}");
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Searched: target cloud rulesDone", "Searched: target switchingDone",
    ]);
  });

  it("says what a short reply is doing, with its newest note", () => {
    render(<ChatTurnActivity view={view({
      commentary: [{ step: 0, text: "Looking for the rule." }],
      toolActivity: [call("data act", "search_web", { status: "running" })],
    })} />);
    expect(screen.getByRole("button", { name: "Searching: target data act", expanded: false })).toBeVisible();
    expect(screen.getByText("Looking for the rule.", { selector: "p" })).toBeVisible();
  });

  it("keeps a long reply's latest five steps open while it works, and folds them when it ends", async () => {
    const running = view({ toolActivity: calls(12, { status: "running" }) });
    const { rerender } = render(<ChatTurnActivity view={running} />);
    expect(screen.getByRole("button", { name: "12 steps", expanded: true })).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    expect(screen.getAllByRole("listitem").at(-1)).toHaveTextContent("Reading page: target 12Running");
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Show 7 earlier steps" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(12);

    rerender(<ChatTurnActivity view={{ ...running, status: "completed", activeMs: 362_000, toolActivity: calls(12) }} />);
    const folded = screen.getByRole("button", { name: "Worked for 6m 02s", expanded: false });
    expect(screen.queryByRole("listitem")).toBeNull();
    await userEvent.setup({ delay: null }).click(folded);
    expect(screen.getAllByRole("listitem")).toHaveLength(12);
  });

  it("leaves a list its reader closed closed while the reply works", async () => {
    const { rerender } = render(<ChatTurnActivity view={view({ toolActivity: calls(4) })} />);
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "4 steps" }));
    rerender(<ChatTurnActivity view={view({ toolActivity: calls(5) })} />);
    expect(screen.getByRole("button", { name: "5 steps", expanded: false })).toBeVisible();
  });

  it("explains a request that was not sent, and names an unknown tool", async () => {
    render(<ChatTurnActivity view={view({ toolActivity: [
      call("a", "search_web", { status: "error", refused: "private" }),
      call("b", "quantum_probe"),
      call("c", "read_url", { status: "error" }),
    ] })} />);
    const [refused, unknown, failed] = screen.getAllByRole("listitem");
    expect(refused).toHaveTextContent("Search not sent: target aThis request could carry text from your files or contracts.Not sent");
    expect(unknown).toHaveTextContent("Used quantum_probe: target bDone");
    expect(failed).toHaveTextContent("Page unavailable: target cFailed");
  });

  it("shows the plan inside the reply while it works", () => {
    const plan = { updatedAt: "2026-12-24T00:00:00.000Z", items: [
      { text: "Read the clause", status: "done" as const }, { text: "Compare", status: "in_progress" as const },
    ] };
    const { rerender } = render(<ChatTurnActivity view={view({ plan })} />);
    expect(screen.getByRole("region", { name: "Plan" })).toHaveTextContent(/1 of 2 done· Compare/);
    rerender(<ChatTurnActivity view={view({ plan, status: "completed" })} />);
    expect(screen.queryByRole("region", { name: "Plan" })).toBeNull();
  });

  it("turns no icon for people who asked for less motion", () => {
    const { container } = render(<ChatTurnActivity view={view({ toolActivity: calls(3, { status: "running" }) })} />);
    const spinners = container.querySelectorAll(".animate-spin");
    expect(spinners).toHaveLength(1);
    expect(spinners[0]).toHaveClass("motion-reduce:animate-none");
    expect(toggle().querySelector("svg")).toHaveClass("motion-reduce:transition-none");
  });
});

describe("the header", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  it("counts the time while the reply works, and stops while it waits", () => {
    const working = view({ toolActivity: calls(1), activeMs: 60_000, measuredAt: 1_000_000 });
    const { rerender, container } = render(<ChatTurnHeader view={working} />);
    expect(container).toHaveTextContent(/Opus 5\.6 · Instant· Working · 1m 00s/);
    act(() => vi.advanceTimersByTime(74_000));
    expect(container).toHaveTextContent("Working · 2m 14s");
    rerender(<ChatTurnHeader view={{ ...working, status: "waiting", activeMs: 134_000 }} />);
    act(() => vi.advanceTimersByTime(60_000));
    expect(container).toHaveTextContent("Waiting to continue");
    rerender(<ChatTurnHeader view={{ ...working, status: "cancelled", activeMs: 134_000 }} />);
    expect(container).toHaveTextContent("Stopped after 2m 14s");
  });
});

describe("a saved reply", () => {
  function Thread({ messages }: { messages: ThreadMessageLike[] }) {
    const runtime = useExternalStoreRuntime({ messages, convertMessage: (item: ThreadMessageLike) => item, onNew: async () => {} });
    return (
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root><ThreadPrimitive.Messages components={{ Message: ChatMessage }} /></ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
    );
  }
  const thread = (...messages: ChatThreadMessage[]) => render(<Thread messages={toRuntimeMessages(messages)} />);
  const asked = message("q", 1, "user", "Why?");

  it("shows only text and who wrote it when no tool was used", async () => {
    thread(asked, settled("Because."));
    expect(await screen.findByText("Because.")).toBeVisible();
    expect(screen.getByText("Opus 5.6 · Instant")).toBeVisible();
    expect(screen.queryByText(/Worked|step/i)).toBeNull();
  });

  it("offers no action where the reply is only shown", async () => {
    thread(asked, settled("Half.", { status: "partial", continuation: { expiresAt: "2099-01-01T00:00:00Z" } }, { interrupted: "error" }));
    expect(await screen.findByText("Partly done")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Keep working|Retry/ })).toBeNull();
    expect(screen.queryByText(/Reply interrupted/)).toBeNull();
  });

  it("leaves replies without a turn as they were", async () => {
    thread(asked, message("a", 2, "assistant", "Old.", { model: "vendor/model", toolActivity: [call("a", "search_web")] }));
    expect(await screen.findByText("Old.")).toBeVisible();
    expect(screen.getByText("vendor/model")).toBeVisible();
    expect(screen.getByText("Searched: target a")).toBeVisible();
    expect(within(document.body).queryByRole("button", { name: /Searched/ })).toBeNull();
  });
});
