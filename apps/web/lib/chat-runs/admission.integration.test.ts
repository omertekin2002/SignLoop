import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Pool, type PoolClient } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import { runMigrations } from "../../db/migrations.js";
import { isTestDatabasePremigrated, resolveTestDatabaseUrl } from "../test-database-url";

// Opt in only against the disposable database created by db/test-integration.sh.
const connectionString = process.env.SIGNLOOP_TEST_DATABASE_URL;
const { pool } = vi.hoisted(() => ({ pool: { current: null as Pool | null } }));
vi.mock("@vercel/postgres", () => {
  const sql = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) =>
      pool.current!.query(
        strings.reduce(
          (query, part, index) => query + (index ? `$${index}` : "") + part,
          "",
        ),
        values,
      ),
    {
      query: (text: string, values?: unknown[]) =>
        pool.current!.query(text, values),
      connect: () => pool.current!.connect(),
    },
  );
  return { sql };
});

import {
  admissionRejection,
  claimChatAdmission,
  getInferenceQuota,
  type AdmissionState,
} from "../server-db";
import {
  admissionLimits,
  type AdmissionRejection,
  type AdmissionResult,
} from "../inference-policy";
import {
  chargeRejection,
  chargeTaskRequest,
  claimTaskSlot,
  DAILY_OPERATIONS,
  releaseTaskSlot,
  reserveDailyOperation,
  taskSlotLimits,
  TASK_SLOT_MAX_SECONDS,
  type TaskAdmissionClient,
} from "./admission";

// db/test-integration.sh sets this and runs vitest directly, outside turbo's env filtering.
// eslint-disable-next-line turbo/no-undeclared-env-vars
if (process.env.REQUIRE_DB_TESTS === "1" && !connectionString)
  throw new Error(
    "REQUIRE_DB_TESTS=1 but SIGNLOOP_TEST_DATABASE_URL is unset; refusing to skip the database suite",
  );

type ChargeResult = Awaited<ReturnType<typeof chargeTaskRequest>>;

// The functions take a structural client; node-postgres' clients and pools provide the same query.
const db = (client: PoolClient | Pool) => client as unknown as TaskAdmissionClient;
const owner = () => `task-admission-owner-${randomUUID()}`;

// Retry-After is the wait until the limiting window resets plus 0-15 s of jitter; resetAt has none.
function expectRejection(
  result: AdmissionResult | ChargeResult,
  reason: "busy" | "hourly" | "daily",
  maxWaitSeconds: number,
): AdmissionRejection {
  expect(result).toMatchObject({ reason, resetAt: expect.any(String) });
  if (!("retryAfter" in result)) throw new Error("expected a rejection");
  const wait = (Date.parse(result.resetAt) - Date.now()) / 1000;
  expect(wait).toBeGreaterThan(-1);
  expect(wait).toBeLessThanOrEqual(maxWaitSeconds);
  expect(Number.isInteger(result.retryAfter)).toBe(true);
  expect(result.retryAfter).toBeGreaterThanOrEqual(Math.max(1, Math.floor(wait)));
  expect(result.retryAfter).toBeLessThanOrEqual(Math.ceil(wait) + 16);
  return result;
}

function chargedQuota(result: ChargeResult) {
  if ("retryAfter" in result)
    throw new Error(`expected the charge to be admitted, not refused (${result.reason})`);
  return result.quota;
}

describe("task admission policy", () => {
  it("leaves interactive requests half of each limit but never caps tasks at zero slots", () => {
    // An account's two slots and the service's default eight.
    expect(taskSlotLimits({ concurrency: 2, globalConcurrency: 8 })).toEqual({
      taskConcurrency: 1,
      globalTaskConcurrency: 4,
    });
    expect(taskSlotLimits({ concurrency: 1, globalConcurrency: 1 })).toEqual({
      taskConcurrency: 1,
      globalTaskConcurrency: 1,
    });
    expect(taskSlotLimits({ concurrency: 3, globalConcurrency: 3 })).toEqual({
      taskConcurrency: 1,
      globalTaskConcurrency: 1,
    });
    expect(taskSlotLimits({ concurrency: 4, globalConcurrency: 9 })).toEqual({
      taskConcurrency: 2,
      globalTaskConcurrency: 4,
    });
  });

  it("refuses a charge for the day, then the hour, exactly as admissionRejection does with slots free", () => {
    const limits = { principal: "p", hourlyLimit: 5, concurrency: 2, globalDailyLimit: 7, globalConcurrency: 8 };
    for (const daily of [6, 7, 8])
      for (const hourly of [4, 5, 6]) {
        const state: AdmissionState = {
          active: 0, own: 0, daily, hourly, dbNow: 1_000, hourResetsAt: 1_600,
          dayResetsAt: 9_000, ownSlotFreesAt: null, anySlotFreesAt: null,
        };
        expect(chargeRejection(state, limits)).toEqual(admissionRejection(state, limits));
      }
  });

  it("checks owners, tokens and lifetimes before it queries", async () => {
    const query = vi.fn();
    const client = { query } as unknown as TaskAdmissionClient;
    await expect(chargeTaskRequest(client, "")).rejects.toThrow(TypeError);
    await expect(claimTaskSlot(client, "", randomUUID(), 60)).rejects.toThrow(TypeError);
    await expect(claimTaskSlot(client, "owner", "not-a-uuid", 60)).rejects.toThrow(TypeError);
    for (const ttl of [0, -1, 1.5, Number.NaN, TASK_SLOT_MAX_SECONDS + 1])
      await expect(claimTaskSlot(client, "owner", randomUUID(), ttl)).rejects.toThrow(RangeError);
    await expect(releaseTaskSlot(client, "not-a-uuid")).rejects.toThrow(TypeError);
    await expect(reserveDailyOperation(client, "")).rejects.toThrow(TypeError);
    // A claim charges one operation per read, at most a whole group's worth.
    for (const count of [0, -1, 1.5, Number.NaN, 17])
      await expect(reserveDailyOperation(client, "owner", count)).rejects.toThrow(RangeError);
    expect(query).not.toHaveBeenCalled();
  });
});

