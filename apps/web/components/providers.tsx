"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { ThemeProvider } from "next-themes";
import { usePathname } from "next/navigation";
import { createContext, Fragment, useContext, useEffect, useState } from "react";
import { shouldRetryQuery } from "@/lib/query-retry";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      // Treat fetched data as fresh for 60s so tabbing back to the app doesn't refetch every list
      // on each window focus. Mutations still invalidate affected queries explicitly.
      queries: { staleTime: 60_000, retry: shouldRetryQuery },
    },
  });
}

type ClientState = {
  client: QueryClient;
  /** Keys account-specific subtrees: a new generation remounts them with the new client. */
  generation: number;
  /** The identity this client serves; null until auth first resolves. */
  resolvedIdentity: string | null;
};

/** True when the client holds a read, or has one in flight, that a session may have authorized. */
function holdsData(client: QueryClient) {
  return client
    .getQueryCache()
    .getAll()
    .some((query) => query.state.data !== undefined || query.state.fetchStatus === "fetching");
}

/**
 * The client for the identity auth reports. The first resolution adopts the client used while auth
 * loaded, so a hard load neither remounts the app nor refetches what it started. Signed-out reads
 * hold nothing to leak, but a client that holds data, or is still fetching it, when the first answer
 * is "anonymous" may have read a session that has since ended, so it is replaced. Every later change of identity
 * gets a fresh client and a new generation.
 */
function nextClientState(state: ClientState, identity: string): ClientState {
  if (
    state.resolvedIdentity === null &&
    !(identity === "anonymous" && holdsData(state.client))
  ) {
    return { ...state, resolvedIdentity: identity };
  }
  return {
    client: createQueryClient(),
    generation: state.generation + 1,
    resolvedIdentity: identity,
  };
}

const IdentityGenerationContext = createContext(0);
const NavigatedInAppContext = createContext(false);

/**
 * True once this document has moved between routes without a page load, so a page that mounts
 * now was reached in the app rather than loaded (reloaded, typed or opened in a new tab).
 */
export function useNavigatedInApp() {
  return useContext(NavigatedInAppContext);
}

/** For tests of a page reached in the app. */
export const NavigatedInAppProvider = NavigatedInAppContext.Provider;

/** Keep account-specific UI isolated even when mounted on a public page. */
export function WorkspaceBoundary({ children }: { children: React.ReactNode }) {
  const generation = useContext(IdentityGenerationContext);
  return <Fragment key={generation}>{children}</Fragment>;
}

export default function Providers({ children }: { children: React.ReactNode }) {
  const { loading, user } = useAuth();
  // Null while loading, including a later reload of auth: the current client stays until an
  // identity is known.
  const identity = loading ? null : (user?.id ?? "anonymous");
  const [state, setState] = useState<ClientState>(() => ({
    client: createQueryClient(),
    generation: 0,
    resolvedIdentity: null,
  }));
  const pathname = usePathname();
  // The session read can finish after a visitor has already picked a chapter or a sample party.
  // Keep those public pages mounted. Home wraps its chat branch in WorkspaceBoundary separately.
  const publicPage = pathname === "/" || pathname === "/sample" || pathname === "/privacy";
  // Sticky, and known in the render that mounts the next route. Not tied to when auth answers,
  // which can come before or after a loaded page's first render.
  const [firstPathname] = useState(pathname);
  const [navigated, setNavigated] = useState(false);
  const navigatedInApp = navigated || pathname !== firstPathname;
  if (navigatedInApp && !navigated) setNavigated(true);

  // Adjusted during render, so no child renders the next identity against the previous client.
  let current = state;
  if (identity !== null && identity !== state.resolvedIdentity) {
    current = nextClientState(state, identity);
    setState(current);
  }
  const queryClient = current.client;

  // On every page someone can arrive at signed in, not only the dashboard. Loaded only where this browser
  // has a service worker, which only notifications register.
  const userId = user?.id;
  useEffect(() => {
    if (!userId || !("serviceWorker" in navigator)) return;
    void navigator.serviceWorker
      .getRegistrations()
      .then(async ({ length }) => {
        if (length) await (await import("@/lib/push-client")).tendPush(userId);
      })
      .catch(() => {});
  }, [userId]);

  // A separate client per resolved identity isolates both cached queries and late mutation
  // callbacks. An old account can only write to its retired client, never the next user's cache.
  useEffect(
    () => () => {
      void queryClient.cancelQueries();
      queryClient.clear();
    },
    [queryClient],
  );

  return (
    // Dark is Dala's reference theme, so it stays the default until the user picks light or system.
    <ThemeProvider attribute="class" defaultTheme="dark" enableSystem disableTransitionOnChange>
      <QueryClientProvider client={queryClient}>
        <IdentityGenerationContext.Provider value={current.generation}>
          <NavigatedInAppContext.Provider value={navigatedInApp}>
            {/* Remount local component/runtime state as well as replacing the query cache. */}
            <Fragment key={publicPage ? "public" : current.generation}>{children}</Fragment>
          </NavigatedInAppContext.Provider>
        </IdentityGenerationContext.Provider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}
