import { sql } from "@vercel/postgres";
import { turnHandoffEnabled } from "@/lib/chat-runs/policy";
import { eventHeaders, missingRun } from "@/lib/chat-runs/http";
import { ensureSchema } from "@/lib/server-db";
import type { TurnEvent, TurnFollowLine } from "@/lib/chat-turn-events";
import { TURN_DUE } from "./due";
import {
  HEARTBEAT_MS,
  TURN_DISPATCH,
  TURN_FOLLOW,
  turnFollowPollMs,
  turnFollowWaitingPollMs,
} from "./limits";

// A viewer's stream of a turn that something else works on. It holds no lease, slot or transaction,
// and may leave between any two events. It reads, and starts a background host for a turn it finds due.

type Batch = {
  lastSeq: number;
  finished: boolean;
  /** The turn waits, for its owner or for something else, or its host is gone. */
  waiting: boolean;
  /** It waits for a slot, which other work is about to free. */
  soon: boolean;
  /** Its status still says it is being worked on, but its host is gone. */
  abandoned: boolean;
  /** A background host should go on with it now. */
  due: boolean;
  events: TurnEvent[];
};

/** Resolves early when the reader leaves or its time is over. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/** Null when the owner has no such turn. */
export async function readTurnEvents(
  userId: string,
  id: string,
  after: number,
): Promise<Batch | null> {
  await ensureSchema();
  const { rows } = await sql.query<Batch>(
    `SELECT r.event_seq AS "lastSeq", r.completed_at IS NOT NULL AS finished,
       r.status IN ('waiting','needs_input') OR s.abandoned AS waiting, s.abandoned,
       coalesce(r.wait_reason='capacity',false) AS soon, (${TURN_DUE}) AS due,
       (SELECT coalesce(jsonb_agg(e.body || jsonb_build_object('type', e.kind, 'seq', e.seq) ORDER BY e.seq), '[]')
        FROM (SELECT seq, kind, body FROM chat_turn_events WHERE run_id=r.id AND seq>$3 ORDER BY seq LIMIT $4) e) AS events
     FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
     CROSS JOIN LATERAL (SELECT r.completed_at IS NULL AND r.status='working'
       AND NOT coalesce(r.lease_until > clock_timestamp(), false) AS abandoned) s
     WHERE r.id=$1 AND t.user_id=$2 AND r.runtime_version>=4`,
    [id, userId, after, TURN_FOLLOW.batch],
  );
  return rows[0] ?? null;
}

/** Whether `events` go on from `after` without a hole. A pruned log or a cursor from elsewhere does not. */
function isContinuous(batch: Batch, after: number): boolean {
  return (
    after <= batch.lastSeq &&
    (batch.events.length > 0 || after === batch.lastSeq) &&
    batch.events.every((event, index) => event.seq === after + index + 1)
  );
}

/** How long to leave a turn alone that has waited for `quiet` reads without news. */
export const waitingPause = (quiet: number) =>
  Math.min(
    TURN_FOLLOW.maxWaitingPollMs,
    turnFollowWaitingPollMs() * 2 ** quiet,
  );

/**
 * Stream every event after `after`, then new ones as they are saved. The stream ends with the turn,
 * with `resync` when the reader must load the turn again, before the function's time runs out, when
 * the reader connects again from its last event, or once a waiting turn has been quiet for a while,
 * when the reader asks again later.
 */
export async function followTurnResponse(
  userId: string,
  id: string,
  after: number,
  requestSignal: AbortSignal,
): Promise<Response> {
  const first = await readTurnEvents(userId, id, after);
  if (!first) return missingRun();
  const encoder = new TextEncoder();
  const over = new AbortController();
  const signal = AbortSignal.any([requestSignal, over.signal]);
  let left = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const limit = setTimeout(() => over.abort(), TURN_FOLLOW.streamMs);
      const write = (text: string) => controller.enqueue(encoder.encode(text));
      const send = (line: TurnFollowLine) => write(JSON.stringify(line) + "\n");
      let batch: Batch | null = first;
      let wroteAt = 0;
      let abandoned = false;
      let quiet = 0;
      let quietSince = 0;
      let wokenUntil = 0;
      // Without background work a lost turn stays lost until its owner continues it.
      const recovers = turnHandoffEnabled(userId);
      try {
        for (;;) {
          if (!batch || !isContinuous(batch, after)) {
            send({ type: "resync" });
            break;
          }
          for (const event of batch.events) send(event);
          after = batch.events.at(-1)?.seq ?? after;
          const behind = after < batch.lastSeq;
          // A host that is lost writes no event about it.
          const lost = batch.abandoned && !recovers;
          if (!behind && lost && !abandoned) send({ type: "interrupted" });
          if (!behind) abandoned = lost;
          if (batch.finished && !behind) break;
          // The claim in there lets one viewer through per delivery window. It is never due for a
          // turn that only its owner can continue.
          if (batch.due && (recovers || !batch.abandoned)) {
            await (await import("./dispatch")).dispatchTurn(id);
            wokenUntil = Date.now() + TURN_DISPATCH.deliverySeconds * 1000;
          }
          const waiting =
            batch.waiting &&
            (!batch.abandoned || lost) &&
            Date.now() >= wokenUntil;
          if (!waiting || batch.events.length) {
            quiet = 0;
            quietSince = Date.now();
          } else if (
            !batch.soon &&
            Date.now() - quietSince >= TURN_FOLLOW.waitingStreamMs
          )
            break;
          if (batch.events.length) wroteAt = Date.now();
          else if (Date.now() - wroteAt >= HEARTBEAT_MS) {
            // The first one also sends the headers when there is nothing to show yet.
            write(":\n");
            wroteAt = Date.now();
          }
          if (!behind)
            await pause(
              waiting ? waitingPause(quiet++) : turnFollowPollMs(),
              signal,
            );
          if (signal.aborted) break;
          batch = await readTurnEvents(userId, id, after);
        }
      } catch {
        if (!left && !signal.aborted) send({ type: "resync" });
      } finally {
        clearTimeout(limit);
        if (!left) controller.close();
      }
    },
    cancel() {
      left = true;
      over.abort();
    },
  });
  return new Response(stream, {
    headers: { ...eventHeaders, "X-Accel-Buffering": "no" },
  });
}