describe.skipIf(!connectionString)("task admission database integration", () => {
  // The other suites run in parallel against the same database and truncate the shared admission
  // tables, and every claim here moves the service-wide day budget and slot counts they assert.
  // This suite therefore works in a private schema holding its own copies of those tables. The
  // admission functions stay in the base schema, where the migrations put them, and find these
  // tables through search_path; only the admission lock is shared, as in production.
  const schema = `task_admission_${randomBytes(6).toString("hex")}`;
  const admissions = `"${schema}".chat_admissions`;
  const budgets = `"${schema}".chat_request_budgets`;
  let admin: Pool | null = null;

  beforeAll(async () => {
    const resolvedConnectionString = resolveTestDatabaseUrl(connectionString);
    admin = new Pool({ connectionString: resolvedConnectionString, max: 2 });
    const client = await admin.connect();
    const base = await (async () => {
      try {
        if (!isTestDatabasePremigrated()) {
          await runMigrations(client);
        }
        const { rows } = await client.query<{ name: string }>("SELECT current_schema() AS name");
        const name = rows[0]!.name;
        if (!/^[a-z_][a-z0-9_]*$/.test(name))
          throw new Error(`Unexpected base schema ${JSON.stringify(name)}`);
        await client.query(`CREATE SCHEMA "${schema}"`);
        for (const table of ["chat_admissions", "chat_request_budgets"])
          await client.query(
            `CREATE TABLE "${schema}".${table} (LIKE "${name}".${table} INCLUDING ALL)`,
          );
        return name;
      } finally {
        client.release();
      }
    })();
    pool.current = new Pool({ connectionString: resolvedConnectionString, max: 8, options: `-c search_path=${schema},${base}` });
    const { rows } = await pool.current.query<{ name: string }>("SELECT current_schema() AS name");
    if (rows[0]?.name !== schema)
      throw new Error("The task admission suite could not isolate its admission tables");
    process.env.SKIP_SCHEMA_BOOTSTRAP = "1";
  });
  afterAll(async () => {
    await pool.current?.end();
    pool.current = null;
    try {
      await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin?.end();
      delete process.env.SKIP_SCHEMA_BOOTSTRAP;
    }
  });
  beforeEach(async () => {
    await pool.current!.query(`TRUNCATE ${admissions}, ${budgets}`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function inTransaction<T>(
    work: (client: PoolClient) => Promise<T>,
    finish: "COMMIT" | "ROLLBACK" = "COMMIT",
  ): Promise<T> {
    const client = await pool.current!.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query(finish);
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** Accept a task as a route would: one charge in the transaction that records it. */
  const charge = (ownerId: string) =>
    inTransaction((client) => chargeTaskRequest(db(client), ownerId));
  const claim = (ownerId: string, token: string = randomUUID(), ttlSeconds = 60) =>
    claimTaskSlot(db(pool.current!), ownerId, token, ttlSeconds);
  const release = (token: string) => releaseTaskSlot(db(pool.current!), token);

  async function interactive(ownerId: string) {
    const result = await claimChatAdmission(admissionLimits(ownerId));
    if (!("release" in result))
      throw new Error(`expected an interactive admission, not a refusal (${result.reason})`);
    return result;
  }

  async function budgetsOf(principal: string) {
    const { rows } = await pool.current!.query<{ hourly: number; daily: number }>(
      `SELECT
         coalesce((SELECT requests FROM ${budgets}
           WHERE bucket = $1 AND window_start = date_trunc('hour', now())), 0) AS hourly,
         coalesce((SELECT requests FROM ${budgets}
           WHERE bucket = 'global'
             AND window_start = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0) AS daily`,
      [principal],
    );
    return rows[0]!;
  }

  async function setHourly(principal: string, requests: number) {
    await pool.current!.query(
      `INSERT INTO ${budgets}(bucket, window_start, requests) VALUES ($1, date_trunc('hour', now()), $2)
       ON CONFLICT (bucket, window_start) DO UPDATE SET requests = excluded.requests`,
      [principal, requests],
    );
  }

  async function setDaily(requests: number) {
    await pool.current!.query(
      `INSERT INTO ${budgets}(bucket, window_start, requests)
       VALUES ('global', date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', $1)
       ON CONFLICT (bucket, window_start) DO UPDATE SET requests = excluded.requests`,
      [requests],
    );
  }

  async function slots() {
    const { rows } = await pool.current!.query<{
      token: string;
      principal: string;
      kind: string;
      secondsLeft: number;
    }>(
      `SELECT token, principal, slot_kind AS kind,
         extract(epoch FROM expires_at - clock_timestamp())::float8 AS "secondsLeft"
       FROM ${admissions} ORDER BY expires_at, token`,
    );
    return rows;
  }

  async function expire(token: string) {
    await pool.current!.query(
      `UPDATE ${admissions} SET expires_at = clock_timestamp() - interval '1 second' WHERE token = $1`,
      [token],
    );
  }

  async function backendPid(client: PoolClient): Promise<number> {
    return (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
  }

  /** Wait until at least `waiters` backends wait for a lock `holder` holds. */
  async function waitForBlocked(holder: number, waiters = 1) {
    for (let attempt = 0; attempt < 250; attempt++) {
      const { rows } = await admin!.query<{ blocked: number }>(
        `SELECT count(*)::integer AS blocked FROM pg_stat_activity
         WHERE $1::integer = ANY(pg_blocking_pids(pid))`,
        [holder],
      );
      if (rows[0]!.blocked >= waiters) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("no admission waited for the lock holder");
  }

  it("charges an accepted task once against both budgets, takes no slot, and reports the quota a report reads", async () => {
    const ownerId = owner();
    const limits = admissionLimits(ownerId);

    const first = chargedQuota(await charge(ownerId));
    expect(first).toEqual({
      limit: 30,
      used: 1,
      remaining: 29,
      resetAt: expect.any(String),
      concurrency: { limit: 2, inUse: 0 },
    });
    expect((await getInferenceQuota(ownerId)).account).toEqual(first);
    expect(await budgetsOf(limits.principal)).toEqual({ hourly: 1, daily: 1 });
    expect(await slots()).toEqual([]);

    // Each call is one charge: a caller accepts a task once and charges it then.
    expect(chargedQuota(await charge(ownerId))).toMatchObject({ used: 2, remaining: 28 });
    expect(await budgetsOf(limits.principal)).toEqual({ hourly: 2, daily: 2 });

    // Acceptance needs no slot, so a busy account is still charged and reports its slots in use.
    const held = [await interactive(ownerId), await interactive(ownerId)];
    expectRejection(await claimChatAdmission(limits), "busy", 30);
    const busy = chargedQuota(await charge(ownerId));
    expect(busy).toMatchObject({ used: 5, remaining: 25, concurrency: { inUse: 2 } });
    expect((await getInferenceQuota(ownerId)).account).toEqual(busy);
    for (const grant of held) await grant.release();
    expect(await slots()).toEqual([]);
    expect(await budgetsOf(limits.principal)).toEqual({ hourly: 5, daily: 5 });
  });

  it("charges nothing when the accepting transaction rolls back", async () => {
    const ownerId = owner();
    const result = await inTransaction(
      (client) => chargeTaskRequest(db(client), ownerId),
      "ROLLBACK",
    );
    expect(chargedQuota(result)).toMatchObject({ used: 1 });
    expect(await budgetsOf(admissionLimits(ownerId).principal)).toEqual({ hourly: 0, daily: 0 });
    expect((await getInferenceQuota(ownerId)).account).toMatchObject({ used: 0, remaining: 30 });
  });

  /** Reserve as claimOperation does: a refusal rolls back the claim's whole transaction. */
  async function reserve(ownerId: string, count?: number) {
    const client = await pool.current!.connect();
    try {
      await client.query("BEGIN");
      const admitted = await reserveDailyOperation(db(client), ownerId, count);
      await client.query(admitted ? "COMMIT" : "ROLLBACK");
      return admitted;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  const dayStart = "date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";
  async function operationsOf(principal: string) {
    const { rows } = await pool.current!.query<{ owner: number; service: number }>(
      `SELECT
         coalesce((SELECT requests FROM ${budgets} WHERE bucket = 'tasks:' || $1 AND window_start = ${dayStart}), 0) AS owner,
         coalesce((SELECT requests FROM ${budgets} WHERE bucket = 'tasks' AND window_start = ${dayStart}), 0) AS service`,
      [principal],
    );
    return rows[0]!;
  }

  async function setOperations(bucket: string, requests: number) {
    await pool.current!.query(
      `INSERT INTO ${budgets}(bucket, window_start, requests) VALUES ($1, ${dayStart}, $2)
       ON CONFLICT (bucket, window_start) DO UPDATE SET requests = excluded.requests`,
      [bucket, requests],
    );
  }

  it("charges a claim's operations to both day buckets at once, or to neither when either would overflow", async () => {
    const ownerId = owner();
    const { principal } = admissionLimits(ownerId);
    expect(await reserve(ownerId)).toBe(true);
    expect(await operationsOf(principal)).toEqual({ owner: 1, service: 1 });
    expect(await reserve(ownerId, 4)).toBe(true);
    expect(await operationsOf(principal)).toEqual({ owner: 5, service: 5 });

    // Three short of the owner's cap, four do not fit, and the rollback leaves both buckets.
    await setOperations(`tasks:${principal}`, DAILY_OPERATIONS.owner - 3);
    expect(await reserve(ownerId, 4)).toBe(false);
    expect(await operationsOf(principal)).toEqual({ owner: DAILY_OPERATIONS.owner - 3, service: 5 });
    // Three fill it exactly, and then not even one fits.
    expect(await reserve(ownerId, 3)).toBe(true);
    expect(await operationsOf(principal)).toEqual({ owner: DAILY_OPERATIONS.owner, service: 8 });
    expect(await reserve(ownerId)).toBe(false);
    expect(await operationsOf(principal)).toEqual({ owner: DAILY_OPERATIONS.owner, service: 8 });

    // The service's cap refuses another owner the same way, without opening that owner's bucket.
    const other = owner();
    const { principal: otherPrincipal } = admissionLimits(other);
    await setOperations("tasks", DAILY_OPERATIONS.service - 2);
    expect(await reserve(other, 3)).toBe(false);
    expect(await operationsOf(otherPrincipal)).toEqual({
      owner: 0,
      service: DAILY_OPERATIONS.service - 2,
    });
    expect(await reserve(other, 2)).toBe(true);
    expect(await operationsOf(otherPrincipal)).toEqual({ owner: 2, service: DAILY_OPERATIONS.service });
    expect(await slots()).toEqual([]);
  });

  it("charges a single operation exactly as the claim did before claims could charge several", async () => {
    // Every claim ran this statement before a read group could charge one operation per read.
    const single = `WITH period AS (SELECT date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS start)
      INSERT INTO chat_request_budgets AS b (bucket,window_start,requests)
      SELECT name, period.start, 1 FROM period CROSS JOIN (VALUES ('tasks'),('tasks:'||$1)) AS buckets(name)
      ON CONFLICT (bucket,window_start) DO UPDATE SET requests=b.requests+1
      WHERE b.requests < CASE WHEN b.bucket='tasks' THEN $2::integer ELSE $3::integer END`;
    const ownerId = owner();
    const { principal } = admissionLimits(ownerId);
    const { owner: own, service } = DAILY_OPERATIONS;
    const states: [number | null, number | null][] = [
      [null, null],
      [0, 0],
      [own - 1, service - 1],
      [own, 0],
      [own + 1, null],
      [null, service],
      [0, service + 1],
    ];
    // Both run to completion inside a transaction that is rolled back, so each sees the same state.
    const trial = (charge: (client: PoolClient) => Promise<boolean>) =>
      inTransaction(async (client) => {
        const admitted = await charge(client);
        const { rows } = await client.query(
          `SELECT bucket, requests FROM ${budgets} ORDER BY bucket`,
        );
        return { admitted, rows };
      }, "ROLLBACK");
    for (const [ownRequests, serviceRequests] of states) {
      await pool.current!.query(`TRUNCATE ${budgets}`);
      if (ownRequests !== null) await setOperations(`tasks:${principal}`, ownRequests);
      if (serviceRequests !== null) await setOperations("tasks", serviceRequests);
      const before = await trial(
        async (client) =>
          (await client.query(single, [principal, service, own])).rowCount === 2,
      );
      const after = await trial((client) => reserveDailyOperation(db(client), ownerId, 1));
      expect(after, JSON.stringify([ownRequests, serviceRequests])).toEqual(before);
      expect(after.admitted).toBe(
        (ownRequests ?? 0) < own && (serviceRequests ?? 0) < service,
      );
    }
  });

  it("refuses at the day, then the hour, with claimChatAdmission's reason, reset, retry window and quota", async () => {
    const ownerId = owner();
    const limits = admissionLimits(ownerId);
    await setHourly(limits.principal, limits.hourlyLimit);
    const hourly = expectRejection(await charge(ownerId), "hourly", 3600);
    const legacyHourly = expectRejection(await claimChatAdmission(limits), "hourly", 3600);
    expect(hourly.resetAt).toBe(legacyHourly.resetAt);
    expect(hourly.quota).toEqual(legacyHourly.quota);
    expect(hourly.quota).toEqual((await getInferenceQuota(ownerId)).account);
    expect(hourly.quota).toMatchObject({ used: 30, remaining: 0 });

    vi.stubEnv("CHAT_DAILY_REQUEST_LIMIT", "5");
    await setDaily(5);
    const daily = expectRejection(await charge(ownerId), "daily", 86400);
    const legacyDaily = expectRejection(
      await claimChatAdmission(admissionLimits(ownerId)),
      "daily",
      86400,
    );
    expect(daily.resetAt).toBe(legacyDaily.resetAt);
    const today = new Date();
    expect(daily.resetAt).toBe(
      new Date(
        Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1),
      ).toISOString(),
    );
    // Another account, under its hourly allowance, is refused for the day as well.
    expectRejection(await charge(owner()), "daily", 86400);
    expect(await budgetsOf(limits.principal)).toEqual({ hourly: 30, daily: 5 });
    expect(await slots()).toEqual([]);
  });

  it("admits a charge exactly when claim_chat_admission's budget checks would, and reads the same state", async () => {
    const principal = admissionLimits(owner()).principal;
    // One interactive and one task slot of the principal's, three of another principal's, one
    // expired slot of the principal's, and budgets of 7 requests today and 4 this hour.
    await pool.current!.query(
      `INSERT INTO ${admissions}(token, principal, expires_at, slot_kind)
       SELECT gen_random_uuid(), s.p, now() + interval '1 minute' * s.n, s.k
       FROM (VALUES ($1::text, 1, 'interactive'), ($1::text, 2, 'task'), ('parity-other', 3, 'interactive'),
         ('parity-other', 4, 'task'), ('parity-other', 5, 'interactive')) AS s(p, n, k)`,
      [principal],
    );
    await pool.current!.query(
      `INSERT INTO ${admissions}(token, principal, expires_at) VALUES (gen_random_uuid(), $1, now() - interval '1 second')`,
      [principal],
    );
    await setDaily(7);
    await setHourly(principal, 4);

    let admittedCount = 0;
    for (const hourlyLimit of [4, 5])
      for (const globalDailyLimit of [7, 8]) {
        // Concurrency limits high enough that only the budgets can refuse the interactive claim.
        const limits = { principal, hourlyLimit, globalDailyLimit, concurrency: 100, globalConcurrency: 100 };
        const legacy = await inTransaction(async (client) =>
          (
            await client.query<AdmissionState & { admitted: boolean }>(
              `SELECT admitted, active, own, daily, hourly, db_now AS "dbNow",
                 hour_resets_at AS "hourResetsAt", day_resets_at AS "dayResetsAt",
                 own_slot_frees_at AS "ownSlotFreesAt", any_slot_frees_at AS "anySlotFreesAt"
               FROM claim_chat_admission($1, $2, $3, $4, $5, $6)`,
              [principal, randomUUID(), hourlyLimit, 100, globalDailyLimit, 100],
            )
          ).rows[0]!,
        "ROLLBACK");
        const task = await inTransaction(async (client) => {
          const { rows } = await client.query<{
            admitted: boolean; own: number; daily: number; hourly: number;
            dbNow: number; hourResetsAt: number; dayResetsAt: number;
          }>(
            `SELECT admitted, own, daily, hourly, db_now AS "dbNow",
               hour_resets_at AS "hourResetsAt", day_resets_at AS "dayResetsAt"
             FROM charge_chat_request($1, $2, $3)`,
            [principal, hourlyLimit, globalDailyLimit],
          );
          expect(rows).toHaveLength(1);
          const { rows: after } = await client.query(
            `SELECT (SELECT count(*)::integer FROM ${admissions}) AS slots,
               (SELECT requests FROM ${budgets} WHERE bucket = $1 AND window_start = date_trunc('hour', now())) AS hourly,
               (SELECT requests FROM ${budgets}
                WHERE bucket = 'global' AND window_start = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS daily`,
            [principal],
          );
          return { ...rows[0]!, after: after[0] };
        }, "ROLLBACK");

        const { admitted: legacyAdmitted, ...legacyState } = legacy;
        expect(legacyState).toMatchObject({ own: 2, daily: 7, hourly: 4 });
        expect(task).toMatchObject({
          own: legacyState.own,
          daily: legacyState.daily,
          hourly: legacyState.hourly,
          hourResetsAt: legacyState.hourResetsAt,
          dayResetsAt: legacyState.dayResetsAt,
        });
        expect(task.admitted, JSON.stringify(limits)).toBe(legacyAdmitted);
        expect(task.admitted).toBe(chargeRejection(task, limits) === null);
        expect(chargeRejection(task, limits)).toEqual(admissionRejection(legacyState, limits));
        // A charge moves both budgets and never adds or prunes a slot.
        expect(task.after).toEqual(
          task.admitted ? { slots: 6, hourly: 5, daily: 8 } : { slots: 6, hourly: 4, daily: 7 },
        );
        if (task.admitted) admittedCount++;
      }
    // Only the grid's last corner is under both budgets.
    expect(admittedCount).toBe(1);
    expect(await budgetsOf(principal)).toEqual({ hourly: 4, daily: 7 });
  });

  it("shares one hourly allowance between racing task charges and interactive claims", async () => {
    const ownerId = owner();
    const limits = admissionLimits(ownerId);
    await setHourly(limits.principal, limits.hourlyLimit - 3);
    const results = await Promise.all([
      charge(ownerId),
      charge(ownerId),
      charge(ownerId),
      claimChatAdmission(limits),
      claimChatAdmission(limits),
    ]);
    expect(results.filter((result) => !("retryAfter" in result))).toHaveLength(3);
    for (const result of results)
      if ("retryAfter" in result) expectRejection(result, "hourly", 3600);
    expect(await budgetsOf(limits.principal)).toEqual({ hourly: 30, daily: 3 });
    for (const result of results) if ("release" in result) await result.release();
    expect(await slots()).toEqual([]);
  });

  it("holds the admission lock until the accepting transaction ends, then decides on what it committed", async () => {
    const ownerId = owner();
    const limits = admissionLimits(ownerId);
    for (const finish of ["ROLLBACK", "COMMIT"] as const) {
      await setHourly(limits.principal, limits.hourlyLimit - 1);
      const holder = await pool.current!.connect();
      const waiter = await pool.current!.connect();
      try {
        await holder.query("BEGIN");
        expect(chargedQuota(await chargeTaskRequest(db(holder), ownerId))).toMatchObject({
          used: 30,
          remaining: 0,
        });
        const holderPid = await backendPid(holder);
        // A second acceptance (outside any transaction) and an interactive claim both wait.
        const pendingCharge = chargeTaskRequest(db(waiter), ownerId);
        const pendingClaim = claimChatAdmission(limits);
        await waitForBlocked(holderPid, 2);
        await holder.query(finish);
        const [charged, claimed] = await Promise.all([pendingCharge, pendingClaim]);
        if (finish === "ROLLBACK") {
          // The rolled-back charge freed the hour's last request for exactly one of them.
          const outcomes = [charged, claimed];
          expect(outcomes.filter((result) => !("retryAfter" in result))).toHaveLength(1);
          for (const result of outcomes)
            if ("retryAfter" in result) expectRejection(result, "hourly", 3600);
          if ("release" in claimed) await claimed.release();
        } else {
          expectRejection(charged, "hourly", 3600);
          expectRejection(claimed, "hourly", 3600);
        }
        expect(await budgetsOf(limits.principal)).toMatchObject({ hourly: 30 });
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        holder.release();
        waiter.release();
      }
    }
    expect(await slots()).toEqual([]);
  });

  it("takes a task slot without charging and leaves the account its other slot for interactive requests", async () => {
    const ownerId = owner();
    const limits = admissionLimits(ownerId);
    const task = randomUUID();
    expect(await claim(ownerId, task, 60)).toBe(true);
    // The account's task cap is one of its two slots.
    expect(await claim(ownerId)).toBe(false);
    const [slot, ...rest] = await slots();
    expect(rest).toEqual([]);
    expect(slot).toMatchObject({ token: task, principal: limits.principal, kind: "task" });
    expect(slot!.secondsLeft).toBeGreaterThan(55);
    expect(slot!.secondsLeft).toBeLessThanOrEqual(60);
    expect(await budgetsOf(limits.principal)).toEqual({ hourly: 0, daily: 0 });
    expect((await getInferenceQuota(ownerId)).account).toMatchObject({
      used: 0,
      concurrency: { limit: 2, inUse: 1 },
    });

    // An interactive request takes the other slot; the task's counts toward the account's two.
    const chat = await interactive(ownerId);
    expectRejection(await claimChatAdmission(limits), "busy", 30);
    await release(task);

    // With both slots interactive, a task waits for one of them.
    const second = await interactive(ownerId);
    expect(await claim(ownerId)).toBe(false);
    await chat.release();
    expect(await claim(ownerId, task)).toBe(true);
    await second.release();
    await release(task);
    expect(await slots()).toEqual([]);
    // Only the two interactive requests were charged.
    expect(await budgetsOf(limits.principal)).toEqual({ hourly: 2, daily: 2 });
  });

  it("renews a held token instead of counting it twice, and never claims or frees another slot's token", async () => {
    const ownerId = owner();
    const other = owner();
    const { principal } = admissionLimits(ownerId);
    const task = randomUUID();
    expect(await claim(ownerId, task, 30)).toBe(true);
    // A renewal is admitted although the account's task cap is reached, and moves the expiry.
    expect(await claim(ownerId, task, 120)).toBe(true);
    expect(await slots()).toEqual([
      expect.objectContaining({ token: task, principal, kind: "task", secondsLeft: expect.any(Number) }),
    ]);
    expect((await slots())[0]!.secondsLeft).toBeGreaterThan(115);
    expect(await claim(ownerId, task, 10)).toBe(true);
    expect((await slots())[0]!.secondsLeft).toBeLessThanOrEqual(10);

    // Another account can neither take nor renew it.
    expect(await claim(other, task, 600)).toBe(false);
    expect(await slots()).toEqual([expect.objectContaining({ token: task, principal })]);
    expect((await slots())[0]!.secondsLeft).toBeLessThanOrEqual(10);

    // With both of the account's slots in use, its task slot still renews and a new one waits.
    const chat = randomUUID();
    await pool.current!.query(
      `INSERT INTO ${admissions}(token, principal, expires_at) VALUES ($1, $2, now() + interval '1 minute')`,
      [chat, principal],
    );
    expect(await claim(ownerId, task, 60)).toBe(true);
    expect(await claim(ownerId)).toBe(false);
    // An interactive slot's token is not a task's to claim or release.
    expect(await claim(ownerId, chat, 60)).toBe(false);
    await release(chat);
    expect((await slots()).map((row) => [row.token, row.kind]).sort()).toEqual(
      [[chat, "interactive"], [task, "task"]].sort(),
    );

    // Releases are idempotent and touch only their own token.
    await release(task);
    await release(task);
    await release(randomUUID());
    expect((await slots()).map((row) => row.token)).toEqual([chat]);
    expect(await budgetsOf(principal)).toEqual({ hourly: 0, daily: 0 });
    expect(await budgetsOf(admissionLimits(other).principal)).toEqual({ hourly: 0, daily: 0 });
  });

  it("expires an abandoned slot: its token must find room again, and its late release spares the new holder", async () => {
    const ownerId = owner();
    const old = randomUUID();
    const next = randomUUID();
    expect(await claim(ownerId, old)).toBe(true);
    await expire(old);
    expect((await getInferenceQuota(ownerId)).account.concurrency.inUse).toBe(0);
    expect(await claim(ownerId, next)).toBe(true);
    expect((await slots()).map((row) => row.token)).toEqual([next]);
    // The lapsed token is a new claim now, and the account's task slot is taken.
    expect(await claim(ownerId, old)).toBe(false);
    await release(old);
    expect((await slots()).map((row) => row.token)).toEqual([next]);

    // Interactive claims prune lapsed task slots, as they prune their own.
    await expire(next);
    const chat = await interactive(ownerId);
    expect((await slots()).map((row) => row.kind)).toEqual(["interactive"]);
    await chat.release();
    await release(next);
    expect(await slots()).toEqual([]);
  });

  it("keeps half the service's slots for interactive requests and fills only idle capacity", async () => {
    vi.stubEnv("CHAT_CONCURRENCY_LIMIT", "4");
    expect(taskSlotLimits(admissionLimits(owner()))).toEqual({
      taskConcurrency: 1,
      globalTaskConcurrency: 2,
    });
    const [a, b, c] = [owner(), owner(), owner()];
    const [ta, tb, tc] = [randomUUID(), randomUUID(), randomUUID()];
    expect(await claim(a, ta)).toBe(true);
    expect(await claim(b, tb)).toBe(true);
    // Two of four slots are free, but tasks hold their half.
    expect(await claim(c, tc)).toBe(false);
    const chats = [await interactive(owner()), await interactive(owner())];
    expectRejection(await claimChatAdmission(admissionLimits(owner())), "busy", 30);

    await release(ta);
    await release(tb);
    chats.push(await interactive(owner()));
    // A task takes the one slot three interactive requests leave, and the next task waits.
    expect(await claim(c, tc)).toBe(true);
    expect(await claim(a, ta)).toBe(false);
    expectRejection(await claimChatAdmission(admissionLimits(owner())), "busy", 30);
    for (const chat of chats) await chat.release();
    await release(tc);
    expect(await slots()).toEqual([]);
  });

  it("runs a task on an idle service when every limit is one slot, and waits while that slot is busy", async () => {
    vi.stubEnv("CHAT_CONCURRENCY_LIMIT", "1");
    const ownerId = owner();
    expect(taskSlotLimits(admissionLimits(ownerId))).toEqual({
      taskConcurrency: 1,
      globalTaskConcurrency: 1,
    });
    const task = randomUUID();
    expect(await claim(ownerId, task)).toBe(true);
    expectRejection(await claimChatAdmission(admissionLimits(owner())), "busy", 30);
    await release(task);
    const chat = await interactive(owner());
    expect(await claim(ownerId, task)).toBe(false);
    await chat.release();
    expect(await claim(ownerId, task)).toBe(true);
    await release(task);

    // A principal limited to one slot: its task runs only while it has no interactive request.
    const { principal } = admissionLimits(ownerId);
    const claimOne = async (token: string) =>
      (
        await pool.current!.query<{ admitted: boolean }>(
          "SELECT admitted FROM claim_chat_slot($1, $2, 60, 1, 8, 1, 4)",
          [principal, token],
        )
      ).rows[0]!.admitted;
    expect(await claimOne(task)).toBe(true);
    await release(task);
    await pool.current!.query(
      `INSERT INTO ${admissions}(token, principal, expires_at) VALUES (gen_random_uuid(), $1, now() + interval '1 minute')`,
      [principal],
    );
    expect(await claimOne(task)).toBe(false);
    // The other owner's successful interactive chat above used the one global charge.
    expect(await budgetsOf(principal)).toEqual({ hourly: 0, daily: 1 });
  });

  it("admits exactly the capacity when claims race", async () => {
    // Six attempts of one account race for its one task slot.
    const ownerId = owner();
    const own = await Promise.all(Array.from({ length: 6 }, () => claim(ownerId)));
    expect(own.filter(Boolean)).toHaveLength(1);

    // Six accounts race for the service's three task slots.
    await pool.current!.query(`TRUNCATE ${admissions}`);
    vi.stubEnv("CHAT_CONCURRENCY_LIMIT", "6");
    const owners = Array.from({ length: 6 }, owner);
    const service = await Promise.all(owners.map((ownerOf) => claim(ownerOf)));
    expect(service.filter(Boolean)).toHaveLength(3);
    expect((await slots()).filter((row) => row.kind === "task")).toHaveLength(3);

    // The same new token claimed four times at once is one slot, held by all four calls.
    await pool.current!.query(`TRUNCATE ${admissions}`);
    const shared = randomUUID();
    expect(await Promise.all(Array.from({ length: 4 }, () => claim(ownerId, shared)))).toEqual([
      true, true, true, true,
    ]);
    expect((await slots()).map((row) => row.token)).toEqual([shared]);
    expect(await budgetsOf(admissionLimits(ownerId).principal)).toEqual({ hourly: 0, daily: 0 });
  });

  it("never lets racing tasks and interactive requests together exceed the service's slots", async () => {
    vi.stubEnv("CHAT_CONCURRENCY_LIMIT", "4");
    const tasks = Array.from({ length: 4 }, () => ({ ownerId: owner(), token: randomUUID() }));
    const chats = Array.from({ length: 4 }, () => admissionLimits(owner()));
    const [taskResults, chatResults] = await Promise.all([
      Promise.all(tasks.map((task) => claim(task.ownerId, task.token))),
      Promise.all(chats.map((limits) => claimChatAdmission(limits))),
    ]);
    const tasksAdmitted = taskResults.filter(Boolean).length;
    const chatsAdmitted = chatResults.filter((result) => "release" in result).length;
    expect(tasksAdmitted).toBeLessThanOrEqual(2);
    // Every refused interactive request found all four slots in use, so exactly four are held.
    expect(tasksAdmitted + chatsAdmitted).toBe(4);
    for (const result of chatResults)
      if ("retryAfter" in result) expectRejection(result, "busy", 30);
    expect(await slots()).toHaveLength(4);
    for (const result of chatResults) if ("release" in result) await result.release();
    for (const task of tasks) await release(task.token);
    expect(await slots()).toEqual([]);
  });

  it("refuses to decide in a transaction whose snapshot predates the lock, and bounds slot lifetimes", async () => {
    const ownerId = owner();
    const decisions = [
      (client: PoolClient) => chargeTaskRequest(db(client), ownerId),
      (client: PoolClient) => claimTaskSlot(db(client), ownerId, randomUUID(), 60),
    ];
    for (const decide of decisions) {
      const client = await pool.current!.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await expect(decide(client)).rejects.toMatchObject({ code: "25000" });
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    }
    for (const ttl of [0, 901])
      await expect(
        pool.current!.query("SELECT * FROM claim_chat_slot($1, $2, $3, 2, 8, 1, 4)", [
          admissionLimits(ownerId).principal,
          randomUUID(),
          ttl,
        ]),
      ).rejects.toMatchObject({ code: "22023" });
    expect(await slots()).toEqual([]);
    expect(await budgetsOf(admissionLimits(ownerId).principal)).toEqual({ hourly: 0, daily: 0 });
  });
});
