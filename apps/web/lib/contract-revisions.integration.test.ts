import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { runMigrations } from "../db/migrations.js";
import { isTestDatabasePremigrated, resolveTestDatabaseUrl } from "./test-database-url";
import { createAccountExport } from "./account-export";
import { json, unzip } from "./test-unzip";
import { EarlierDraftNotFoundError, ProjectNotFoundError } from "./errors";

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
  createAnalysisForContract,
  createContractForUser,
  createProjectForUser,
  deleteAccountForUser,
  deleteContractForUser,
  getAccountExportForUser,
  getContractByIdForUser,
  getContractWithLatestAnalysisForUser,
  MAX_REVISED_BY,
  setContractPartyForUser,
} from "./server-db";

// db/test-integration.sh sets this and runs vitest directly, outside turbo's env filtering.
// eslint-disable-next-line turbo/no-undeclared-env-vars
if (process.env.REQUIRE_DB_TESTS === "1" && !connectionString)
  throw new Error(
    "REQUIRE_DB_TESTS=1 but SIGNLOOP_TEST_DATABASE_URL is unset; refusing to skip the database suite",
  );

describe.skipIf(!connectionString)("contract revision links database integration", () => {
  beforeAll(async () => {
    const resolvedConnectionString = resolveTestDatabaseUrl(connectionString);
    pool.current = new Pool({ connectionString: resolvedConnectionString, max: 8 });
    if (!isTestDatabasePremigrated()) {
      const client = await pool.current.connect();
      try {
        await runMigrations(client);
        await runMigrations(client);
      } finally {
        client.release();
      }
    }
    vi.stubEnv("SKIP_SCHEMA_BOOTSTRAP", "1");
  });
  afterAll(async () => {
    await pool.current?.end();
    vi.unstubAllEnvs();
  });

  /** A fresh signed-in owner, as identity provisioning creates one. */
  async function owner() {
    const userId = `revisions-owner-${randomUUID()}`;
    await pool.current!.query("INSERT INTO application_users(id) VALUES ($1)", [userId]);
    return userId;
  }

  async function storedRevisionOf(contractId: string) {
    const { rows } = await pool.current!.query<{ revision_of: string | null; title: string }>(
      "SELECT revision_of, title FROM contracts WHERE id = $1",
      [contractId],
    );
    return rows[0] ?? null;
  }

  async function contractCount(userId: string) {
    const { rows } = await pool.current!.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM contracts WHERE user_id = $1",
      [userId],
    );
    return rows[0]!.count;
  }

  /**
   * Runs `work` while a BEFORE INSERT trigger deletes the row a contract titled `marker` would
   * reference, so the insert's foreign-key check fails as it would if that row were deleted
   * between the check and the insert. Only rows with that title are touched.
   */
  async function withDeletionRace<T>(
    marker: string,
    deleteSql: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const suffix = randomUUID().replaceAll("-", "");
    const fn = `revision_race_${suffix}`;
    await pool.current!.query(
      `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         ${deleteSql};
         RETURN NEW;
       END $$`,
    );
    await pool.current!.query(
      `CREATE TRIGGER ${fn} BEFORE INSERT ON contracts FOR EACH ROW
       WHEN (NEW.title = '${marker}') EXECUTE FUNCTION ${fn}()`,
    );
    try {
      return await work();
    } finally {
      await pool.current!.query(`DROP TRIGGER ${fn} ON contracts`);
      await pool.current!.query(`DROP FUNCTION ${fn}()`);
    }
  }

  it("records migration 026 and applies it to a schema as 025 leaves it, without touching existing rows", async () => {
    const { rows } = await pool.current!.query(
      "SELECT filename FROM schema_migrations WHERE filename = '026_contract_revision_of.sql'",
    );
    expect(rows).toHaveLength(1);
    const { rows: columns } = await pool.current!.query(
      `SELECT is_nullable, data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'revision_of'`,
    );
    expect(columns).toEqual([{ is_nullable: "YES", data_type: "uuid" }]);

    const migration = await readFile(
      new URL("../db/migrations/026_contract_revision_of.sql", import.meta.url),
      "utf8",
    );
    const client = await pool.current!.connect();
    const schema = `revisions_migration_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query(
        "CREATE TABLE contracts (id uuid PRIMARY KEY, user_id text NOT NULL, title text NOT NULL)",
      );
      const earlier = randomUUID();
      const later = randomUUID();
      await client.query("INSERT INTO contracts VALUES ($1, 'existing-owner', 'Existing')", [earlier]);

      await client.query(migration);

      expect((await client.query("SELECT * FROM contracts")).rows).toEqual([
        { id: earlier, user_id: "existing-owner", title: "Existing", revision_of: null },
      ]);
      await client.query(
        "INSERT INTO contracts VALUES ($1, 'existing-owner', 'Revised', $2)",
        [later, earlier],
      );
      await client.query("SAVEPOINT self_link");
      await expect(
        client.query("UPDATE contracts SET revision_of = id WHERE id = $1", [earlier]),
      ).rejects.toMatchObject({ code: "23514", constraint: "contracts_revision_of_not_self" });
      await client.query("ROLLBACK TO SAVEPOINT self_link");
      await client.query("DELETE FROM contracts WHERE id = $1", [earlier]);
      expect((await client.query("SELECT * FROM contracts")).rows).toEqual([
        { id: later, user_id: "existing-owner", title: "Revised", revision_of: null },
      ]);
      const { rows: indexes } = await client.query(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'contracts_revision_of_idx'",
        [schema],
      );
      expect(indexes[0]?.indexdef).toMatch(/WHERE \(revision_of IS NOT NULL\)/);
    } finally {
      // Also removes the private schema and its fixtures.
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("refuses a contract that revises itself and clears the link when the earlier draft is deleted", async () => {
    const userId = await owner();
    const earlier = await createContractForUser({ userId, title: "Lease" });
    const later = await createContractForUser({ userId, title: "Lease v2", revisionOf: earlier.id });

    await expect(
      pool.current!.query("UPDATE contracts SET revision_of = id WHERE id = $1", [later.id]),
    ).rejects.toMatchObject({ code: "23514" });

    expect(await deleteContractForUser({ userId, contractId: earlier.id })).toEqual({ deleted: true });
    expect(await storedRevisionOf(later.id)).toEqual({ revision_of: null, title: "Lease v2" });
    const detail = await getContractByIdForUser(userId, later.id);
    expect(detail).toMatchObject({ id: later.id, title: "Lease v2", revisionOf: null, revisedBy: [] });
  });

  it("creates a revised draft linked to the owner's earlier draft, in the caller's project", async () => {
    const userId = await owner();
    const project = await createProjectForUser({ userId, title: "Office" });
    const earlier = await createContractForUser({ userId, title: "Lease", projectId: project.id });

    const later = await createContractForUser({ userId, title: "Lease v2", revisionOf: earlier.id });
    expect(later).toMatchObject({
      userId,
      title: "Lease v2",
      status: "DRAFT",
      projectId: null,
      revisionOf: { id: earlier.id, title: "Lease" },
    });
    expect(await storedRevisionOf(later.id)).toEqual({ revision_of: earlier.id, title: "Lease v2" });

    const inProject = await createContractForUser({
      userId,
      title: "Lease v3",
      projectId: project.id,
      revisionOf: earlier.id.toUpperCase(),
    });
    expect(inProject).toMatchObject({ projectId: project.id, revisionOf: { id: earlier.id, title: "Lease" } });

    const plain = await createContractForUser({ userId, title: "Unlinked" });
    expect(plain.revisionOf).toBeNull();
    expect(await storedRevisionOf(plain.id)).toEqual({ revision_of: null, title: "Unlinked" });
  });

  it("starts a revised draft with no confirmed party, offering the earlier draft's party only as a hint", async () => {
    const userId = await owner();
    const earlier = await createContractForUser({ userId, title: "Lease" });
    await createAnalysisForContract({
      userId,
      contractId: earlier.id,
      expectedRevision: (await getContractWithLatestAnalysisForUser(userId, earlier.id))!.revision,
      riskBadge: "LOW",
      resultJson: { risk_badge: "LOW", parties: ["Example Studio Ltd", "Client Co"] },
      llmProvider: "test",
      llmModel: "test",
    });
    expect(
      await setContractPartyForUser({ userId, contractId: earlier.id, party: "Client Co" }),
    ).toMatchObject({ status: "saved", confirmedParty: "Client Co" });

    const later = await createContractForUser({ userId, title: "Lease v2", revisionOf: earlier.id });
    const { rows } = await pool.current!.query(
      "SELECT confirmed_party, party_confirmed_at FROM contracts WHERE id = $1",
      [later.id],
    );
    expect(rows).toEqual([{ confirmed_party: null, party_confirmed_at: null }]);
    expect(await getContractByIdForUser(userId, later.id)).toMatchObject({
      confirmedParty: null,
      partyConfirmedAt: null,
      revisionOf: { id: earlier.id, title: "Lease", confirmedParty: "Client Co" },
    });
    // The earlier draft's party still has to be confirmed on this draft's own analysis.
    expect(
      await setContractPartyForUser({ userId, contractId: later.id, party: "Client Co" }),
    ).toEqual({ status: "not_listed" });

    // Another user never sees the hint, and an earlier draft without a party gives null.
    expect(await getContractByIdForUser(await owner(), later.id)).toBeNull();
    const plain = await createContractForUser({ userId, title: "Other" });
    const revisedPlain = await createContractForUser({ userId, title: "Other v2", revisionOf: plain.id });
    expect((await getContractByIdForUser(userId, revisedPlain.id))?.revisionOf).toEqual({
      id: plain.id,
      title: "Other",
      confirmedParty: null,
    });
  });

  it("refuses another user's, a missing and a deleted earlier draft alike, creating nothing", async () => {
    const userId = await owner();
    const intruder = await owner();
    const theirs = await createContractForUser({ userId: intruder, title: "Not yours" });
    const deleted = await createContractForUser({ userId, title: "Deleted" });
    await deleteContractForUser({ userId, contractId: deleted.id });
    const before = await contractCount(userId);

    for (const revisionOf of [theirs.id, randomUUID(), deleted.id]) {
      await expect(
        createContractForUser({ userId, title: "Revised", revisionOf }),
      ).rejects.toBeInstanceOf(EarlierDraftNotFoundError);
    }
    expect(await contractCount(userId)).toBe(before);
    expect(await contractCount(intruder)).toBe(1);
  });

  it("gives not-found, not a server error, when the project or earlier draft goes between check and insert", async () => {
    const userId = await owner();

    const project = await createProjectForUser({ userId, title: "Doomed" });
    const projectMarker = `race-project-${randomUUID()}`;
    await withDeletionRace(projectMarker, "DELETE FROM projects WHERE id = NEW.project_id", async () => {
      await expect(
        createContractForUser({ userId, title: projectMarker, projectId: project.id }),
      ).rejects.toBeInstanceOf(ProjectNotFoundError);
    });

    const earlier = await createContractForUser({ userId, title: "Doomed draft" });
    const draftMarker = `race-draft-${randomUUID()}`;
    await withDeletionRace(draftMarker, "DELETE FROM contracts WHERE id = NEW.revision_of", async () => {
      await expect(
        createContractForUser({ userId, title: draftMarker, revisionOf: earlier.id }),
      ).rejects.toBeInstanceOf(EarlierDraftNotFoundError);
    });

    const { rows } = await pool.current!.query(
      "SELECT title FROM contracts WHERE user_id = $1 AND title LIKE 'race-%'",
      [userId],
    );
    expect(rows).toEqual([]);
  });

  it("locks the owner before the earlier draft, in account deletion's order, so the two can't deadlock", async () => {
    const userId = await owner();
    const earlier = await createContractForUser({ userId, title: "Lease" });
    const marker = `lock-order-${randomUUID()}`;
    const deletion = await pool.current!.connect();
    try {
      // Account deletion's first step: lock the owner.
      await deletion.query("BEGIN");
      await deletion.query("SELECT id FROM application_users WHERE id = $1 FOR UPDATE", [userId]);

      const creating = createContractForUser({ userId, title: marker, revisionOf: earlier.id }).then(
        (created) => ({ created }),
        (error: unknown) => ({ error }),
      );
      // Wait until the creation is blocked on a lock, which can only be the owner's.
      await expect
        .poll(
          async () =>
            (
              await pool.current!.query(
                `SELECT count(*)::integer AS count FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%revision_of%' AND query NOT LIKE '%pg_stat_activity%'`,
              )
            ).rows[0]!.count,
          { timeout: 5000, interval: 20 },
        )
        .toBe(1);

      // Deletion's next step touches the owner's contracts: the earlier draft is not locked yet.
      await deletion.query("SELECT id FROM contracts WHERE id = $1 FOR UPDATE NOWAIT", [earlier.id]);
      await deletion.query("DELETE FROM contracts WHERE user_id = $1", [userId]);
      await deletion.query("COMMIT");

      const result = await creating;
      expect(result).toEqual({ error: expect.any(EarlierDraftNotFoundError) });
      expect(await contractCount(userId)).toBe(0);
    } finally {
      await deletion.query("ROLLBACK").catch(() => {});
      deletion.release();
    }
  });

  it("locks the destination project before the earlier draft, in project deletion's order, so the two can't deadlock", async () => {
    const userId = await owner();
    const project = await createProjectForUser({ userId, title: "Lease project" });
    const earlier = await createContractForUser({
      userId,
      projectId: project.id,
      title: "Lease",
    });
    const marker = `project-lock-order-${randomUUID()}`;
    const deletion = await pool.current!.connect();
    try {
      // Project deletion's first step: lock the project.
      await deletion.query("BEGIN");
      await deletion.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [project.id]);

      const creating = createContractForUser({
        userId,
        projectId: project.id,
        title: marker,
        revisionOf: earlier.id,
      }).then(
        (created) => ({ created }),
        (error: unknown) => ({ error }),
      );
      await expect
        .poll(
          async () =>
            (
              await pool.current!.query(
                `SELECT count(*)::integer AS count FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%project_lock%' AND query NOT LIKE '%pg_stat_activity%'`,
              )
            ).rows[0]!.count,
          { timeout: 5000, interval: 20 },
        )
        .toBe(1);

      // Project deletion cascades to the earlier contract: it must not be locked yet.
      await deletion.query("SELECT id FROM contracts WHERE id = $1 FOR UPDATE NOWAIT", [earlier.id]);
      await deletion.query("DELETE FROM projects WHERE id = $1 AND user_id = $2", [project.id, userId]);
      await deletion.query("COMMIT");

      const result = await creating;
      expect(result).toEqual({ error: expect.any(ProjectNotFoundError) });
      expect(await contractCount(userId)).toBe(0);
    } finally {
      await deletion.query("ROLLBACK").catch(() => {});
      deletion.release();
    }
  });

  it("shows the owner the earlier draft and the later drafts, oldest first, capped, and nothing of another user's", async () => {
    const userId = await owner();
    const intruder = await owner();
    const earlier = await createContractForUser({ userId, title: "Lease" });
    const revisions = [];
    for (let index = 1; index <= MAX_REVISED_BY + 1; index++) {
      revisions.push(
        await createContractForUser({ userId, title: `Lease v${index + 1}`, revisionOf: earlier.id }),
      );
    }
    // A link across owners can't be made through the API; force one to prove reads stay scoped.
    const foreign = await createContractForUser({ userId: intruder, title: "Intruder draft" });
    await pool.current!.query("UPDATE contracts SET revision_of = $1 WHERE id = $2", [earlier.id, foreign.id]);

    const detail = await getContractByIdForUser(userId, earlier.id);
    expect(detail?.revisionOf).toBeNull();
    expect(detail?.revisedBy).toHaveLength(MAX_REVISED_BY);
    expect(detail?.revisedBy.map(({ id, title }) => ({ id, title }))).toEqual(
      revisions.slice(0, MAX_REVISED_BY).map(({ id, title }) => ({ id, title })),
    );
    expect(detail?.revisedBy[0]?.createdAt).toEqual(revisions[0]!.createdAt);
    expect(JSON.stringify(detail)).not.toContain("Intruder draft");

    const later = await getContractByIdForUser(userId, revisions[0]!.id);
    expect(later).toMatchObject({ revisionOf: { id: earlier.id, title: "Lease" }, revisedBy: [] });

    // The intruder sees neither the owner's contract nor its title through their own.
    expect(await getContractByIdForUser(intruder, earlier.id)).toBeNull();
    const theirs = await getContractByIdForUser(intruder, foreign.id);
    expect(theirs?.revisionOf).toBeNull();
    expect(JSON.stringify(theirs)).not.toContain("Lease");
  });

  it("exports each contract's earlier draft id and deletes an account with linked contracts", async () => {
    const userId = await owner();
    const kept = await owner();
    const earlier = await createContractForUser({ userId, title: "Lease" });
    const later = await createContractForUser({ userId, title: "Lease v2", revisionOf: earlier.id });
    const keptEarlier = await createContractForUser({ userId: kept, title: "Kept" });
    const keptLater = await createContractForUser({ userId: kept, title: "Kept v2", revisionOf: keptEarlier.id });

    const data = await getAccountExportForUser(userId);
    expect(data.contracts.map(({ id, revisionOf }) => ({ id, revisionOf }))).toEqual([
      { id: earlier.id, revisionOf: null },
      { id: later.id, revisionOf: earlier.id },
    ]);
    const entries = await unzip(createAccountExport({ userId, data, exportedAt: new Date() }));
    const contracts = json(entries, "signloop-export/contracts.json") as Array<{ id: string; revisionOf: string | null }>;
    expect(contracts.map(({ id, revisionOf }) => ({ id, revisionOf }))).toEqual([
      { id: earlier.id, revisionOf: null },
      { id: later.id, revisionOf: earlier.id },
    ]);
    expect(entries.get("signloop-export/README.txt")!.toString()).toContain('"revisionOf"');

    await deleteAccountForUser(userId);
    expect(await contractCount(userId)).toBe(0);
    expect(await storedRevisionOf(keptLater.id)).toEqual({ revision_of: keptEarlier.id, title: "Kept v2" });
  });
});
