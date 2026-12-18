"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  readTask,
  sendTaskCommand,
  TaskRequestError,
  taskEvents,
  type ClientCommand,
} from "@/lib/chat-runs/client";
import {
  isFinished,
  type RunCommand,
  type RunSnapshot,
} from "@/lib/chat-runs/types";

/** Mount keyed by task ID. A reconnect always begins from authoritative
 * owner state, even if the last stream ended between settlement and delivery. */
export function useChatTask(
  threadId: string,
  id: string,
  onEnd: () => Promise<boolean>,
  onQuotaChange: () => void,
) {
  const [state, setState] = useState<{ task: RunSnapshot; received: number }>();
  const [connection, setConnection] = useState("");
  const [feedback, setFeedback] = useState("");
  const [pending, setPending] = useState<RunCommand["type"]>();
  const [refresh, setRefresh] = useState(0);
  const retry = useCallback(() => setRefresh((v) => v + 1), []);
  const inFlight = useRef<AbortController | null>(null);
  // If the reply to a command was lost, repeating it must use the very same ID.
  const uncertain = useRef<ClientCommand | null>(null);
  useEffect(() => () => inFlight.current?.abort(), []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let subscription: AbortController | undefined;
    let failures = 0;
    function detach() {
      clearTimeout(timer);
      subscription?.abort();
    }
    async function follow() {
      detach();
      if (document.visibilityState === "hidden") return;
      const controller = new AbortController();
      subscription = controller;
      const signal = controller.signal;
      const refreshTask = async () => {
        const task = await readTask(
          threadId,
          id,
          AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        );
        signal.throwIfAborted();
        failures = 0;
        setConnection("");
        setState({ task, received: Date.now() });
        if (isFinished(task.status)) {
          if (!(await onEnd())) throw new Error("The final response was lost.");
          return null;
        }
        return task;
      };
      try {
        let current = await refreshTask();
        if (!current || signal.aborted) return;
        for await (const event of taskEvents(
          id,
          current.lastSeq,
          AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
        )) {
          if (event.seq <= current.lastSeq) continue;
          current = await refreshTask();
          if (!current || signal.aborted) return;
        }
        if (!signal.aborted) timer = setTimeout(follow, 500);
      } catch (error) {
        if (signal.aborted) return;
        if (
          error instanceof TaskRequestError &&
          [401, 404].includes(error.status)
        ) {
          setState(undefined);
          setConnection(
            error.status === 401
              ? "Sign in again to check this task."
              : "This task is no longer available.",
          );
          if (error.status === 404) await onEnd().catch(() => false);
          return;
        }
        setConnection("Reconnecting to your saved task…");
        timer = setTimeout(follow, Math.min(15_000, 1000 * 2 ** failures++));
      }
    }
    void follow();
    document.addEventListener("visibilitychange", follow);
    window.addEventListener("online", follow);
    return () => {
      detach();
      document.removeEventListener("visibilitychange", follow);
      window.removeEventListener("online", follow);
    };
  }, [threadId, id, onEnd, refresh]);

  async function submit(action: RunCommand) {
    if ((!state || inFlight.current) && action.type !== "stop") return false;
    // Stop takes precedence over a slow or disconnected earlier command.
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const last = uncertain.current;
    const command =
      last && JSON.stringify(last.action) === JSON.stringify(action)
        ? last
        : {
            commandId: crypto.randomUUID(),
            action,
            expectedVersion: state?.task.version ?? 1,
          };
    uncertain.current = command;
    setPending(action.type);
    setFeedback("");
    try {
      await sendTaskCommand(
        id,
        command,
        AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      );
      if (controller.signal.aborted) return false;
      uncertain.current = null;
      if (action.type === "queue_next") onQuotaChange();
      retry();
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      if (error instanceof TaskRequestError && error.status < 500) {
        uncertain.current = null;
        setFeedback(error.message);
        if (error.status === 429) onQuotaChange();
      } else {
        setFeedback(
          "The change could not be confirmed. Check progress or retry the same action.",
        );
      }
      retry();
      return false;
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setPending(undefined);
      }
    }
  }

  return { state, connection, feedback, pending, submit, retry };
}
