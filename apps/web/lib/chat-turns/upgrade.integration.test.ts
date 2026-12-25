import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  countAppliedMigrations,
  listMigrationFiles,
  runMigrations,
} from "../../db/migrations.js";
import { insertRow } from "./test-turns";
import { resolveTestDatabaseUrl } from "../test-database-url";

// Migrations 044-050 applied to a database that stopped at 043 and holds rows of every kind, then
// used by the statements the build before them sends: the deploy, and a code rollback after it.
// Works in a database of its own beside the disposable one, because it needs an old schema.

const connectionString = process.env.SIGNLOOP_TEST_DATABASE_URL;
// eslint-disable-next-line turbo/no-undeclared-env-vars -- Disposable database launcher, outside Turbo.
if (process.env.REQUIRE_DB_TESTS === "1" && !connectionString)
  throw new Error("Missing disposable PostgreSQL.");

const NEW = [
  "044_chat_turns.sql",
  "045_chat_workspace.sql",
  "046_chat_deliverables.sql",
  "047_chat_preferences.sql",
  "048_chat_queue_level.sql",
  "049_chat_workspace_counters.sql",
  "050_chat_shared_files.sql",
  "051_chat_visuals.sql",
];
const name = "signloop_upgrade_" + randomBytes(6).toString("hex");
const tables = [
  "chat_runs",
  "chat_run_attempts",
  "chat_admissions",
  "chat_task_controls",
  "chat_files",
  "chat_file_objects",
  "chat_sandbox_cleanup",
  "storage_deletions",
  "user_settings",
  "chat_threads",
  "chat_messages",
];
const ids = {
  threads: Array.from({ length: 5 }, () => randomUUID()),
  active: randomUUID(),
  queued: randomUUID(),
  focused: randomUUID(),
  calendar: randomUUID(),
  settled: randomUUID(),
  object: randomUUID(),
  slot: randomUUID(),
};

