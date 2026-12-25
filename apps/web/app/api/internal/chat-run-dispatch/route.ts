import { createHash, timingSafeEqual } from "node:crypto";
import { parseBoundedJsonRequest } from "@/lib/chat-policy";
import { recoverTasks } from "@/lib/chat-runs/dispatch";
import { alarmSecret } from "@/lib/chat-turns/alarm";
import {
  dispatchTurn,
  nextTurnWake,
  recoverTurns,
} from "@/lib/chat-turns/dispatch";
import { isRecord, isUuid } from "@/lib/utils";

// The on-demand recovery sweep: operators call this for manual recovery and on
// previews, which run no cron. Scheduled recovery runs the same sweep in-process
// in /api/cron/storage-cleanup (Vercel Cron daily, an operator's timer hourly).
// One call claims at most 32 overdue entries, claims none after 20 seconds and
// answers by 40 seconds, well inside this limit, even if a start is still in flight.
export const maxDuration = 60;
const BUDGET = { maxRuns: 32, claimMs: 20_000, returnMs: 40_000 };

// A dedicated secret rather than CRON_SECRET: operators and preview trials hold
// copies of this one, so a leak there exposes only this idempotent sweep, not
// every route Vercel Cron authorizes, and either secret can be rotated on its own.
const MIN_SECRET_LENGTH = 32;
const noStore = { "Cache-Control": "no-store" };
// Every refusal looks like a missing route.
const closed = () => new Response(null, { status: 404, headers: noStore });

function authorized(request: Request, secret: string) {
  if (secret.length < MIN_SECRET_LENGTH) return false;
  const bearer = request.headers
    .get("authorization")
    ?.match(/^Bearer (\S{1,512})$/)?.[1];
  if (!bearer) return false;
  // Equal-length digests, so the comparison reveals neither content nor length.
  return timingSafeEqual(
    createHash("sha256").update(bearer).digest(),
    createHash("sha256").update(secret).digest(),
  );
}

/** Private recovery sweep. It reads no body or parameters and returns counts
 * only, so a caller's logs and terminal output never hold task data. A 503 means
 * the outbox or sandbox cleanup failed, or a start was unconfirmed at the deadline. */
async function sweep() {
  const [tasks, turns] = await Promise.all([
    recoverTasks(BUDGET),
    recoverTurns(BUDGET),
  ]);
  const { failed: turnsFailed, ...counts } = turns;
  return Response.json(
    {
      claimed: tasks.claimed,
      started: tasks.started,
      ...(Object.values(counts).some(Boolean) ? { turns: counts } : {}),
    },
    { status: tasks.failed || turnsFailed ? 503 : 200, headers: noStore },
  );
}

/** The alarm of one unified turn (apps/turn-alarm). It goes on with the turn if that is due, and
 * answers when to ask again: null once nothing about the turn is left to do. */
async function alarm(request: Request) {
  const body = await parseBoundedJsonRequest<unknown>(request, 1024);
  const run = body.ok && isRecord(body.value) ? body.value.run : null;
  if (typeof run !== "string" || !isUuid(run))
    return new Response(null, { status: 400, headers: noStore });
  try {
    await dispatchTurn(run);
    // The database is awake now, so look at every other turn and old event log as well.
    await recoverTurns({ maxRuns: 8, claimMs: 10_000, returnMs: 20_000 });
    const next = await nextTurnWake(run);
    return Response.json({ next: next?.getTime() ?? null }, { headers: noStore });
  } catch {
    console.error("Chat turn alarm failed.");
    return new Response(null, { status: 503, headers: noStore });
  }
}

export async function POST(request: Request) {
  if (authorized(request, process.env.CHAT_TASK_DISPATCH_SECRET ?? ""))
    return sweep();
  // Its own secret, which another provider holds: it opens nothing but this.
  if (authorized(request, alarmSecret() ?? "")) return alarm(request);
  return closed();
}
