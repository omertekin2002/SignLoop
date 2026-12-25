"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  applyTurnEvent,
  foldTurnEvent,
  type LiveTurn,
  type TurnEvent,
  type TurnEventBody,
} from "@/lib/chat-turn-events";
import { isFinished, type RunStatus } from "@/lib/chat-runs/types";
import {
  turnEvents,
  TurnRequestError,
  type TurnReplyStream,
} from "@/lib/chat-turn-client";
import { awayIn, onPresence } from "@/lib/presence";
import { isRecord } from "@/lib/utils";
import type { ChatThreadDetail } from "@/lib/workspace-query-options";

/** Text paints at most this often while it streams; everything else paints at once. */
const PAINT_MS = 40;
const RECONNECT_MS = 500;
const MAX_BACKOFF_MS = 15_000;
/** The first pause before asking again about a reply that waits, doubled each time without news. */
const QUIET_MS = 60_000;
const MAX_QUIET_MS = 15 * 60_000;
/** After the time a reply said it goes on. */
const RESUME_SLACK_MS = 2_000;
/** A longer timer would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How long to leave a waiting reply alone. Null when nobody is at the page and it will not go on at a
 * time it said: then the first sign of life asks. */
const quietPause = (turn: LiveTurn, quiet: number): number | null => {
  const pause = Math.min(MAX_QUIET_MS, QUIET_MS * 2 ** quiet);
  const resumes = turn.resumeAt ? Date.parse(turn.resumeAt) - Date.now() + RESUME_SLACK_MS : NaN;
  if (awayIn(pause)) return resumes > 0 ? Math.min(resumes, MAX_TIMER_MS) : null;
  return resumes > 0 ? Math.min(pause, resumes) : pause;
};

/** The live turn on screen, and when its `activeMs` was true. */
export type ShownTurn = { threadId: string; turn: LiveTurn; at: number };

const isWorking = (status: RunStatus) =>
  !isFinished(status) &&
  status !== "waiting" &&
  status !== "needs_input" &&
  status !== "paused";

// Tabs of one browser tell each other when a chat gets or ends a turn, so an open but idle tab
// needs no polling. It carries only the chat's id.
const CHANNEL = "signloop-chat-turns";
let page: string | undefined;
const thisPage = () => (page ??= crypto.randomUUID());
export function announceTurnChange(threadId: string) {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage({ threadId, page: thisPage() });
  channel.close();
}
export function useTurnChanges(onChange: (threadId: string) => void) {
  const latest = useRef(onChange);
  useEffect(() => {
    latest.current = onChange;
  });
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = ({ data }: MessageEvent<unknown>) => {
      // This page hears its own channel too, and already knows.
      if (isRecord(data) && data.page !== thisPage() && typeof data.threadId === "string")
        latest.current(data.threadId);
    };
    return () => channel.close();
  }, []);
}

/**
 * The live turn of the chat on screen. Whichever request works on it, the page shows it from one
 * place: the chat's saved snapshot, then either the lines of the request this page sent or the
 * turn's numbered event log. What a request streams is only trusted while it lasts. When it breaks
 * off, or hands the turn over, the page loads the saved state again and follows the log from there.
 *
 * Leaving the chat only stops looking. A hidden tab stops asking and catches up when it is shown.
 */
