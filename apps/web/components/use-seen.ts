import { useEffect, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { clearNews } from "@/components/use-thread-activity";
import type { ThreadNews } from "@/lib/chat-turns/thread-news";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";

/** The page first follows a new answer, or goes to the reply a notification names. */
const SETTLED_MS = 250;
/** What may be cut off below: the reply's buttons and some space. */
const TOLERANCE_PX = 80;

/** Whether the end of these messages is in view in the box that scrolls them. */
function endInView(messages: HTMLElement | null): boolean {
  const box = messages?.parentElement;
  if (!messages || !box) return false;
  return messages.getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom + TOLERANCE_PX;
}

/** What this page load has already reported. */
const reported = new Set<string>();

/**
 * Tells the server that its owner looks at a reply, once its end is on screen in a focused tab. That
 * clears the chat's "New reply" on every device and keeps a notification about it from being sent.
 */
export function useSeen({
  threadId,
  runId,
  requests,
  onScreen,
  messages,
}: {
  threadId: string | null;
  /** The newest reply, when it has something to tell. */
  runId: string | null;
  /** The ids of what a waiting reply asks, joined with commas. Null for a reply that has ended. */
  requests: string | null;
  onScreen: boolean;
  /** The list of messages, which ends with this reply, directly inside the box that scrolls it. */
  messages: RefObject<HTMLElement | null>;
}) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!threadId || !runId || requests === "" || !onScreen) return;
    const key = `${runId}:${requests ?? "reply"}`;
    const report = () => {
      if (reported.has(key) || document.visibilityState !== "visible" || !document.hasFocus()) return;
      // Someone reading further up has not seen how it ended or what it asks.
      if (!endInView(messages.current)) return;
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
    const settled = setTimeout(report, SETTLED_MS);
    window.addEventListener("focus", report);
    // Scrolling does not bubble.
    document.addEventListener("scroll", report, { capture: true, passive: true });
    document.addEventListener("visibilitychange", report);
    return () => {
      clearTimeout(settled);
      window.removeEventListener("focus", report);
      document.removeEventListener("scroll", report, { capture: true });
      document.removeEventListener("visibilitychange", report);
    };
  }, [messages, onScreen, queryClient, requests, runId, threadId]);
}
