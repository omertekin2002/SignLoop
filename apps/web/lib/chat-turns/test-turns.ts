import { createHash, randomUUID } from "node:crypto";
import type { RunStatus } from "../chat-runs/types";

// Seeds unified turns (kind 4) as SQL rows for the PostgreSQL suites. No code writes them yet, so
// this is also the record of what a valid row holds in each state. Tests only.

export type Queryable = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

const ENDED: readonly RunStatus[] = [
  "completed",
  "partial",
  "blocked",
  "cancelled",
  "failed",
];
const FROZEN: readonly RunStatus[] = ["waiting", "needs_input"];

export const turnWork = {
  kind: "turn-v1",
  next: "segment",
  checkpoint: null,
  consumedInbox: 0,
  repairs: 0,
  usage: {},
  progress: { lastDigest: "", flatSteps: 0 },
  faults: 0,
  batch: 0,
};

/** The columns of one kind-4 run. Override any of them to test a constraint. */
export function turnRow(
  threadId: string,
  status: RunStatus = "working",
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const now = new Date();
  const ended = ENDED.includes(status);
  const leased = !ended && !FROZEN.includes(status);
  return {
    id: randomUUID(),
    thread_id: threadId,
    turn_id: randomUUID(),
    // Deliberately not a RunInput: no budget, and files in the turn's own shape.
    input_json: JSON.stringify({ text: "What changed?", level: "auto" }),
    input_digest: "a".repeat(64),
    budget_minutes: null,
    status,
    runtime_version: 4,
    required_contract: 4,
    work_json: JSON.stringify(turnWork),
    event_seq: 3,
    host: "request",
    segment: 1,
    started_at: now,
    deadline_at: new Date(now.getTime() + 60 * 60_000),
    user_message_id: randomUUID(),
    assistant_message_id: ended ? randomUUID() : null,
    completed_at: ended ? now : null,
    frozen_at: FROZEN.includes(status) ? now : null,
    lease_generation: 1,
    lease_until: leased ? new Date(now.getTime() + 120_000) : null,
    slot_token: leased ? randomUUID() : null,
    ...overrides,
  };
}

export async function insertRow(
  db: Queryable,
  table: string,
  row: Record<string, unknown>,
) {
  const columns = Object.keys(row);
  await db.query(
    `INSERT INTO ${table}(${columns.join(",")}) VALUES (${columns.map((_, i) => "$" + (i + 1)).join(",")})`,
    Object.values(row),
  );
}

