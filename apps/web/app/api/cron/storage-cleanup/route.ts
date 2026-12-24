import { createHash, timingSafeEqual } from "node:crypto";
import { flushStorageDeletions } from "@/lib/storage-cleanup";

// Vercel Cron calls this once a day (vercel.json), and because Hobby crons run
// only daily, an operator's timer also triggers it hourly with
// `vercel crons run /api/cron/storage-cleanup`. Each call runs the
// storage-deletion outbox and, beside it, the chat task recovery sweep, which is
// the scheduled recovery for durable tasks. A sweep wakes the database for
// minutes, so nothing triggers it more often than hourly in production.
export const maxDuration = 300;

const BATCH_SIZE = 20;
const MAX_BATCHES = 100;
// Reserve the remaining 60 seconds for non-cancellable claim/complete/defer queries.
const WORK_DEADLINE_MS = 240_000;
// The sweep answers within two minutes, so running it beside storage cleanup
// leaves the cleanup its full deadline and the call within the same limit.
const RECOVERY_BUDGET = { maxRuns: 64, claimMs: 60_000, returnMs: 120_000 };

function authorized(request: Request) {
  const secret = process.env.CRON_SECRET;
  const header = request.headers.get("authorization");
  if (!secret || header === null) return false;
  // Equal-length digests, so the comparison reveals neither content nor length.
  return timingSafeEqual(
    createHash("sha256").update(header).digest(),
    createHash("sha256").update(`Bearer ${secret}`).digest(),
  );
}

async function cleanStorage() {
  let claimed = 0;
  let completed = 0;
  let batches = 0;
  let moreMayRemain = true;
  const deadline = Date.now() + WORK_DEADLINE_MS;

  while (batches < MAX_BATCHES && Date.now() < deadline) {
    const batch = await flushStorageDeletions(BATCH_SIZE, { deadline });
    claimed += batch.claimed;
    completed += batch.completed;
    batches += 1;
    if (batch.claimed < BATCH_SIZE && Date.now() < deadline) {
      moreMayRemain = false;
      break;
    }
  }

  return { claimed, completed, batches, moreMayRemain };
}

/** Counts only. The sweep logs its own failures by stage, and one that cannot
 * even load leaves storage cleanup unaffected. */
async function recoverChatTasks() {
  try {
    const { recoverTasks } = await import("@/lib/chat-runs/dispatch");
    const { claimed, started } = await recoverTasks(RECOVERY_BUDGET);
    return { claimed, started };
  } catch {
    console.error("Daily maintenance: chat task recovery failed.");
    return { claimed: 0, started: 0 };
  }
}

/** The same for unified turns, which also deletes the event logs of finished ones. Nothing to do
 * adds nothing to the answer. */
async function recoverChatTurns() {
  try {
    const { recoverTurns } = await import("@/lib/chat-turns/dispatch");
    const { failed: _failed, ...counts } = await recoverTurns(RECOVERY_BUDGET);
    return Object.values(counts).some(Boolean) ? { turns: counts } : {};
  } catch {
    console.error("Daily maintenance: chat turn recovery failed.");
    return {};
  }
}

/** Production keeps development machines, which claim task work as "local", fenced
 * (docs/agent-loop-runbook.md). It writes only when the fence is missing. Without its own
 * deployment ID production would claim as "local" too, so it then fences nothing. */
async function keepLocalWorkersFenced() {
  if (process.env.VERCEL_ENV !== "production") return;
  try {
    const { taskDeployment } = await import("@/lib/chat-runs/runtime-fence");
    if (taskDeployment() === "local") {
      console.error("Task worker identity unavailable.");
      return;
    }
    const { keepLocalFenced } = await import("@/lib/chat-runs/retirement");
    await keepLocalFenced();
  } catch {
    console.error("Daily maintenance: local task worker fence failed.");
  }
}

export async function GET(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const recovery = Promise.all([recoverChatTasks(), recoverChatTurns()]).then(
    async ([tasks, turns]) => {
      await keepLocalWorkersFenced();
      return { ...tasks, ...turns };
    },
  );
  // A storage failure still fails the call, once the sweep has finished.
  const [storage] = await Promise.allSettled([cleanStorage(), recovery]);
  if (storage.status === "rejected") throw storage.reason;

  return Response.json(
    { ...storage.value, recovery: await recovery },
    { headers: { "Cache-Control": "no-store" } },
  );
}
