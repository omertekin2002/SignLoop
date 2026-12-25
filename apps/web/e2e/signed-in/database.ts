import { Client } from "pg";
import { admissionLimits } from "../../lib/inference-policy";
import { signedInEnv } from "./env";
import { PAUSED_REPLY_METADATA } from "./paused-reply";

// The signed-in suite's only direct database access, all against E2E_DATABASE_URL, which
// signedInEnv() restricts to a disposable database on localhost. The task specs need it for what
// the app cannot do through its routes: find the owner id minted at the first sign-in (to enrol the
// task server), reset the owner's request windows between projects, seed state that needs public
// web reads or a reply that ran out of time, and close new task starts as an operator would.
// Nothing here logs the URL or any row.

/** Runs `work` on a fresh connection to the suite's database and closes it afterwards. */
export async function withE2EDatabase<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: signedInEnv().E2E_DATABASE_URL });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/**
 * The application owner id of the suite's one signed-in user: the database starts empty, and the
 * sign-in project's callback maps the WorkOS user to exactly one new owner.
 */
export async function signedInOwnerId(): Promise<string> {
  const rows = await withE2EDatabase(
    async (client) =>
      (await client.query<{ provider: string; userId: string }>(
        `SELECT provider, user_id AS "userId" FROM auth_identities LIMIT 2`,
      )).rows,
  );
  const [identity] = rows;
  if (rows.length !== 1 || identity?.provider !== "workos" || !identity.userId) {
    throw new Error("The signed-in suite needs an empty database");
  }
  return identity.userId;
}

/**
 * Clears the owner's current hourly request window and the current UTC day's task buckets. The
 * account allowance is 30 requests per clock hour (lib/inference-policy.ts) and the other projects
 * already use most of it, so each task spec resets the windows before and after it runs: no window
 * then holds both the task charges and the others'. The day's task buckets are cleared too, so a
 * lowered daily task cap cannot fail the suite. Bucket and window expressions are the app's own
 * (lib/server-db.ts HOUR_WINDOW, lib/chat-runs/admission.ts reserveDailyOperation).
 */