export async function seedTurn(
  db: Queryable,
  threadId: string,
  status: RunStatus = "working",
  overrides: Record<string, unknown> = {},
) {
  const row = turnRow(threadId, status, overrides);
  await insertRow(db, "chat_runs", row);
  return row as {
    id: string;
    turn_id: string;
    user_message_id: string;
    slot_token: string | null;
  };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** One row in every table migrations 044-047 add for an owner, around one live turn. The text
 * columns that could hold private text hold `marker`. */
export async function seedTurnData(
  db: Queryable,
  owner: { userId: string; threadId: string },
  marker = "private",
) {
  const { userId, threadId } = owner;
  const run = await seedTurn(db, threadId);
  const session = randomUUID();
  const cell = randomUUID();
  const object = randomUUID();
  const file = randomUUID();
  const machine = "sl-w-" + randomUUID();
  const objectKey = "workspace/" + object;
  const uploadKey = "workspace/" + randomUUID();
  await insertRow(db, "chat_turn_events", {
    run_id: run.id,
    seq: 1,
    generation: 1,
    kind: "delta",
    body: JSON.stringify({ text: marker }),
  });
  await insertRow(db, "chat_turn_bodies", {
    run_id: run.id,
    body: marker,
    digest: sha(marker),
  });
  await insertRow(db, "chat_turn_inbox", {
    run_id: run.id,
    seq: 1,
    text: marker,
  });
  await insertRow(db, "chat_thread_queue", {
    thread_id: threadId,
    position: 0,
    text: marker,
  });
  await insertRow(db, "chat_sandbox_sessions", {
    id: session,
    thread_id: threadId,
    generation: 1,
    name: machine,
    image: "registry.test/python@sha256:" + "b".repeat(64),
    manifest_sha256: "c".repeat(64),
    state: "ready",
  });
  await insertRow(db, "chat_sandbox_cleanup", {
    name: machine,
    thread_id: threadId,
    session_generation: 1,
    due_at: new Date(Date.now() + 60 * 60_000),
  });
  await insertRow(db, "chat_python_cells", {
    id: cell,
    thread_id: threadId,
    session_id: session,
    run_id: run.id,
    turn_id: run.turn_id,
    tool_call_id: "call_1",
    logical_step: 1,
    cell_index: 0,
    input_digest: "d".repeat(64),
    base_revision: 0,
    seq: 1,
    code: marker,
    status: "ok",
  });
  await insertRow(db, "chat_file_objects", {
    version_id: object,
    thread_id: threadId,
    storage_key: objectKey,
    size_bytes: 5_000_000,
    digest: "e".repeat(64),
    backend: "r2",
  });
  await insertRow(db, "chat_workspace_files", {
    thread_id: threadId,
    path: "outputs/data.csv",
    display_name: "data.csv",
    revision: 1,
    origin: "sandbox",
    object_id: object,
    cell_id: cell,
    media_type: "text/csv",
    size_bytes: 5_000_000,
    digest: "e".repeat(64),
    private: true,
  });
  await insertRow(db, "chat_files", {
    id: file,
    thread_id: threadId,
    filename: "notes.txt",
    media_type: "text/plain",
    file_data: Buffer.from(marker),
    text_content: marker,
  });
  await insertRow(db, "chat_artifact_previews", {
    version_id: file,
    renderer_version: "test-1",
    kind: "text",
    payload: Buffer.from(marker),
  });
  const upload = await db.query(
    `INSERT INTO storage_deletions(storage_key, backend, available_at)
     VALUES ($1, 'r2', now() + interval '1 hour') RETURNING id`,
    [uploadKey],
  );
  await insertRow(db, "chat_thread_uploads", {
    storage_deletion_id: upload.rows[0]!.id,
    thread_id: threadId,
  });
  await insertRow(db, "push_subscriptions", {
    user_id: userId,
    endpoint: "https://push.test/" + randomUUID(),
    keys: JSON.stringify({ p256dh: "key", auth: "auth" }),
  });
  return { run, session, cell, object, file, machine, objectKey, uploadKey };
}

/** How many rows of each new owner table still belong to the seeded thread, run and owner. */
export async function countTurnData(
  db: Queryable,
  owner: { userId: string; threadId: string },
  runId: string,
): Promise<Record<string, number>> {
  const { rows } = await db.query(
    `SELECT
      (SELECT count(*) FROM chat_runs WHERE id=$2)::int AS turns,
      (SELECT count(*) FROM chat_turn_events WHERE run_id=$2)::int AS "turnEvents",
      (SELECT count(*) FROM chat_turn_bodies WHERE run_id=$2)::int AS "turnBodies",
      (SELECT count(*) FROM chat_turn_inbox WHERE run_id=$2)::int AS "turnInbox",
      (SELECT count(*) FROM chat_thread_queue WHERE thread_id=$1)::int AS "threadQueue",
      (SELECT count(*) FROM chat_sandbox_sessions WHERE thread_id=$1)::int AS "sandboxSessions",
      (SELECT count(*) FROM chat_sandbox_cleanup WHERE thread_id=$1)::int AS "machineBindings",
      (SELECT count(*) FROM chat_python_cells WHERE thread_id=$1)::int AS "pythonCells",
      (SELECT count(*) FROM chat_file_objects WHERE thread_id=$1)::int AS "fileObjects",
      (SELECT count(*) FROM chat_workspace_files WHERE thread_id=$1)::int AS "workspaceFiles",
      (SELECT count(*) FROM chat_artifact_previews p JOIN chat_files f ON f.id=p.version_id WHERE f.thread_id=$1)::int AS previews,
      (SELECT count(*) FROM chat_thread_uploads WHERE thread_id=$1)::int AS "threadUploads",
      (SELECT count(*) FROM push_subscriptions WHERE user_id=$3)::int AS "pushSubscriptions"`,
    [owner.threadId, runId, owner.userId],
  );
  return rows[0] as Record<string, number>;
}
