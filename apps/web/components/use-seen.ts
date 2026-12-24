import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ACTIVITY_KEY } from "@/components/use-thread-activity";
import type { ThreadActivity } from "@/lib/chat-turns/seen";

/** What this page load has already reported. */
const reported = new Set<string>();

/**
 * Tells the server that its owner looks at a reply, once it is on screen in a focused tab. That
 * clears the chat's "New reply" on every device and keeps a notification about it from being sent.
 */
export function useSeen({
  threadId,
  runId,
  state,
  onScreen,
}: {
  threadId: string | null;
  /** The newest reply, when it has something to tell. */
  runId: string | null;
  /** Tells apart what one reply has to tell over time. */
  state: string;
  onScreen: boolean;
}) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!threadId || !runId || !onScreen) return;
    const key = `${runId}:${state}`;
    const report = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus() || reported.has(key)) return;
      reported.add(key);
      void fetch(`/api/chat/threads/${threadId}/seen`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId }),
        keepalive: true,
      })
        .then((response) => {
          if (!response.ok) throw new Error("Not recorded");
          queryClient.setQueryData<ThreadActivity>(ACTIVITY_KEY, (now) =>
            now && {
              ...now,
              threads: now.threads.flatMap(({ unread: _unread, ...thread }) =>
                thread.id !== threadId
                  ? [{ ...thread, ...(_unread ? { unread: _unread } : {}) }]
                  : thread.activity && thread.activity !== "failed"
                    ? [thread]
                    : [],
              ),
            },
          );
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
  }, [onScreen, queryClient, runId, state, threadId]);
}
