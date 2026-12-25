import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatVisual, ChatVisualsContext, collectVisuals, TurnVisuals, VisualReference } from "./chat-visual";

vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "dark" }) }));

const visual = { id: "3fa85f64-0000-4000-8000-000000000001", callId: "call", title: "Fees by month", url: "/api/chat/threads/00000000-0000-4000-8000-0000000000aa/visuals/3fa85f64-0000-4000-8000-000000000001" };
const page = { title: visual.title, description: "January 3, February 5.", html: "<p>chart</p>", chart: false };
const serve = (body: unknown, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));
const show = (node: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })}>{node}</QueryClientProvider>);
const frame = async () => (await screen.findByTitle(visual.title)) as HTMLIFrameElement;
const say = (from: Window | null, data: unknown) =>
  act(() => void window.dispatchEvent(new MessageEvent("message", { data, source: from })));

beforeEach(() => {
  sessionStorage.clear();
  serve({ data: page });
});
afterEach(() => vi.restoreAllMocks());

it("shows the page in a sealed frame that can only ask for a height", async () => {
  show(<ChatVisual visual={visual} />);
  const box = await frame();
  expect(box.getAttribute("sandbox")).toBe("allow-scripts");
  expect(box.srcdoc).toContain("connect-src 'none'");
  await say(box.contentWindow, { signloopVisual: 1, type: "height", height: 420.2 });
  expect(box.style.height).toBe("421px");
  await say(window, { signloopVisual: 1, type: "height", height: 999 });
  expect(box.style.height).toBe("421px");
  await say(box.contentWindow, { signloopVisual: 1, type: "height", height: 1e9 });
  expect(box.style.height).toBe("1600px");
  await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "In words" }));
  expect(screen.getByText(page.description)).toBeVisible();
});

it("says it in words when the page breaks before it is ready, and not afterwards", async () => {
  const first = show(<ChatVisual visual={visual} />);
  await say((await frame()).contentWindow, { signloopVisual: 1, type: "error", message: "x is not defined" });
  expect(screen.getByText(/didn’t work.*x is not defined/)).toBeVisible();
  expect(screen.getByText(page.description)).toBeVisible();
  expect(screen.queryByTitle(visual.title)).toBeNull();
  first.unmount();
  show(<ChatVisual visual={visual} />);
  const box = await frame();
  await say(box.contentWindow, { signloopVisual: 1, type: "ready" });
  await say(box.contentWindow, { signloopVisual: 1, type: "error", message: "late" });
  expect(await frame()).toBe(box);
});

it("does not start a page by itself again that never finished loading", async () => {
  sessionStorage.setItem(`signloop:visual:${visual.id}`, "1");
  show(<ChatVisual visual={visual} />);
  expect(await screen.findByText(/didn’t finish loading last time/)).toBeVisible();
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(screen.queryByTitle(visual.title)).toBeNull();
  await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Show it" }));
  await say((await frame()).contentWindow, { signloopVisual: 1, type: "ready" });
  expect(sessionStorage.length).toBe(0);
});

it("refuses a stored page in which the browser finds what the server did not", async () => {
  serve({ data: { ...page, html: '<svg><style><iframe src="https://a.example/"></iframe></style></svg><iframe></iframe>' } });
  show(<ChatVisual visual={visual} />);
  expect(await screen.findByText(/cannot be shown safely/)).toBeVisible();
  expect(screen.queryByTitle(visual.title)).toBeNull();
});

// Its three further questions wait 500, 1,000 and 2,000 ms.
const shortenPauses = (...pauses: number[]) => {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0, ...rest: []) =>
    real(run, pauses.includes(ms) ? 5 : ms, ...rest)) as typeof setTimeout);
};

it("says when it was deleted, after asking again", async () => {
  shortenPauses(500, 1_000, 2_000);
  serve({ error: "gone" }, 404);
  show(<ChatVisual visual={visual} />);
  expect(await screen.findByText("This visual is no longer available.", {}, { timeout: 5_000 })).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("waits for one that was announced before it was saved", async () => {
  // Not 1,000 ms: that is also how long Testing Library waits.
  shortenPauses(500);
  serve({ data: page });
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "gone" }, { status: 404 }));
  show(<ChatVisual visual={visual} />);
  expect(await frame()).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("is placed where the answer names it, and after the steps when it does not", async () => {
  const known = collectVisuals([visual]);
  const placed = show(
    <ChatVisualsContext.Provider value={known}>
      <VisualReference id="visual:3fa85f64" alt="Fees" />
      <VisualReference id="visual:00000000" alt="Another chat’s" />
      <TurnVisuals visuals={[visual]} answer="See ![Fees](visual:3fa85f64)" />
    </ChatVisualsContext.Provider>,
  );
  expect(await screen.findAllByRole("figure")).toHaveLength(1);
  expect(screen.getByText("Another chat’s")).toBeVisible();
  placed.unmount();
  show(<TurnVisuals visuals={[visual]} answer="See the chart." />);
  expect(await screen.findAllByRole("figure")).toHaveLength(1);
});