export function useChatTurn(input: {
  threadId: string | null;
  /** The live turn in the chat's cached detail, and when that was read. */
  snapshot: LiveTurn | undefined;
  snapshotAt: number;
  /** False while another panel is shown. */
  active: boolean;
  /** Reads the chat again, past any cache. */
  load: (threadId: string) => Promise<ChatThreadDetail>;
  /** The turn is over and the chat's detail holds its reply. */
  onEnded: (threadId: string) => void;
  /** The chat's queue changed elsewhere. */
  onQueue: (threadId: string) => void;
}) {
  const { threadId, snapshot, snapshotAt, active } = input;
  const [shown, setShown] = useState<ShownTurn | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [connection, setConnection] = useState("");
  const [round, setRound] = useState(0);
  /** A turn whose chat was deleted: its cached detail still holds it. */
  const [goneRun, setGoneRun] = useState<string | null>(null);
  const current = useRef<ShownTurn | null>(null);
  /** The state on screen may be ahead of what is saved, or over: load before following. */
  const unconfirmed = useRef(false);
  const reader = useRef<{ threadId: string; stop: AbortController } | null>(null);
  const paint = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const callbacks = useRef(input);
  useLayoutEffect(() => {
    callbacks.current = input;
  });

  const show = useCallback((next: ShownTurn | null, soon = false) => {
    current.current = next;
    if (soon) {
      paint.current ??= setTimeout(() => {
        paint.current = undefined;
        setShown(current.current);
      }, PAINT_MS);
      return;
    }
    clearTimeout(paint.current);
    paint.current = undefined;
    setShown(next);
  }, []);
  useEffect(() => () => clearTimeout(paint.current), []);

  /** Show the saved state in place of whatever was there. */
  const adopt = useCallback(
    (thread: string, turn: LiveTurn, at: number) => {
      unconfirmed.current = false;
      show({ threadId: thread, turn, at });
    },
    [show],
  );
  /** Show the turn after one more event. Its clock stops while it does not work. */
  const advance = useCallback(
    (turn: LiveTurn, soon = false) => {
      const last = current.current;
      if (!last) return;
      const now = Date.now();
      const worked = isWorking(last.turn.status);
      if (worked === isWorking(turn.status)) show({ ...last, turn }, soon);
      else
        show({
          ...last,
          turn: worked
            ? { ...turn, activeMs: turn.activeMs + Math.max(0, now - last.at) }
            : turn,
          at: now,
        });
    },
    [show],
  );

  useLayoutEffect(() => {
    if (!threadId || !snapshot) return;
    const last = current.current;
    const same =
      last?.threadId === threadId && last.turn.runId === snapshot.runId;
    // This page's own request is ahead of anything saved.
    if (same && reader.current) return;
    if (same && snapshot.lastSeq < last.turn.lastSeq) return;
    adopt(threadId, snapshot, snapshotAt);
  }, [adopt, snapshot, snapshotAt, threadId]);

  /** Read the lines of a request this page sent, until they end or the page looks elsewhere. */
  const attach = useCallback(
    async (thread: string, stream: TurnReplyStream, turn: LiveTurn, stop: AbortController) => {
      reader.current?.stop.abort();
      const own = { threadId: thread, stop };
      reader.current = own;
      setStreaming(true);
      setConnection("");
      adopt(thread, turn, Date.now());
      try {
        for await (const line of stream.lines) {
          if (reader.current !== own || !current.current) return;
          const { turn: now } = current.current;
          if (line.type === "handoff") break;
          if (line.type === "sync") advance({ ...now, lastSeq: line.seq }, true);
          else if (line.type !== "turn")
            advance(foldTurnEvent(now, line), line.type === "delta");
          if (line.type === "done") break;
        }
      } catch {
        // The connection broke, or the page left. Either way the saved state is what counts.
      } finally {
        stop.abort();
        if (reader.current === own) {
          reader.current = null;
          unconfirmed.current = true;
          setStreaming(false);
          setRound((value) => value + 1);
        }
      }
    },
    [adopt, advance],
  );

  // Looking away ends this page's reading, never the work: only Stop does that.
  useEffect(() => {
    const open = reader.current;
    if (open && (open.threadId !== threadId || !active)) open.stop.abort();
  }, [active, threadId]);
  useEffect(() => () => reader.current?.stop.abort(), []);

  const runId = shown && shown.threadId === threadId ? shown.turn.runId : null;
  useEffect(() => {
    if (!threadId || !runId || !active || streaming) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscription: AbortController | undefined;
    let failures = 0;
    let quiet = 0;
    let asleep = false;
    const detach = () => {
      clearTimeout(timer);
      subscription?.abort();
    };
    /** True while the turn still lives. */
    const reload = async (signal: AbortSignal) => {
      const thread = await callbacks.current
        .load(threadId)
        .catch((error: unknown) => {
          // The chat was deleted, on this page or another, and its turn with it.
          if ((error as { status?: unknown }).status === 404) return null;
          throw error;
        });
      signal.throwIfAborted();
      if (thread?.liveTurn?.runId === runId) {
        adopt(threadId, thread.liveTurn, Date.now());
        return true;
      }
      unconfirmed.current = false;
      if (!thread) setGoneRun(runId);
      show(null);
      callbacks.current.onEnded(threadId);
      return false;
    };
    async function follow() {
      detach();
      asleep = false;
      if (document.visibilityState === "hidden") return;
      const controller = new AbortController();
      subscription = controller;
      const { signal } = controller;
      try {
        if (unconfirmed.current && !(await reload(signal))) return;
        const start = current.current;
        if (!start) return;
        let news = false;
        for await (const line of turnEvents(runId!, start.turn.lastSeq, signal)) {
          signal.throwIfAborted();
          failures = 0;
          setConnection("");
          const now = current.current;
          if (!now) return;
          if (line.type === "interrupted") {
            advance({ ...now.turn, status: "waiting", waitReason: "interrupted" });
            continue;
          }
          news = true;
          if (line.type === "queue") callbacks.current.onQueue(threadId!);
          const next =
            // Cards and decisions are only in the saved state, which every device reads the same.
            line.type === "resync" || line.type === "approval"
              ? "resync"
              : applyTurnEvent(now.turn, line as TurnEvent);
          if (next === "resync") {
            unconfirmed.current = true;
            break;
          }
          advance(next, line.type === "delta");
          if (line.type === "done") {
            unconfirmed.current = true;
            if (!(await reload(signal))) return;
          }
        }
        signal.throwIfAborted();
        setConnection("");
        const { turn } = current.current ?? start;
        quiet = news ? 0 : quiet;
        // Every question keeps the database awake, and a waiting reply has nothing to tell. One that
        // waits for a slot does: its stream only ended because a request may not last longer.
        const pause =
          (turn.status === "needs_input" ||
            (turn.status === "waiting" && turn.waitReason !== "capacity")) &&
            !unconfirmed.current
            ? quietPause(turn, quiet++)
            : RECONNECT_MS;
        asleep = pause === null;
        if (pause !== null) timer = setTimeout(follow, pause);
      } catch (error) {
        if (signal.aborted) return;
        const status =
          error instanceof TurnRequestError
            ? error.failure.status
            : (error as { status?: unknown }).status;
        if (status === 401) {
          setConnection("Sign in again to follow this reply.");
          return;
        }
        // The turn, or its chat, may be gone; the chat itself says which.
        if (status === 404) unconfirmed.current = true;
        setConnection("Reconnecting to your reply…");
        timer = setTimeout(
          follow,
          Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** failures++),
        );
      }
    }
    /** Someone looks again, so ask at once. */
    const lookAgain = () => {
      quiet = 0;
      void follow();
    };
    void follow();
    document.addEventListener("visibilitychange", lookAgain);
    window.addEventListener("online", lookAgain);
    const stopWatching = onPresence(() => {
      if (asleep) lookAgain();
    });
    return () => {
      detach();
      document.removeEventListener("visibilitychange", lookAgain);
      window.removeEventListener("online", lookAgain);
      stopWatching();
      setConnection("");
    };
  }, [active, adopt, advance, round, runId, show, streaming, threadId]);

  /** Show something this page just did before the log says so. */
  const note = useCallback(
    (event: TurnEventBody) => {
      const now = current.current;
      if (now) advance(foldTurnEvent(now.turn, event));
    },
    [advance],
  );

  /** Load the saved state now, as after a command, in place of what this page's request streams. */
  const refresh = useCallback(() => {
    unconfirmed.current = true;
    if (reader.current) reader.current.stop.abort();
    else setRound((value) => value + 1);
  }, []);

  // The chat's detail can hold the turn a render before the state above does, or still hold one that
  // was just taken off it. A question without its reply for that moment would also shorten the
  // message list, and the message library throws while it draws a message that has gone.
  const saved =
    threadId && snapshot && snapshot.runId !== goneRun
      ? { threadId, turn: snapshot, at: snapshotAt }
      : null;
  return {
    shown: shown && shown.threadId === threadId ? shown : saved,
    streaming,
    connection,
    attach,
    refresh,
    note,
  };
}
