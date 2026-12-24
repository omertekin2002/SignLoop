import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { clearNews } from "@/components/use-thread-activity";
import type { ThreadNews } from "@/lib/chat-turns/thread-news";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";

/** What this page load has already reported. */
const reported = new Set<string>();

/**
 * Tells the server that its owner looks at a reply, once it is on screen in a focused tab. That
 * clears the chat's "New reply" on every device and keeps a notification about it from being sent.
 */
export function useSeen({
  threadId,
  runId,
  requests,
  onScreen,
}: {
  threadId: string | null;
  /** The newest reply, when it has something to tell. */
  runId: string | null;
  /** The ids of what a waiting reply asks, joined with commas. Null for a reply that has ended. */
  requests: string | null;
  onScreen: boolean;
}) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!threadId || !runId || requests === "" || !onScreen) return;
    const key = `${runId}:${requests ?? "reply"}`;
    const report = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus() || reported.has(key)) return;
      reported.add(key);
      void fetch(`/api/chat/threads/${threadId}/seen`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          requests === null
            ? { runId, showing: "reply" }
            : { runId, showing: "requests", requests: requests.split(",") },
        ),
        keepalive: true,
      })
        .then(async (response) => {
          if (!response.ok) throw new Error("Not recorded");
          const { data } = (await response.json()) as { data: ThreadNews };
          // The chat may hold something newer than what is on screen here.
          if (data.unread) void invalidateAfterWrite(queryClient, ["chat-threads"]);
          else await clearNews(queryClient, threadId);
        })
        // Tried again when the page is looked at the next time.
        .catch(() => reported.delete(key));
    };
    report();
    window.addEventListener("focus", report);
    document.addEventListener("visibilitychange", report);
    return () => {
      window.removeEventListener("focus", report);
      document.removeEventListener("visibilitychange", report);
    };
  }, [onScreen, queryClient, requests, runId, threadId]);
}
