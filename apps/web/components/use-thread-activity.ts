"use client";

import { useEffect, useMemo, useRef } from "react";
import {
  useQuery,
  useQueryClient,
  type InfiniteData,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";
import { useTurnChanges } from "@/components/use-chat-turn";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import { apiClient } from "@/lib/api-client";
import { AWAY_MS, awayIn, onPresence } from "@/lib/presence";
import type { ThreadActivity } from "@/lib/chat-turns/seen";
import type { ThreadNews } from "@/lib/chat-turns/thread-news";

// What the chat list says about each chat: at work, waiting for its owner, or something new. Every
// question keeps the database awake, so a page asks often only while something is being worked on,
// when the database is awake anyway. Otherwise it asks ever more rarely, and stops when there was
// neither news nor anyone at the page for a while. A hidden tab does not ask at all. Whoever comes back
// is answered at once.

/** Under the list's own key, so whatever refreshes the list refreshes this too. */
export const ACTIVITY_KEY = ["chat-threads", "activity"] as const;
const BUSY_MS = 10_000;
const QUIET_MS = 60_000;
const MAX_QUIET_MS = 15 * 60_000;

export const nextAsk = (busy: boolean, quiet: number) =>
  busy ? BUSY_MS : Math.min(MAX_QUIET_MS, QUIET_MS * 2 ** quiet);

type ListedThread = { id: string; updatedAt: string } & ThreadNews;
const NOTHING: ThreadNews = {};
const isNews = ({ activity, unread }: ThreadNews) =>
  unread === true || activity === "failed" || activity === "needs_you";

/** Nothing is unread in this chat any more, wherever the page still says so. */
export async function clearNews(queryClient: QueryClient, threadId: string) {
  // An answer on its way may be from before. It is asked for again below, or a list still waiting for
  // its first one would never load.
  const cut = queryClient.getQueryCache().findAll({ queryKey: ["chat-threads"], fetchStatus: "fetching" });
  await queryClient.cancelQueries({ queryKey: ["chat-threads"] });
  const without = <T extends { id: string } & ThreadNews>(threads: T[]): T[] =>
    threads.some((thread) => thread.id === threadId && (thread.unread || thread.activity === "failed"))
      ? threads.map((thread) => {
          if (thread.id !== threadId) return thread;
          const { unread: _unread, activity, ...rest } = thread;
          return { ...rest, ...(activity === "failed" ? {} : { activity }) } as T;
        })
      : threads;
  queryClient.setQueryData<ThreadActivity>(ACTIVITY_KEY, (now) => {
    if (!now) return now;
    const threads = without(now.threads);
    return threads === now.threads
      ? now
      : { ...now, threads: threads.filter(({ activity, unread }) => activity || unread) };
  });
  queryClient.setQueryData<InfiniteData<{ data: ListedThread[] }>>(["chat-threads"], (now) =>
    now && { ...now, pages: now.pages.map((page) => ({ ...page, data: without(page.data) })) },
  );
  await Promise.all(
    cut.map(({ queryKey }) => queryClient.invalidateQueries({ queryKey, exact: true })),
  );
}

/**
 * The news of a listed chat, and how many chats hold something for their owner. Null until it is known.
 * `listed` is the loaded list, newest first, or undefined before it is loaded. Asks nothing while
 * `enabled` is false.
 */
export function useThreadActivity(
  enabled: boolean,
  listed: readonly ListedThread[] | undefined,
): { of: (thread: ListedThread) => ThreadNews; news: ReadonlySet<string> } | null {
  const queryClient = useQueryClient();
  /** The last answer that said something new, when it came, and how many answers had come by then. */
  const last = useRef<{ data?: ThreadActivity; answers: number; at: number }>({ answers: 0, at: 0 });
  const answers = useRef(0);
  const asleep = useRef(false);
  const answeredAt = useRef(0);
  const { data, refetch } = useQuery({
    queryKey: ACTIVITY_KEY,
    queryFn: async ({ signal }) =>
      (await apiClient.get<{ data: ThreadActivity }>("/chat/threads/activity", { signal })).data.data,
    enabled,
    staleTime: 0,
    refetchOnWindowFocus: "always",
    refetchInterval: ({ state }: Query<ThreadActivity>) => {
      answers.current = state.dataUpdateCount + state.errorUpdateCount;
      answeredAt.current = Math.max(state.dataUpdatedAt, state.errorUpdatedAt);
      // An answer that says the same as before keeps its identity.
      if (state.data !== last.current.data)
        last.current = { data: state.data, answers: answers.current, at: Date.now() };
      const busy = state.data?.busy === true && state.status !== "error";
      const wait = nextAsk(busy, Math.max(0, answers.current - last.current.answers));
      asleep.current =
        !busy && awayIn(wait) && Date.now() + wait - last.current.at > AWAY_MS;
      return asleep.current ? false : wait;
    },
  });
  useEffect(() => {
    if (!enabled) return;
    const look = () => {
      if (document.visibilityState === "visible") last.current.answers = answers.current;
    };
    document.addEventListener("visibilitychange", look);
    const stop = onPresence((returned) => {
      // Someone who only looked at another window finds an answer that is at most a minute old.
      if (!asleep.current && !(returned && Date.now() - answeredAt.current > QUIET_MS)) return;
      asleep.current = false;
      last.current.answers = answers.current;
      void refetch();
    });
    return () => {
      document.removeEventListener("visibilitychange", look);
      stop();
    };
  }, [enabled, refetch]);
  useTurnChanges(() => {
    if (enabled) void invalidateAfterWrite(queryClient, ACTIVITY_KEY);
  });

  // A chat that changed elsewhere belongs at the top of the list, with its new title and count, also
  // when it began and ended between two questions. The list is read again until it is that new.
  const latest = data?.latest;
  const newest = listed && (listed[0]?.updatedAt ?? "");
  const behind =
    enabled && latest !== undefined && newest !== undefined &&
    (!newest || Date.parse(latest) > Date.parse(newest));
  useEffect(() => {
    if (behind) void invalidateAfterWrite(queryClient, ["chat-threads"]);
  }, [behind, latest, newest, queryClient]);

  const threads = data?.threads;
  const notBefore = data?.notBefore;
  return useMemo(() => {
    if (!enabled || !threads) return null;
    const known = new Map(threads.map(({ id, ...rest }) => [id, rest]));
    const of = ({ id, updatedAt, activity, unread }: ListedThread): ThreadNews =>
      known.get(id) ??
      (notBefore && Date.parse(updatedAt) <= Date.parse(notBefore)
        ? // Too old to have been looked at, except for work. What the list said of its end stands.
          { ...(activity === "failed" ? { activity } : {}), ...(unread ? { unread } : {}) }
        : NOTHING);
    return {
      of,
      news: new Set([
        ...threads.filter(isNews).map(({ id }) => id),
        ...(listed ?? []).filter((thread) => isNews(of(thread))).map(({ id }) => id),
      ]),
    };
  }, [enabled, listed, threads, notBefore]);
}
