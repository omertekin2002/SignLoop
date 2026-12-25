// Import this fixture before server-db in each PostgreSQL task suite. No real provider,
// account credentials or configured database are used by these tests.
import { afterAll, beforeAll, describe, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { runMigrations } from "../../db/migrations.js";
import { isTestDatabasePremigrated, resolveTestDatabaseUrl } from "../test-database-url";
const connectionString = process.env.SIGNLOOP_TEST_DATABASE_URL;
const { pool } = vi.hoisted(() => ({ pool: { current: null as Pool | null } }));
vi.mock("@vercel/postgres", () => {
  const sql = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) =>
      pool.current!.query(
        strings.reduce(
          (query, part, index) => query + (index ? "$" + index : "") + part,
          "",
        ),
        values,
      ),
    {
      query: (query: string, values?: unknown[]) =>
        pool.current!.query(query, values),
      connect: () => pool.current!.connect(),
    },
  );
  return { sql };
});
import { createChatThreadForUser } from "../server-db";
// eslint-disable-next-line turbo/no-undeclared-env-vars -- Disposable database launcher, outside Turbo.
if (process.env.REQUIRE_DB_TESTS === "1" && !connectionString)
  throw new Error("Missing disposable PostgreSQL.");
export const database = describe.skipIf(!connectionString);
export function setupTaskDatabase() {
  beforeAll(async () => {
    const resolvedConnectionString = resolveTestDatabaseUrl(connectionString);
    pool.current = new Pool({ connectionString: resolvedConnectionString, max: 12 });
    const client = await pool.current.connect();
    try {
      if (!isTestDatabasePremigrated()) {
        await runMigrations(client);
      }
      // The suites of one CI run share a database and, together, make more requests than the
      // service allows in a day.
      await client.query("DELETE FROM chat_request_budgets WHERE bucket='global'");
    } finally {
      client.release();
    }
    vi.stubEnv("SKIP_SCHEMA_BOOTSTRAP", "1");
    vi.stubEnv("CHAT_DAILY_REQUEST_LIMIT", "1000");
    vi.stubEnv("CHAT_CONCURRENCY_LIMIT", "8");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_OWNER_IDS", "");
  });
  afterAll(async () => {
    await pool.current?.end();
    vi.unstubAllEnvs();
  });
}
export const db = () => pool.current!;
export async function taskOwner() {
  const userId = "tasks-" + randomUUID();
  await db().query("INSERT INTO application_users(id) VALUES ($1)", [userId]);
  // Explicitly enroll only owners created in this isolated test database.
  vi.stubEnv(
    "CHAT_TASK_OWNER_IDS",
    [process.env.CHAT_TASK_OWNER_IDS, userId].filter(Boolean).join(","),
  );
  const thread = await createChatThreadForUser({ userId });
  return { userId, threadId: thread.id };
}
