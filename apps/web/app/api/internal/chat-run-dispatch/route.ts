import { createHash, timingSafeEqual } from "node:crypto";
import { recoverTasks } from "@/lib/chat-runs/dispatch";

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

function authorized(request: Request) {
  const secret = process.env.CHAT_TASK_DISPATCH_SECRET ?? "";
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
export async function POST(request: Request) {
  if (!authorized(request)) return closed();
  const { claimed, started, failed } = await recoverTasks(BUDGET);
  return Response.json(
    { claimed, started },
    { status: failed ? 503 : 200, headers: noStore },
  );
}
