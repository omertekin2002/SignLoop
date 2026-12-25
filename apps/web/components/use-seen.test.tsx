import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ apiClient: { get } }));
import { refreshWorkspaceList, useWorkspaceList } from "@/lib/use-workspace-list";
import { useSeen } from "./use-seen";
import { useThreadActivity } from "./use-thread-activity";

// Reporting a reply as seen stops the reads under way, whose answers may be from before. None may be lost.

const AT = "2026-12-24T10:00:00.000Z";
let title: string;
let lists: number;
/** An answer that takes this long, unless its request is given up. */
const later = <T,>(value: T, ms: number, signal?: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(value), ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    });
  });
beforeEach(() => {
  vi.useFakeTimers();
  title = "New chat";
  lists = 0;
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  get.mockReset().mockImplementation((url: string, { signal }: { signal: AbortSignal }) => {
    if (url.includes("activity")) return later({ data: { data: { threads: [], busy: false, latest: AT } } }, 50, signal);
    lists++;
    return later({ data: { data: [{ id: "t", title, updatedAt: AT }], total: 1, hasMore: false, page: 1, pageSize: 20 } }, 400, signal);
  });
  vi.stubGlobal("fetch", vi.fn(() => later(Response.json({ data: {} }), 100)));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const messages = { current: document.createElement("div") };
document.createElement("div").append(messages.current);
function open(runId: string | null) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(
    ({ run }: { run: string | null }) => {
      const list = useWorkspaceList<{ id: string; title: string; updatedAt: string }>("chat-threads", "/chat/threads", true);
      useThreadActivity(true, list.data);
      useSeen({ threadId: "t", runId: run, requests: null, onScreen: true, messages });
      return list;
    },
    { wrapper, initialProps: { run: runId } },
  );
  return { client, hook };
}

it("still loads the list when a reply is seen before its first answer", async () => {
  const { hook } = open("seen-first");
  await wait(1_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(hook.result.current.data?.length).toBe(1);
});

it("does not lose the list's refresh after a reply ended on screen", async () => {
  const { client, hook } = open(null);
  await wait(1_000);
  title = "Payment terms";
  void refreshWorkspaceList(client, "chat-threads", "/chat/threads").catch(() => {});
  hook.rerender({ run: "seen-during-refresh" });
  await wait(1_000);
  expect(hook.result.current.data?.[0]?.title).toBe("Payment terms");
});

it("reads nothing again when nothing was under way", async () => {
  const { hook } = open(null);
  await wait(1_000);
  const before = [lists, get.mock.calls.length];
  hook.rerender({ run: "seen-at-rest" });
  await wait(1_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect([lists, get.mock.calls.length]).toEqual(before);
});
