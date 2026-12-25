import { getDeadline } from "@vercel/functions";
import { sql } from "@vercel/postgres";
import { runTransaction } from "@/lib/chat-runs/store";
import { isFinished, type WorkerIdentity } from "@/lib/chat-runs/types";
import { reserveWorkflowUnit } from "@/lib/chat-runs/workflow-allowance";
import {
  confirmTurnDispatch,
  dispatchTurn,
  parkDispatch,
  wakeWaitingTurn,
} from "./dispatch";
import { runTurnHost, type HostOutcome } from "./host";
import { claimTurn } from "./lease";
import { LIVE_TURN_SQL, parseLiveTurn } from "./live";
import { BACKGROUND_HOST, TURN_LEASE, TURN_LIMITS } from "./limits";
import { workToResume } from "./resume";
import { claimedTurnWork, type ClaimedTurn } from "./session";
import { readTurnSettings } from "./settings";
import { settleInTransaction } from "./settle";
import { lockTurn } from "./store";
import { TurnError, type TurnOwner } from "./types";

// Runs one segment of a turn in a step of its Workflow run (workflows/chat-turn.ts). Nobody reads a
// response here: viewers follow the event log.

/** The only values a step returns to the Workflow run. */
export type TurnStep =
  /** The turn ended, waits, or is no longer this run's. */
  | { state: "done" }
  /** The next segment is this run's. */
  | { state: "advance" }
  /** Another host holds the turn until its lease runs out, such as an earlier try of this step. */
  | { state: "held"; delayMs: number }
  | { state: "failed" };

type Claimed =
  | ({ kind: "claimed" } & ClaimedTurn)
  | { kind: "gone" | "held" | "ended" };

async function ownerOf({ id, dispatchKey, workflowId }: WorkerIdentity) {
  const { rows } = await sql.query<TurnOwner>(
    `SELECT t.user_id AS "userId", t.id AS "threadId" FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
     WHERE r.id=$1 AND r.dispatch_key=$2 AND r.workflow_id=$3 AND r.completed_at IS NULL AND r.runtime_version>=4`,
    [id, dispatchKey, workflowId],
  );
  return rows[0] ?? null;
}

const claim = (
  owner: TurnOwner,
  worker: WorkerIdentity,
): Promise<Claimed> =>
  runTransaction(async (db) => {
    const row = await lockTurn(db, { ...owner, id: worker.id });
    if (
      isFinished(row.status) ||
      row.dispatchKey !== worker.dispatchKey ||
      row.workflowId !== worker.workflowId ||
      row.status === "needs_input" ||
      (row.status === "waiting" && row.waitReason === "handoff_off")
    )
      return { kind: "gone" };
    if (row.leaseLive) return { kind: "held" };
    const work = await workToResume(db, row);
    if (row.lost && work.faults >= TURN_LIMITS.faults) {
      // The same step has lost its host again and again, so another try would too.
      const { rows } = await db.query<{ turn: unknown }>(
        `SELECT ${LIVE_TURN_SQL} AS turn FROM chat_runs r WHERE r.id=$1`,
        [row.id],
      );
      const turn = parseLiveTurn(rows[0]!.turn);
      await settleInTransaction(db, row, {
        status: work.checkpoint || turn.answerText.trim() ? "partial" : "failed",
        cut: true,
        work,
        turn,
      });
      return { kind: "ended" };
    }
    return {
      kind: "claimed",
      lease: await claimTurn(db, row, work, "background"),
      row,
      work,
    };
  });

/** When this invocation must have stopped. Off Vercel there is no limit, so a step gets a whole one. */
export function segmentClock(startedAt: number, deadline = getDeadline()) {
  const end = deadline?.getTime() ?? startedAt + BACKGROUND_HOST.functionMs;
  return {
    softAt: end - BACKGROUND_HOST.softReserveMs,
    hardAt: end - BACKGROUND_HOST.hardReserveMs,
  };
}

/** One step of the Workflow run: binds it once, then takes the turn for one segment. */
export async function advanceTurn(
  worker: WorkerIdentity,
  bind: boolean,
): Promise<TurnStep> {
  const clock = segmentClock(Date.now());
  if (bind && !(await confirmTurnDispatch(worker))) return { state: "done" };
  const owner = await ownerOf(worker);
  if (!owner) return { state: "done" };
  const ref = { ...owner, id: worker.id, dispatchKey: worker.dispatchKey };
  // Every step creates Workflow events, so each takes a unit of the day's allowance.
  if (!(await reserveWorkflowUnit())) {
    await parkDispatch(ref, "allowance");
    return { state: "done" };
  }
  let claimed: Claimed;
  try {
    claimed = await claim(owner, worker);
  } catch (error) {
    if (!(error instanceof TurnError)) throw error;
    if (error.code === "busy") await parkDispatch(ref, "capacity");
    // Otherwise the controls refuse this deployment, or the chat is gone. The turn stays due.
    return { state: "done" };
  }
  if (claimed.kind === "held")
    return { state: "held", delayMs: (TURN_LEASE.seconds + 1) * 1000 };
  if (claimed.kind !== "claimed") {
    if (claimed.kind === "ended") await wakeWaitingTurn(owner.userId);
    return { state: "done" };
  }
  const outcome: HostOutcome = await runTurnHost({
    ...(await claimedTurnWork(claimed, () => readTurnSettings(owner.userId))),
    ...clock,
    send: () => {},
    onTiming: () => {},
  });
  if (outcome === "released") return { state: "advance" };
  if (outcome === "deferred") await dispatchTurn(worker.id);
  else await wakeWaitingTurn(owner.userId);
  return { state: "done" };
}