describe.skipIf(!connectionString)("upgrading from migration 043", () => {
  let admin: Client;
  let db: Client;
  let old: string[];
  let columns: Record<string, string[]>;
  const all = async () => {
    const rows: Record<string, unknown[]> = {};
    for (const table of tables)
      rows[table] = (
        await db.query(
          `SELECT to_jsonb(x) AS row FROM (SELECT ${columns[table]!.map((c) => `"${c}"`).join(",")} FROM ${table}) x ORDER BY 1`,
        )
      ).rows;
    return rows;
  };

  /** An accepted run exactly as store.ts inserts one. */
  const insertTask = (
    id: string,
    threadId: string,
    { queued = false, kind = 1, input = {}, focus = null as string | null } = {},
  ) =>
    db.query(
      `INSERT INTO chat_runs
    (id,thread_id,turn_id,input_json,input_digest,budget_minutes,status,work_json,usage_json,started_at,deadline_at,last_message,runtime_version,focus_json)
    VALUES ($1,$2,$3,$4::jsonb,$5,$6::smallint,$7,$8,$9,
      CASE WHEN $10 THEN NULL ELSE clock_timestamp() END,
      CASE WHEN $10 THEN NULL ELSE clock_timestamp()+$6::smallint*interval '1 minute' END,$11,$12,$13)`,
      [
        id,
        threadId,
        randomUUID(),
        JSON.stringify({ text: "Compare", files: [], ...input }),
        "a".repeat(64),
        30,
        queued ? "queued" : "starting",
        "{}",
        "{}",
        queued,
        "Starting your task",
        kind,
        focus,
      ],
    );

  beforeAll(async () => {
    const adminConnectionString = resolveTestDatabaseUrl(connectionString, {
      perWorker: false,
    });
    const url = new URL(adminConnectionString);
    admin = new Client({ connectionString: adminConnectionString });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    url.pathname = "/" + name;
    db = new Client({ connectionString: url.toString() });
    await db.connect();

    const files = await listMigrationFiles();
    expect(files.slice(-NEW.length)).toEqual(NEW);
    old = files.slice(0, -NEW.length);
    expect(old.at(-1)).toBe("043_browser_sessions.sql");
    await db.query(
      "CREATE TABLE schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    for (const file of old) {
      await db.query("BEGIN");
      await db.query(
        await readFile(path.join(process.cwd(), "db/migrations", file), "utf8"),
      );
      await db.query("INSERT INTO schema_migrations(filename) VALUES ($1)", [
        file,
      ]);
      await db.query("COMMIT");
    }

    await db.query("INSERT INTO application_users(id) VALUES ('upgrade')");
    for (const id of ids.threads)
      await insertRow(db, "chat_threads", { id, user_id: "upgrade" });
    const [first, focused, calendar, settled, paused] = ids.threads as [
      string,
      string,
      string,
      string,
      string,
    ];
    await insertTask(ids.active, first);
    await insertTask(ids.queued, first, { queued: true });
    await db.query(
      `UPDATE chat_runs SET status='working',slot_token=$2,lease_generation=1,lease_until=now()+interval '2 minutes' WHERE id=$1`,
      [ids.active, ids.slot],
    );
    await db.query(
      "INSERT INTO chat_run_attempts(run_id,generation,operation,reservation) VALUES ($1,1,'decision','{}')",
      [ids.active],
    );
    await db.query("SELECT claim_chat_slot('p',$1,120,2,8,1,4)", [ids.slot]);
    await db.query(
      "SELECT claim_chat_admission('p',gen_random_uuid(),30,2,1000,8)",
    );
    const contract = randomUUID();
    await insertTask(ids.focused, focused, {
      kind: 2,
      input: { focusContractId: contract },
      focus: JSON.stringify({ contractId: contract }),
    });
    await insertTask(ids.calendar, calendar, {
      kind: 3,
      input: {
        calendar: {
          mode: "availability",
          account: { id: randomUUID() },
          window: {},
          guests: [],
        },
      },
    });
    await insertTask(ids.settled, settled);
    await db.query(
      `UPDATE chat_runs SET status='completed',completed_at=now(),user_message_id=gen_random_uuid(),assistant_message_id=gen_random_uuid() WHERE id=$1`,
      [ids.settled],
    );
    await insertTask(randomUUID(), paused);
    await db.query(
      "UPDATE chat_runs SET status='paused',frozen_at=now() WHERE thread_id=$1",
      [paused],
    );
    await insertRow(db, "chat_messages", {
      thread_id: first,
      role: "user",
      content: "Hello",
    });
    await insertRow(db, "chat_files", {
      thread_id: first,
      filename: "a.txt",
      media_type: "text/plain",
      file_data: Buffer.from("a"),
      text_content: "a",
    });
    await insertRow(db, "chat_files", {
      thread_id: first,
      filename: "a.png",
      media_type: "image/png",
      file_data: Buffer.from("png"),
      text_content: "",
    });
    await db.query("BEGIN");
    await insertRow(db, "chat_file_objects", {
      version_id: ids.object,
      thread_id: first,
      storage_key: "object-key",
      size_bytes: 4194304,
      digest: "b".repeat(64),
    });
    await insertRow(db, "chat_files", {
      id: ids.object,
      thread_id: first,
      filename: "b.md",
      media_type: "text/markdown",
      text_content: "b",
      object_size: 4194304,
      object_digest: "b".repeat(64),
    });
    await db.query("COMMIT");
    await insertRow(db, "chat_sandbox_cleanup", {
      name: "sl-c-" + randomUUID(),
      run_id: ids.active,
    });
    await insertRow(db, "storage_deletions", { storage_key: "old-key" });
    await insertRow(db, "user_settings", {
      user_id: "upgrade",
      personality: "bare-llm",
    });
    // An operator had closed starts and fenced a deployment.
    await db.query(
      "SELECT set_chat_task_controls(p_starts_open=>false,p_fence=>'local',p_note=>'Kept')",
    );

    columns = Object.fromEntries(
      await Promise.all(
        tables.map(async (table) => [
          table,
          (
            await db.query<{ c: string }>(
              "SELECT column_name AS c FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",
              [table],
            )
          ).rows.map((row) => row.c),
        ]),
      ),
    );
  }, 60_000);
  afterAll(async () => {
    await db?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.end();
  });

  it("applies 044 to 047 once, keeping every seeded value and today's defaults", async () => {
    const before = await all();
    await runMigrations(db as never);
    await runMigrations(db as never);
    expect(
      (
        await db.query<{ filename: string }>(
          "SELECT filename FROM schema_migrations WHERE filename > '043_z' ORDER BY filename",
        )
      ).rows.map((row) => row.filename),
    ).toEqual(NEW);
    expect(await all()).toEqual(before);
    expect(
      (
        await db.query(
          `SELECT DISTINCT host, segment, inbox_seq, authority_version, wait_reason, effort_level FROM chat_runs`,
        )
      ).rows,
    ).toEqual([
      {
        host: null,
        segment: 0,
        inbox_seq: 0,
        authority_version: 0,
        wait_reason: null,
        effort_level: null,
      },
    ]);
    // A closed legacy switch stays closed and never closes the new one.
    expect(
      (
        await db.query(
          "SELECT starts_open, turn_starts_open, note FROM chat_task_controls",
        )
      ).rows,
    ).toEqual([{ starts_open: false, turn_starts_open: true, note: "Kept" }]);
    expect(
      (
        await db.query(
          "SELECT effort_auto, follow_up, code_execution, long_work_ask, notify, notify_titles FROM user_settings",
        )
      ).rows,
    ).toEqual([
      {
        effort_auto: true,
        follow_up: "steer",
        code_execution: "auto",
        long_work_ask: false,
        notify: "off",
        notify_titles: false,
      },
    ]);
    for (const table of ["storage_deletions", "chat_file_objects"])
      expect(
        (await db.query(`SELECT DISTINCT backend FROM ${table}`)).rows,
      ).toEqual([{ backend: "blob" }]);
  });

  it("keeps the migrations after a code rollback, and serves the earlier build's statements", async () => {
    // The earlier build knows fewer files, so it finds all of its own applied and runs none.
    expect(
      await countAppliedMigrations(
        (files: string[]) =>
          db.query(
            "SELECT count(*)::integer AS applied_count FROM schema_migrations WHERE filename = ANY($1::text[])",
            [files],
          ) as never,
        old,
      ),
    ).toBe(old.length);

    // Its controls, with the signature it calls, then its whole task lifecycle.
    await db.query(
      `SELECT 1 FROM set_chat_task_controls($1::boolean,$2::integer,$3::text,$4::text,$5::text,$6::text)`,
      [true, null, null, null, "local", null],
    );
    const queuedSlot = randomUUID();
    await db.query(
      `UPDATE chat_runs SET status='completed',completed_at=clock_timestamp(),user_message_id=gen_random_uuid(),
        assistant_message_id=gen_random_uuid(),slot_token=NULL,lease_until=NULL,frozen_at=NULL WHERE id=$1`,
      [ids.active],
    );
    await db.query(
      `UPDATE chat_runs SET status='starting',started_at=clock_timestamp(),
        deadline_at=clock_timestamp()+budget_minutes*interval '1 minute' WHERE id=$1`,
      [ids.queued],
    );
    await db.query("BEGIN");
    await db.query(
      "SELECT set_config('signloop.task_contract','3',true), set_config('signloop.task_deployment','dpl_old',true)",
    );
    await db.query(
      `UPDATE chat_runs SET lease_generation=1,slot_token=$2,lease_until=now()+interval '2 minutes' WHERE id=$1`,
      [ids.queued, queuedSlot],
    );
    await db.query(
      "INSERT INTO chat_run_attempts(run_id,generation,operation,reservation) VALUES ($1,1,'decision','{}')",
      [ids.queued],
    );
    await db.query("COMMIT");
    await db.query("DELETE FROM chat_admissions");
    expect(
      (
        await db.query(
          "SELECT admitted FROM claim_chat_slot($1::text,$2::uuid,$3::integer,$4::integer,$5::integer,$6::integer,$7::integer)",
          ["p", queuedSlot, 120, 2, 8, 1, 4],
        )
      ).rows,
    ).toEqual([{ admitted: true }]);
    expect(
      (
        await db.query(
          "SELECT admitted FROM claim_chat_admission('p',gen_random_uuid(),30,2,1000,8)",
        )
      ).rows,
    ).toEqual([{ admitted: true }]);
    expect(
      (await db.query("SELECT admitted FROM charge_chat_request('p',30,1000)"))
        .rows,
    ).toEqual([{ admitted: true }]);
    await db.query("SELECT * FROM release_chat_task_workers()");
    const report = (
      await db.query("SELECT chat_task_drain_report(3) AS report")
    ).rows[0].report;
    expect(report.runs).toMatchObject({ active: 4, waitingOnOwner: 1 });

    // Its file, cleanup, settings and deletion statements.
    await insertRow(db, "chat_sandbox_cleanup", {
      name: "sl-c-" + randomUUID(),
      run_id: ids.queued,
    });
    await db.query(
      `INSERT INTO user_settings(user_id, primary_model, personality, updated_at) VALUES ('upgrade',NULL,'bare-llm',now())
       ON CONFLICT (user_id) DO UPDATE SET personality = excluded.personality`,
    );
    await db.query("DELETE FROM chat_threads WHERE id=ANY($1::uuid[])", [
      ids.threads,
    ]);
    expect(
      (
        await db.query(
          "SELECT backend FROM storage_deletions WHERE storage_key='object-key'",
        )
      ).rows,
    ).toEqual([{ backend: "blob" }]);
    expect(
      (
        await db.query(
          "SELECT bool_and(due_at<=clock_timestamp()) AS due FROM chat_sandbox_cleanup",
        )
      ).rows,
    ).toEqual([{ due: true }]);
  });
});
