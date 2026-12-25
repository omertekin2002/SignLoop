import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ apiClient: { get } }));
import { nextAsk, useThreadActivity } from "./use-thread-activity";

// How often an open page asks, which decides how long the database can sleep.

let visibility: DocumentVisibilityState;
let state: { threads: object[]; busy: boolean; latest?: string; notBefore?: string };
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
type Listed = Parameters<typeof useThreadActivity>[1];
async function open(enabled = true, start?: Listed) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(({ listed }) => useThreadActivity(enabled, listed), { wrapper, initialProps: { listed: start } });
  await wait(0);
  return { ...hook, client };
}
const input = async (event: Event, target: EventTarget = window) => {
  await act(async () => void target.dispatchEvent(event));
  await wait(0);
};

it("asks ever more rarely while nothing happens", async () => {
  await open();
  expect(get).toHaveBeenCalledTimes(1);
  // After 1, 2, 4 and 8 minutes. The next would come after nobody was here for 20, so it never does.
  await wait(15 * 60_000 + 5);
  expect(get).toHaveBeenCalledTimes(5);
  await wait(24 * 60 * 60_000);
  expect(get).toHaveBeenCalledTimes(5);
  expect([0, 1, 5, 40].map((quiet) => nextAsk(false, quiet))).toEqual([60_000, 120_000, 900_000, 900_000]);
});

it("asks every ten seconds while something is being worked on, and slows down once it ended", async () => {
  state = { threads: [{ id: "a", activity: "working" }], busy: true };
  const { result } = await open();
  expect(result.current!.of(chat("a"))).toEqual({ activity: "working" });
  await wait(30_000);
  expect(get).toHaveBeenCalledTimes(4);
  state = { threads: [{ id: "a", unread: true }], busy: false };
  // The answer is painted a moment after it came.
  await wait(10_005);
  expect(result.current!.of(chat("a"))).toEqual({ unread: true });
  expect(result.current!.of(chat("b"))).toEqual({});
  get.mockClear();
  await wait(59_000);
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
  expect(result.current!.of(chat("a"))).toEqual({ unread: true });
  expect(result.current!.of(chat("newer"))).toEqual({});
  expect(result.current!.of(chat("oldest looked at", "2026-12-01T00:00:00.001Z"))).toEqual({});
  const older = chat("older", "2026-12-01T00:00:00.000Z");
  expect(result.current!.of(older)).toEqual({});
  // The list's word counts for how it ended. Work it would have been told of.
  expect(result.current!.of({ ...older, unread: true, activity: "failed" })).toEqual({ unread: true, activity: "failed" });
  expect(result.current!.of({ ...older, activity: "needs_you" })).toEqual({});
});

it("goes on while someone is there, and asks at once when they come back", async () => {
  await open();
  for (let minutes = 0; minutes < 120; minutes += 10) {
    await wait(10 * 60_000);
    await input(new Event("pointermove"));
  }
  const before = get.mock.calls.length;
  expect(before).toBeGreaterThan(9);
  await wait(3 * 60 * 60_000);
  get.mockClear();
  await wait(60 * 60_000);
  expect(get).not.toHaveBeenCalled();
  for (const event of ["pointerdown", "keydown", "wheel", "touchstart", "focus"]) {
    await input(new Event(event));
    expect(get, event).toHaveBeenCalledTimes(1);
    // Once is enough: they are here now.
    await input(new Event(event));
    expect(get, event).toHaveBeenCalledTimes(1);
    await wait(60 * 60_000);
    get.mockClear();
  }
});

it("asks when its window is chosen again, if the answer is over a minute old", async () => {
  await open();
  await wait(3 * 60_000 + 5);
  get.mockClear();
  await input(new Event("focus"));
  expect(get).not.toHaveBeenCalled();
  await wait(90_000);
  await input(new Event("focus"));
  expect(get).toHaveBeenCalledTimes(1);
});

it("does not stop while something is being worked on, or soon after it ended", async () => {
  state = { threads: [{ id: "a", activity: "working" }], busy: true };
  const { result } = await open();
  await wait(30_000);
  vi.setSystemTime(Date.now() + 60 * 60_000);
  await wait(50_000);
  state = { threads: [{ id: "a", unread: true }], busy: false };
  await wait(10_005);
  expect(result.current!.of(chat("a"))).toEqual({ unread: true });
  get.mockClear();
  await wait(15 * 60_000 + 5);
  expect(get).toHaveBeenCalledTimes(4);
  await wait(60 * 60_000);
  expect(get).toHaveBeenCalledTimes(4);
});

it("reads the list again until it holds what changed elsewhere, and no more", async () => {
  const early = "2026-12-24T10:00:00.000Z";
  const late = "2026-12-24T11:00:00.000Z";
  state = { threads: [], busy: false, latest: early };
  const { client, rerender, result } = await open(true, [chat("a", early)]);
  const refreshed = vi.spyOn(client, "invalidateQueries");
  const lists = () => refreshed.mock.calls.filter(([filters]) => filters?.queryKey?.length === 1).length;
  await wait(60_005);
  expect(lists()).toBe(0);
  // A chat that began and ended between two questions, so it was never seen at work.
  state = { threads: [{ id: "new", unread: true }], busy: false, latest: late };
  await wait(2 * 60_000 + 5);
  expect(lists()).toBe(1);
  expect([...result.current!.news]).toEqual(["new"]);
  await wait(10 * 60_000);
  expect(lists()).toBe(1);
  rerender({ listed: [chat("new", late), chat("a", early)] });
  await wait(5);
  expect(lists()).toBe(1);
});

it("reads a list that was already behind at the first answer, also an empty one", async () => {
  state = { threads: [], busy: false, latest: "2026-12-24T11:00:00.000Z" };
  for (const listed of [[], [chat("a")]]) {
    const lists = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    const { unmount } = await open(true, listed);
    expect(lists.mock.calls.some(([filters]) => filters?.queryKey?.length === 1)).toBe(true);
    lists.mockRestore();
    unmount();
  }
});
