import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ apiClient: { get } }));
import { nextAsk, useThreadActivity } from "./use-thread-activity";

// How often an open page asks, which decides how long the database can sleep.

let visibility: DocumentVisibilityState;
let state: { threads: object[]; busy: boolean; notBefore?: string };
const chat = (id: string, updatedAt = "2026-12-24T10:00:00.000Z") => ({ id, updatedAt });
beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  state = { threads: [], busy: false };
  get.mockReset().mockImplementation(async () => ({ data: { data: structuredClone(state) } }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const show = async (visible: boolean) => {
  visibility = visible ? "visible" : "hidden";
  await act(async () => void window.dispatchEvent(new Event("visibilitychange")));
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  await wait(0);
};
async function open(enabled = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useThreadActivity(enabled), { wrapper });
  await wait(0);
  return hook;
}

it("asks ever more rarely while nothing happens", async () => {
  await open();
  expect(get).toHaveBeenCalledTimes(1);
  // One hour of an idle, visible page: after 1, 2, 4, 8, 15, 15 and 15 minutes.
  await wait(60 * 60_000);
  expect(get).toHaveBeenCalledTimes(8);
  expect([0, 1, 5, 40].map((quiet) => nextAsk(false, quiet))).toEqual([60_000, 120_000, 900_000, 900_000]);
});

it("asks every ten seconds while something is being worked on, and slows down once it ended", async () => {
  state = { threads: [{ id: "a", activity: "working" }], busy: true };
  const { result } = await open();
  expect(result.current!(chat("a"))).toEqual({ activity: "working" });
  await wait(30_000);
  expect(get).toHaveBeenCalledTimes(4);
  state = { threads: [{ id: "a", unread: true }], busy: false };
  // The answer is painted a moment after it came.
  await wait(10_005);
  expect(result.current!(chat("a"))).toEqual({ unread: true });
  expect(result.current!(chat("b"))).toEqual({});
  // Refreshing the list for it asked once more, so the first pause is over already.
  get.mockClear();
  await wait(119_000);
  expect(get).not.toHaveBeenCalled();
  await wait(1_500);
  expect(get).toHaveBeenCalledTimes(1);
});

it("asks nothing in a hidden tab, and at once when it is looked at again", async () => {
  state = { threads: [{ id: "a", activity: "working" }], busy: true };
  await open();
  await show(false);
  get.mockClear();
  await wait(60 * 60_000);
  expect(get).not.toHaveBeenCalled();
  await show(true);
  expect(get).toHaveBeenCalledTimes(1);
});

it("does not hammer a server that fails, and asks nothing when it is off", async () => {
  state = { threads: [], busy: true };
  await open();
  get.mockClear().mockRejectedValue(new Error("down"));
  await wait(10_000);
  expect(get).toHaveBeenCalledTimes(1);
  await wait(50_000);
  expect(get).toHaveBeenCalledTimes(1);
  get.mockClear();
  const { result } = await open(false);
  await wait(60 * 60_000);
  expect(result.current).toBeNull();
});

it("says nothing of a chat that is too old to have been looked at", async () => {
  state = { threads: [{ id: "a", unread: true }], busy: false, notBefore: "2026-12-01T00:00:00.000Z" };
  const { result } = await open();
  expect(result.current!(chat("a"))).toEqual({ unread: true });
  expect(result.current!(chat("newer"))).toEqual({});
  expect(result.current!(chat("oldest looked at", "2026-12-01T00:00:00.001Z"))).toEqual({});
  expect(result.current!(chat("older", "2026-12-01T00:00:00.000Z"))).toBeUndefined();
});
