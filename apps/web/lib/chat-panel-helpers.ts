import type { QueryClient } from "@tanstack/react-query";
import { refreshWorkspaceList } from "@/lib/use-workspace-list";
import { isRecord } from "@/lib/utils";

// A first turn can finish before its title does; the server then stores the title within its
// deadline (20s from the turn's start). Refresh the chat list until it shows one, at these gaps.
const PENDING_TITLE_REFRESH_GAPS_MS = [2_000, 3_000, 5_000, 10_000];
const UNTITLED_THREAD_TITLE = "New chat";
const threadsAwaitingTitles = new Set<string>();

export async function refreshUntilTitled(queryClient: QueryClient, threadId: string) {
  if (threadsAwaitingTitles.has(threadId)) return;
  threadsAwaitingTitles.add(threadId);
  try {
    for (const gap of PENDING_TITLE_REFRESH_GAPS_MS) {
      await new Promise((resolve) => setTimeout(resolve, gap));
      const list = await refreshWorkspaceList(
        queryClient,
        "chat-threads",
        "/chat/threads",
      ).catch(() => null);
      if (!list) continue;
      const thread = list.pages[0]?.data.find(
        (item) => isRecord(item) && item.id === threadId,
      );
      // Named, renamed, deleted, or no longer among the newest chats: nothing left to wait for.
      if (!isRecord(thread) || thread.title !== UNTITLED_THREAD_TITLE) return;
    }
  } finally {
    threadsAwaitingTitles.delete(threadId);
  }
}

// Uploads sent at once; more would compete with each other for a slow connection.
export const ATTACHMENT_UPLOAD_CONCURRENCY = 3;

/**
 * Run `task` over `items` with at most `limit` in flight, keeping results in input order. The
 * first failure rejects at once and stops new tasks from starting.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await task(items[index]!, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}
