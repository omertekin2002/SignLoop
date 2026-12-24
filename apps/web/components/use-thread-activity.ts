"use client";

import { useEffect, useMemo, useRef } from "react";
import { useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useTurnChanges } from "@/components/use-chat-turn";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import { apiClient } from "@/lib/api-client";
import type { ThreadActivity } from "@/lib/chat-turns/seen";
import type { ThreadNews } from "@/lib/chat-turns/thread-news";

// What the chat list says about each chat: at work, waiting for its owner, or something new. Every
// question keeps the database awake, so a page asks often only while something is being worked on,
// when the database is awake anyway. Otherwise it asks ever more rarely, a hidden tab does not ask at
// all, and one that is looked at again asks at once.

/** Under the list's own key, so whatever refreshes the list refreshes this too. */
export const ACTIVITY_KEY = ["chat-threads", "activity"] as const;
const BUSY_MS = 10_000;
const QUIET_MS = 60_000;
const MAX_QUIET_MS = 15 * 60_000;

export const nextAsk = (busy: boolean, quiet: number) =>
  busy ? BUSY_MS : Math.min(MAX_QUIET_MS, QUIET_MS * 2 ** quiet);

const NOTHING: ThreadNews = {};

/**
 * The news of each chat, or null until it is known. It is undefined for a chat too old to have been
 * looked at: what the list said of it stands. Asks nothing while `enabled` is false.
 */
export function useThreadActivity(
  enabled: boolean,
): ((thread: { id: string; updatedAt: string }) => ThreadNews | undefined) | null {
  const queryClient = useQueryClient();
  /** The last answer that said something new, and how many answers had come by then. */
  const last = useRef<{ data?: ThreadActivity; answers: number }>({ answers: 0 });
  const answers = useRef(0);
  const { data } = useQuery({
    queryKey: ACTIVITY_KEY,
    queryFn: async ({ signal }) =>
      (await apiClient.get<{ data: ThreadActivity }>("/chat/threads/activity", { signal })).data.data,
    enabled,
    staleTime: 0,
    refetchOnWindowFocus: "always",
    refetchInterval: ({ state }: Query<ThreadActivity>) => {
      answers.current = state.dataUpdateCount + state.errorUpdateCount;
      // An answer that says the same as before keeps its identity.
      if (state.data !== last.current.data)
        last.current = { data: state.data, answers: answers.current };
      return nextAsk(
        state.data?.busy === true && state.status !== "error",
        Math.max(0, answers.current - last.current.answers),
      );
    },
  });
  useEffect(() => {
    const look = () => {
      if (document.visibilityState === "visible") last.current.answers = answers.current;
    };
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);
  useTurnChanges(() => {
    if (enabled) void invalidateAfterWrite(queryClient, ACTIVITY_KEY);
  });

  // A reply that began or ended elsewhere also changes the list: its order, a title, a count.
  const known = useRef<ThreadActivity["threads"]>(undefined);
  const threads = data?.threads;
  const notBefore = data?.notBefore;
  useEffect(() => {
    const before = known.current;
    known.current = threads;
    if (!before || !threads || before === threads) return;
    const live = (list: typeof threads) =>
      list
        .filter(({ activity }) => activity && activity !== "failed")
        .map(({ id }) => id)
        .sort()
        .join();
    if (live(before) !== live(threads))
      void invalidateAfterWrite(queryClient, ["chat-threads"]);
  }, [queryClient, threads]);

  return useMemo(() => {
    if (!enabled || !threads) return null;
    const news = new Map(threads.map(({ id, ...rest }) => [id, rest]));
    return ({ id, updatedAt }) =>
      news.get(id) ??
      (notBefore && Date.parse(updatedAt) <= Date.parse(notBefore) ? undefined : NOTHING);
  }, [enabled, threads, notBefore]);
}
