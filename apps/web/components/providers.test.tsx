import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Providers, { useNavigatedInApp, WorkspaceBoundary } from "@/components/providers";

const session = vi.hoisted(() => ({
  path: "/dashboard",
  loading: true,
  user: null as { id: string } | null,
}));

vi.mock("next/navigation", () => ({ usePathname: () => session.path }));
// jsdom has no matchMedia for the theme's system preference; theming is not under test.
vi.mock("next-themes", () => ({
  ThemeProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
const tendPush = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/push-client", () => ({ tendPush }));
vi.mock("@workos-inc/authkit-nextjs/components", () => ({ useAuth: () => session }));

type Auth = { loading: boolean; user: { id: string } | null };

/** Records the client each render sees, and each mount of the app's subtree. */
function Probe({ clients, mounts }: { clients: QueryClient[]; mounts: { count: number } }) {
  const client = useQueryClient();
  clients.push(client);
  useEffect(() => {
    mounts.count += 1;
  }, [mounts]);
  return <p>Probe</p>;
}

function setup() {
  const clients: QueryClient[] = [];
  const mounts = { count: 0 };
  const tree = () => (
    <Providers>
      <Probe clients={clients} mounts={mounts} />
    </Providers>
  );
  const view = render(tree());
  const resolve = (auth: Auth) => {
    Object.assign(session, auth);
    view.rerender(tree());
  };
  return { clients, mounts, resolve };
}

beforeEach(() => {
  Object.assign(session, { path: "/dashboard", loading: true, user: null });
});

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

it("keeps a workspace boundary's state on a public page when the session first loads", () => {
  Object.assign(session, { path: "/", loading: true, user: null });
  const { result, rerender } = renderHook(() => useState(""), {
    wrapper: ({ children }) => (
      <Providers>
        <WorkspaceBoundary>{children}</WorkspaceBoundary>
      </Providers>
    ),
  });
  act(() => result.current[1]("Early draft"));
  Object.assign(session, { loading: false, user: { id: "first" } });
  rerender();
  expect(result.current[0]).toBe("Early draft");
});

it("reports an in-app navigation from the render that moves routes on, and keeps it", () => {
  Object.assign(session, { path: "/dashboard", loading: false, user: { id: "first" } });
  const seen: boolean[] = [];
  function Page() {
    seen.push(useNavigatedInApp());
    return null;
  }
  const { rerender } = render(<Providers><Page /></Providers>);
  // A page load, whenever auth answers.
  expect(seen.at(-1)).toBe(false);

  session.path = "/contracts/example";
  rerender(<Providers><Page /></Providers>);
  expect(seen.at(-1)).toBe(true);

  // Back where the document loaded, still reached in the app.
  session.path = "/dashboard";
  rerender(<Providers><Page /></Providers>);
  expect(seen.at(-1)).toBe(true);
});

describe("Providers", () => {
  it("keeps the loading client and the mounted app when auth resolves to a user", () => {
    const { clients, mounts, resolve } = setup();
    const loadingClient = clients.at(-1)!;
    loadingClient.setQueryData(["started-while-loading"], "kept");
    expect(mounts.count).toBe(1);

    resolve({ loading: false, user: { id: "user-a" } });

    expect(clients.at(-1)).toBe(loadingClient);
    expect(new Set(clients).size).toBe(1);
    expect(mounts.count).toBe(1);
    expect(loadingClient.getQueryData(["started-while-loading"])).toBe("kept");
  });

  it("keeps the loading client and the mounted app when auth resolves to signed out", () => {
    const { clients, mounts, resolve } = setup();
    const loadingClient = clients.at(-1)!;

    resolve({ loading: false, user: null });

    expect(clients.at(-1)).toBe(loadingClient);
    expect(new Set(clients).size).toBe(1);
    expect(mounts.count).toBe(1);
  });

  it("replaces a loading client that already holds data when auth resolves to signed out", () => {
    const { clients, mounts, resolve } = setup();
    const loadingClient = clients.at(-1)!;
    loadingClient.setQueryData(["read-before-sign-out"], "previous session");

    resolve({ loading: false, user: null });

    const next = clients.at(-1)!;
    expect(next).not.toBe(loadingClient);
    expect(next.getQueryData(["read-before-sign-out"])).toBeUndefined();
    expect(loadingClient.getQueryCache().getAll()).toHaveLength(0);
    expect(mounts.count).toBe(2);
  });

  it("replaces a loading client with a read in flight when auth resolves to signed out", async () => {
    const { clients, mounts, resolve } = setup();
    const loadingClient = clients.at(-1)!;
    let answer!: (value: string) => void;
    const read = loadingClient.fetchQuery({
      queryKey: ["in-flight-before-sign-out"],
      queryFn: () => new Promise<string>((finish) => (answer = finish)),
    });

    resolve({ loading: false, user: null });
    answer("previous session");
    await read.catch(() => undefined);

    const next = clients.at(-1)!;
    expect(next).not.toBe(loadingClient);
    expect(next.getQueryData(["in-flight-before-sign-out"])).toBeUndefined();
    expect(mounts.count).toBe(2);
  });

  it("keeps the client while auth reloads after resolving", () => {
    const { clients, mounts, resolve } = setup();
    resolve({ loading: false, user: { id: "user-a" } });
    const client = clients.at(-1)!;

    resolve({ loading: true, user: null });
    resolve({ loading: false, user: { id: "user-a" } });

    expect(clients.at(-1)).toBe(client);
    expect(mounts.count).toBe(1);
  });

  it("gives another user a new client, retires the old one, and remounts the app", async () => {
    const { clients, mounts, resolve } = setup();
    resolve({ loading: false, user: { id: "user-a" } });
    const first = clients.at(-1)!;
    first.setQueryData(["contract", "shared-id"], { title: "Owner A" });
    const cancel = vi.spyOn(first, "cancelQueries");

    resolve({ loading: false, user: { id: "user-b" } });

    const next = clients.at(-1)!;
    expect(next).not.toBe(first);
    expect(next.getQueryData(["contract", "shared-id"])).toBeUndefined();
    expect(mounts.count).toBe(2);
    await waitFor(() => expect(cancel).toHaveBeenCalled());
    expect(first.getQueryCache().getAll()).toHaveLength(0);
  });

  it("gives a signed-out session a new client and remounts the app after a sign-out", () => {
    const { clients, mounts, resolve } = setup();
    resolve({ loading: false, user: { id: "user-a" } });
    const first = clients.at(-1)!;
    first.setQueryData(["projects"], ["Owner A's project"]);

    resolve({ loading: false, user: null });

    const next = clients.at(-1)!;
    expect(next).not.toBe(first);
    expect(next.getQueryData(["projects"])).toBeUndefined();
    expect(first.getQueryCache().getAll()).toHaveLength(0);
    expect(mounts.count).toBe(2);
  });

  it("does not refetch a read started while auth was loading once it resolves", async () => {
    const queryFn = vi.fn(async () => "answer");
    function Reader() {
      const { data } = useQuery({ queryKey: ["while-loading"], queryFn });
      return <p>{data ?? "pending"}</p>;
    }
    const tree = () => (
      <Providers>
        <Reader />
      </Providers>
    );
    const view = render(tree());
    expect(await screen.findByText("answer")).toBeInTheDocument();

    act(() => {
      Object.assign(session, { loading: false, user: { id: "user-a" } });
      view.rerender(tree());
    });

    expect(screen.getByText("answer")).toBeInTheDocument();
    expect(queryFn).toHaveBeenCalledOnce();
  });
});

describe("notifications left on by someone else", () => {
  const withWorkers = (count: number) =>
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistrations: async () => Array.from({ length: count }) },
    });
  beforeEach(() => tendPush.mockClear());
  afterEach(() => void Reflect.deleteProperty(navigator, "serviceWorker"));

  it("are looked after on every page someone arrives at signed in, for each account", async () => {
    withWorkers(1);
    session.path = "/contracts/1";
    const { resolve } = setup();
    expect(tendPush).not.toHaveBeenCalled();
    resolve({ loading: false, user: { id: "a" } });
    await waitFor(() => expect(tendPush).toHaveBeenLastCalledWith("a"));
    resolve({ loading: false, user: { id: "b" } });
    await waitFor(() => expect(tendPush).toHaveBeenLastCalledWith("b"));
    expect(tendPush).toHaveBeenCalledTimes(2);
  });

  it("cost nothing in a browser that never had any", async () => {
    withWorkers(0);
    const { resolve } = setup();
    resolve({ loading: false, user: { id: "a" } });
    await act(async () => {});
    expect(tendPush).not.toHaveBeenCalled();
  });
});
