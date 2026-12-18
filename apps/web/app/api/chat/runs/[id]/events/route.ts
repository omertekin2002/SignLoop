import { setTimeout as delay } from "node:timers/promises";
import { getRunEvents } from "@/lib/chat-runs/store";
import {
  eventHeaders,
  missingRun,
  ownedTask,
  taskJson,
  type RunParams,
} from "@/lib/chat-runs/http";

export const maxDuration = 60;
const encoder = new TextEncoder();

/** Each read is a short, owner-scoped statement. A viewer owns no worker,
 * transaction, or admission slot and can disconnect between any two events. */
export async function GET(request: Request, context: RunParams) {
  return ownedTask(context, async (userId, id) => {
    const cursor = new URL(request.url).searchParams.get("after") ?? "0";
    if (!/^(?:0|[1-9]\d{0,9})$/.test(cursor) || Number(cursor) > 2147483647)
      return taskJson({ error: "Invalid progress cursor." }, 400);
    let after = Number(cursor);
    const first = await getRunEvents(userId, id, after);
    if (!first) return missingRun();
    const closed = new AbortController();
    const signal = AbortSignal.any([
      request.signal,
      closed.signal,
      AbortSignal.timeout(25_000),
    ]);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        function emit(value: unknown) {
          controller.enqueue(encoder.encode(JSON.stringify(value) + "\n"));
        }
        let batch: typeof first | null = first;
        try {
          while (!signal.aborted && batch) {
            for (const progress of batch.events) emit(progress);
            after = batch.lastSeq;
            if (batch.finished) break;
            // A comment also flushes headers when there is no backlog.
            if (!batch.events.length) controller.enqueue(encoder.encode(":\n"));
            await delay(2500, undefined, { signal });
            batch = await getRunEvents(userId, id, after);
          }
        } catch {
          // An expired cursor, revoked owner, or read error requires a new
          // snapshot. A closed reader only stops this subscription.
          if (!signal.aborted) emit({ type: "resync" });
        } finally {
          if (!closed.signal.aborted) controller.close();
        }
      },
      cancel() {
        closed.abort();
      },
    });
    return new Response(stream, { headers: eventHeaders });
  });
}
