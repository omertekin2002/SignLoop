import { Client } from "pg";
import { admissionLimits } from "../../lib/inference-policy";
import { signedInEnv } from "./env";

// The signed-in suite's only direct database access, all against E2E_DATABASE_URL, which
// signedInEnv() restricts to a disposable database on localhost. The task specs need it for what
// the app cannot do through its routes: find the owner id minted at the first sign-in (to enrol the
// task server), reset the owner's request windows between projects, and seed state that needs
// public web reads. Nothing here logs the URL or any row.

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
