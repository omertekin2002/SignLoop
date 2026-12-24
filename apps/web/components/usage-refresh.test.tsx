import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ apiClient: { get } }));
import { useUsage } from "@/lib/usage-client";

// The allowance is renewed every hour, and an open page follows that only while someone is there.
const HOUR = 60 * 60_000;
beforeEach(() => {
  vi.useFakeTimers();
  get.mockReset().mockImplementation(async () => ({
    data: {
      account: {
        limit: 30, used: 0, remaining: 30, concurrency: { limit: 4, inUse: 0 },
        resetAt: new Date((Math.floor(Date.now() / HOUR) + 1) * HOUR).toISOString(),
      },
      service: "ok", shared: [],
    },
  }));
});
afterEach(() => vi.useRealTimers());
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it("looks once after everyone left, and again as soon as someone is back", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  renderHook(() => useUsage(), { wrapper });
  await wait(0);
  expect(get).toHaveBeenCalledTimes(1);
  await wait(30 * 60_000);
  await wait(48 * HOUR);
  expect(get).toHaveBeenCalledTimes(2);
  await act(async () => void window.dispatchEvent(new Event("keydown")));
  await act(async () => void window.dispatchEvent(new Event("keydown")));
  await wait(0);
  expect(get).toHaveBeenCalledTimes(3);
  // Someone at the page sees every renewal.
  for (let passed = 0; passed < 2 * HOUR; passed += HOUR / 6) {
    await wait(HOUR / 6);
    await act(async () => void window.dispatchEvent(new Event("pointermove")));
  }
  expect(get).toHaveBeenCalledTimes(5);
});
