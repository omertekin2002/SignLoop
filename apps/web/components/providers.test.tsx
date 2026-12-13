import { useQueryClient } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import Providers, { WorkspaceBoundary } from "@/components/providers";

const session = vi.hoisted(() => ({
  path: "/",
  loading: true,
  user: null as { id: string } | null,
}));

vi.mock("next/navigation", () => ({ usePathname: () => session.path }));
vi.mock("next-themes", () => ({
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@workos-inc/authkit-nextjs/components", () => ({ useAuth: () => session }));

it.each(["/", "/sample"])("preserves the public view on %s when a signed-in session loads", (path) => {
  Object.assign(session, { path, loading: true, user: null });
  const { result, rerender } = renderHook(() => useState(0), { wrapper: Providers });
  act(() => result.current[1](3));
  Object.assign(session, { loading: false, user: { id: "first" } });
  rerender();
  expect(result.current[0]).toBe(3);
});

it.each(["/", "/dashboard", "/contracts/example"])("resets workspace state and data on account change at %s", (path) => {
  Object.assign(session, { path, loading: false, user: { id: "first" } });
  const { result, rerender } = renderHook(
    () => ({ client: useQueryClient(), draft: useState("") }),
    {
      wrapper: ({ children }) => (
        <Providers>
          {path === "/" ? <WorkspaceBoundary>{children}</WorkspaceBoundary> : children}
        </Providers>
      ),
    },
  );
  const first = result.current.client;
  first.setQueryData(["contracts"], ["Private agreement"]);
  act(() => result.current.draft[1]("Private draft"));
  session.user = { id: "second" };
  rerender();
  expect(result.current.draft[0]).toBe("");
  expect(first.getQueryData(["contracts"])).toBeUndefined();
  expect(result.current.client).not.toBe(first);
  first.setQueryData(["contracts"], ["Late response"]);
  expect(result.current.client.getQueryData(["contracts"])).toBeUndefined();
});