export async function resetWindows(ownerId: string): Promise<void> {
  const { principal } = admissionLimits(ownerId);
  await withE2EDatabase(async (client) => {
    await client.query(
      `DELETE FROM chat_request_budgets WHERE bucket = $1 AND window_start = date_trunc('hour', now())`,
      [principal],
    );
    await client.query(
      `DELETE FROM chat_request_budgets WHERE bucket IN ('tasks', 'tasks:' || $1)
         AND window_start = date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
      [principal],
    );
  });
}

/**
 * Records a researcher delegation on a running task, as tests/task-browser/task.test.ts does:
 * researchers need public web reads, which this suite never makes, so the specs seed the receipt
 * and test the card's projection of it. Seed it while the task's first decision is held, so the
 * action's batch and ordinal are free.
 */
export async function seedDelegation(runId: string, receipt: unknown): Promise<void> {
  await withE2EDatabase(async (client) => {
    await client.query(
      `INSERT INTO chat_run_actions(run_id, goal_version, batch, ordinal, call_id, tool, input_json,
         digest, effect, state, receipt_json)
       VALUES ($1, 1, 1, 1, 'call-delegate', 'delegate_research', '{}', 'digest-delegate', 'read', 'pending', $2::jsonb)`,
      [runId, JSON.stringify(receipt)],
    );
  });
}

/** The file family (the `fileId` the workspace tools take) of a saved file version. */
export async function fileFamilyOf(versionId: string): Promise<string> {
  const rows = await withE2EDatabase(
    async (client) =>
      (await client.query<{ fileId: string }>(
        `SELECT file_id AS "fileId" FROM chat_files WHERE id = $1`,
        [versionId],
      )).rows,
  );
  const fileId = rows[0]?.fileId;
  if (!fileId) throw new Error("No saved file version has that id");
  return fileId;
}

/**
 * Marks a thread's one saved reply as paused for time, with the finished steps of
 * e2e/signed-in/paused-reply.ts: the stub model never runs out of time, and "Continue in
 * background" is offered only on such a reply. The thread must hold exactly one question and its
 * reply, saved by the app, which keeps everything else it stored. Returns the reply's id.
 */
export async function seedPausedReply(threadId: string): Promise<string> {
  return withE2EDatabase(async (client) => {
    const { rows: messages } = await client.query<{ id: string; role: string }>(
      `SELECT id, role FROM chat_messages WHERE thread_id = $1 ORDER BY position`,
      [threadId],
    );
    const [question, reply] = messages;
    if (messages.length !== 2 || question?.role !== "user" || reply?.role !== "assistant") {
      throw new Error("The thread to pause must hold one question and its reply");
    }
    const updated = await client.query(
      `UPDATE chat_messages SET metadata_json = COALESCE(metadata_json, '{}'::jsonb) || $2::jsonb
       WHERE id = $1 AND NOT COALESCE(metadata_json, '{}'::jsonb) ?| ARRAY['paused', 'escalated']`,
      [reply.id, JSON.stringify(PAUSED_REPLY_METADATA)],
    );
    if (updated.rowCount !== 1) throw new Error("The reply is already paused or moved to a task");
    return reply.id;
  });
}

/**
 * Closes or reopens new task starts for the whole database, as the operator's runbook does
 * (docs/agent-loop-runbook.md, set_chat_task_controls). A spec that closes them reopens them
 * before it ends, or every later task spec would be refused.
 */
export async function setStartsOpen(open: boolean): Promise<void> {
  await withE2EDatabase(async (client) => {
    const { rows } = await client.query<{ open: boolean }>(
      `SELECT starts_open AS open FROM set_chat_task_controls(p_starts_open => $1)`,
      [open],
    );
    if (rows[0]?.open !== open) throw new Error("The task controls did not change");
  });
}

/** The same for unified turns, whose starts have their own switch: closed, a chat answers in its request. */
export async function setTurnStartsOpen(open: boolean): Promise<void> {
  await withE2EDatabase(async (client) => {
    const { rows } = await client.query<{ open: boolean }>(
      `SELECT turn_starts_open AS open FROM set_chat_turn_controls($1, NULL)`,
      [open],
    );
    if (rows[0]?.open !== open) throw new Error("The turn controls did not change");
  });
}

/** The turn's host is gone, as after a crash, and recovery is due without waiting for its lease. */
export async function loseTurnHost(runId: string): Promise<void> {
  await withE2EDatabase((client) =>
    client.query(
      `UPDATE chat_runs SET lease_until = clock_timestamp(), recover_at = clock_timestamp()
       WHERE id = $1 AND completed_at IS NULL AND lease_until > clock_timestamp()`,
      [runId],
    ),
  );
}

/** How many hosts have worked on a turn: 1 when the request that accepted it also finished it. */
export async function turnSegments(runId: string): Promise<number> {
  return withE2EDatabase(async (client) => {
    const { rows } = await client.query<{ segment: number }>("SELECT segment FROM chat_runs WHERE id = $1", [runId]);
    return rows[0]!.segment;
  });
}

/** A working turn as the daily allowance leaves it: waiting until `resumeAt`. Workflow units are only
 * counted on Vercel, so this server never gets there by itself. */
export async function seedAllowanceWait(runId: string, resumeAt: Date): Promise<void> {
  await withE2EDatabase(async (client) => {
    await client.query("BEGIN");
    await client.query("UPDATE chat_run_attempts SET outcome = 'uncertain' WHERE run_id = $1 AND outcome IS NULL", [runId]);
    await client.query("DELETE FROM chat_admissions WHERE token = (SELECT slot_token FROM chat_runs WHERE id = $1)", [runId]);
    await client.query(
      `UPDATE chat_runs SET status = 'waiting', wait_reason = 'allowance', frozen_at = clock_timestamp(),
         next_wake_at = $2, recover_at = $2, lease_until = NULL, slot_token = NULL WHERE id = $1`,
      [runId, resumeAt.toISOString()],
    );
    await client.query("COMMIT");
  });
}
export async function endAllowanceWait(runId: string): Promise<void> {
  await withE2EDatabase((client) =>
    client.query(
      "UPDATE chat_runs SET next_wake_at = clock_timestamp(), recover_at = clock_timestamp() WHERE id = $1 AND status = 'waiting'",
      [runId],
    ),
  );
}

/** A reply that waits for its owner has worked for as long as one may, so its next step is its last. */
export async function useUpTurnTime(runId: string): Promise<void> {
  await withE2EDatabase(async (client) => {
    const { rowCount } = await client.query(
      "UPDATE chat_runs SET deadline_at = frozen_at WHERE id = $1 AND status = 'needs_input'",
      [runId],
    );
    if (rowCount !== 1) throw new Error("The reply does not wait for its owner");
  });
}
/** What the alarm does an hour after a reply has ended: its event log goes. */
export async function pruneTurnLog(runId: string): Promise<void> {
  await withE2EDatabase((client) => client.query("DELETE FROM chat_turn_events WHERE run_id = $1", [runId]));
}
/** Their owner has seen every reply so far, so only what a spec does itself is new. */
export async function seeEveryReply(ownerId: string): Promise<void> {
  await withE2EDatabase((client) =>
    client.query("UPDATE chat_threads SET seen_at = clock_timestamp() WHERE user_id = $1", [ownerId]),
  );
}
