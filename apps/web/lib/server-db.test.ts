import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { query, tagged, clientQuery, release, connect, randomInt } = vi.hoisted(() => ({
  query: vi.fn(),
  // The tagged-template form of `sql`, called with the statement's text ($1, $2, … for its values)
  // and the values, so tests read it as they read `sql.query`.
  tagged: vi.fn(),
  clientQuery: vi.fn(),
  release: vi.fn(),
  connect: vi.fn(),
  randomInt: vi.fn(),
}));

vi.mock("@vercel/postgres", () => ({
  sql: Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) =>
      tagged(
        strings.reduce((text, part, index) => `${text}$${index}${part}`),
        values,
      ),
    { query, connect },
  ),
}));
vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:crypto")>()),
  randomInt,
}));

import {
  admissionRejection,
  claimChatAdmission,
  claimGenerationOperation,
  deleteAnalysisForContract,
  getInferenceQuota,
  listClarifyDecisionsForUser,
  updateChatThreadTitleForUser,
} from "./server-db";
import { admissionLimits } from "./inference-policy";

const entityId = "abcdef01-2345-4678-9abc-def012345678";
const olderId = "abcdef01-2345-4678-9abc-def012345679";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SKIP_SCHEMA_BOOTSTRAP", "1");
  connect.mockResolvedValue({ query: clientQuery, release });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("generation UUID identity", () => {
  const leases = new Map<string, string>();
  // What a chat claim's second look, after the thread lock, finds.
  let task: "none" | "committed" | "error" = "none";

  beforeEach(() => {
    leases.clear();
    task = "none";
    query.mockImplementation(
      async (statement: string, [key, token]: string[]) => {
        if (statement.startsWith("INSERT INTO generation_operations")) {
          if (leases.has(key!)) return { rowCount: 0 };
          leases.set(key!, token!);
          return { rowCount: 1 };
        }
        if (statement.startsWith("SELECT 1 FROM chat_threads")) {
          expect(statement).toMatch(/FOR KEY SHARE$/);
          return { rowCount: 1 };
        }
        if (statement.startsWith("SELECT 1 FROM chat_runs")) {
          if (task === "error") throw new Error("connection reset");
          return { rowCount: task === "committed" ? 1 : 0 };
        }
        expect(statement).toBe(
          "DELETE FROM generation_operations WHERE entity_key = $1 AND token = $2",
        );
        if (leases.get(key!) === token) leases.delete(key!);
        return { rowCount: 0 };
      },
    );
  });

  it.each(["contract", "chat"] as const)(
    "shares one %s lease across mixed UUID casing and permits retry after release",
    async (kind) => {
      const first = await claimGenerationOperation("Owner", kind, entityId, 60);
      expect(first).not.toBeNull();
      expect(
        await claimGenerationOperation(
          "Owner",
          kind,
          entityId.toUpperCase(),
          60,
        ),
      ).toBeNull();
      expect(leases.size).toBe(1);
      await first!();
      const retry = await claimGenerationOperation(
        "Owner",
        kind,
        entityId.toUpperCase(),
        60,
      );
      expect(retry).not.toBeNull();
      await retry!();
      expect(leases.size).toBe(0);
    },
  );

  it("preserves case-sensitive owner IDs and separates entity kinds", async () => {
    const claims = await Promise.all([
      claimGenerationOperation("Owner", "contract", entityId.toUpperCase(), 60),
      claimGenerationOperation("owner", "contract", entityId, 60),
      claimGenerationOperation("Owner", "chat", entityId, 60),
    ]);
    expect(claims.every(Boolean)).toBe(true);
    expect([...leases.keys()]).toEqual([
      `contract:Owner:${entityId}`,
      `contract:owner:${entityId}`,
      `chat:Owner:${entityId}`,
    ]);
    await Promise.all(claims.map((claim) => claim!()));
  });

  it("keeps mixed-case takeover releases scoped to the claiming token", async () => {
    const stale = await claimGenerationOperation(
      "Owner",
      "contract",
      entityId,
      60,
    );
    expect(stale).not.toBeNull();
    // Model the expired row being eligible for replacement by the next INSERT.
    leases.clear();
    const fresh = await claimGenerationOperation(
      "Owner",
      "contract",
      entityId.toUpperCase(),
      60,
    );
    expect(fresh).not.toBeNull();
    await stale!();
    expect(
      await claimGenerationOperation("Owner", "contract", entityId, 60),
    ).toBeNull();
    await fresh!();
    const retry = await claimGenerationOperation(
      "Owner",
      "contract",
      entityId,
      60,
    );
    expect(retry).not.toBeNull();
    await retry!();
  });

  it("gives a chat lease back to a task that committed during the claim", async () => {
    task = "committed";
    expect(await claimGenerationOperation("Owner", "chat", entityId, 60)).toBeNull();
    expect(leases.size).toBe(0);
    // A task replay keeps its lease beside the task and skips the second look.
    const replay = await claimGenerationOperation("Owner", "chat", entityId, 60, true);
    expect(replay).not.toBeNull();
    await replay!();
    // Contracts have no tasks, and a non-UUID id names no thread.
    const contract = await claimGenerationOperation("Owner", "contract", entityId, 60);
    const draft = await claimGenerationOperation("Owner", "chat", "draft", 60);
    expect(contract).not.toBeNull();
    expect(draft).not.toBeNull();
    await Promise.all([contract!(), draft!()]);
    expect(
      query.mock.calls.filter(([statement]) => String(statement).startsWith("SELECT")),
    ).toHaveLength(2);
    expect(leases.size).toBe(0);
  });

  it("releases a chat lease whose task check fails", async () => {
    task = "error";
    await expect(
      claimGenerationOperation("Owner", "chat", entityId, 60),
    ).rejects.toThrow("connection reset");
    expect(leases.size).toBe(0);
  });
});

describe("analysis deletion UUID identity", () => {
  it.each([
    { analysisId: entityId.toUpperCase(), deletingLatest: true },
    { analysisId: olderId.toUpperCase(), deletingLatest: false },
  ])(
    "identifies latest deletion for $analysisId",
    async ({ analysisId, deletingLatest }) => {
      clientQuery
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({ rowCount: 1 }) // owner-scoped contract lock
        .mockResolvedValueOnce({ rows: [{ id: entityId }] }) // latest analysis
        .mockResolvedValueOnce({ rows: [{ id: analysisId.toLowerCase() }] }) // DELETE
        .mockResolvedValueOnce({}) // status update
        .mockResolvedValueOnce({}); // COMMIT

      expect(
        await deleteAnalysisForContract({
          userId: "Owner",
          contractId: entityId.toUpperCase(),
          analysisId,
        }),
      ).toBe(true);
      expect(clientQuery.mock.calls[0]).toEqual(["BEGIN"]);
      expect(clientQuery.mock.calls[1]).toEqual([
        "SELECT id FROM contracts WHERE id = $1 AND user_id = $2 FOR UPDATE",
        [entityId.toUpperCase(), "Owner"],
      ]);
      expect(clientQuery.mock.calls[3]?.[1]).toEqual([
        analysisId,
        entityId.toUpperCase(),
        "Owner",
        null,
      ]);
      expect(clientQuery.mock.calls[4]).toEqual([
        expect.stringContaining("AND ($3 OR NOT EXISTS"),
        [entityId.toUpperCase(), "Owner", deletingLatest],
      ]);
      expect(clientQuery.mock.calls[5]).toEqual(["COMMIT"]);
      expect(release).toHaveBeenCalledOnce();
    },
  );
});

describe("admission decisions", () => {
  // Epoch seconds as the state query returns them (database clock).
  const now = 1_792_418_400.25; // 2026-10-19T14:00:00.250Z
  const hourResetsAt = 1_792_422_000; // 15:00Z
  const dayResetsAt = 1_792_454_400; // 2026-10-20T00:00Z
  const limits = {
    principal: "principal",
    hourlyLimit: 30,
    concurrency: 2,
    globalDailyLimit: 1_000,
    globalConcurrency: 8,
  };
  const idle = {
    active: 0,
    own: 0,
    daily: 0,
    hourly: 0,
    dbNow: now,
    hourResetsAt,
    dayResetsAt,
    ownSlotFreesAt: null as number | null,
    anySlotFreesAt: null as number | null,
  };

  /** The claim function's one row: the state before the claim, and whether it was admitted. */
  function arrangeClaim(state: Partial<typeof idle>, admitted: boolean) {
    tagged.mockImplementation(async (text: string) => {
      expect(text).toContain("from claim_chat_admission(");
      return { rows: [{ ...idle, ...state, admitted }], rowCount: 1 };
    });
  }
  /** As the database decides it: claim_chat_admission applies admissionRejection's comparisons. */
  function arrangeState(state: Partial<typeof idle>) {
    arrangeClaim(state, admissionRejection({ ...idle, ...state }, limits) === null);
  }

  beforeEach(() => randomInt.mockReturnValue(0));

  it("claims in one statement through the claim function, with no transaction or pool reads", async () => {
    arrangeState({});

    await claimChatAdmission(limits);

    expect(tagged).toHaveBeenCalledOnce();
    const [text, values] = tagged.mock.calls[0]!;
    expect(text).toMatch(
      /from claim_chat_admission\(\s*\$1::text,\s*\$2::uuid,\s*\$3::integer,\s*\$4::integer,\s*\$5::integer,\s*\$6::integer\s*\)/,
    );
    expect(values).toEqual([
      "principal",
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      30,
      2,
      1_000,
      8,
    ]);
    expect(connect).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("rejects a full hour with the seconds until its reset, plus 0-15 s jitter", async () => {
    arrangeState({ hourly: 30, own: 1 });

    const rejection = await claimChatAdmission(limits);

    expect(rejection).toEqual({
      retryAfter: 3_600,
      reason: "hourly",
      resetAt: "2026-10-19T15:00:00.000Z",
      quota: {
        limit: 30,
        used: 30,
        remaining: 0,
        resetAt: "2026-10-19T15:00:00.000Z",
        concurrency: { limit: 2, inUse: 1 },
      },
    });
    expect(randomInt).toHaveBeenCalledExactlyOnceWith(16);

    randomInt.mockReturnValue(15);
    expect(await claimChatAdmission(limits)).toMatchObject({
      retryAfter: 3_615,
    });
  });

  it("reports the service-wide day before the account hour when both are spent", async () => {
    arrangeState({ daily: 1_000, hourly: 30 });

    expect(await claimChatAdmission(limits)).toMatchObject({
      retryAfter: 36_000,
      reason: "daily",
      resetAt: "2026-10-20T00:00:00.000Z",
    });
  });

  it.each([
    [
      "the caller's slots",
      { own: 2, ownSlotFreesAt: now + 4.5, anySlotFreesAt: now + 1 },
      5,
      now + 4.5,
    ],
    [
      "service slots",
      { own: 1, active: 8, anySlotFreesAt: now + 9 },
      9,
      now + 9,
    ],
    ["long-lived slots", { own: 2, ownSlotFreesAt: now + 300 }, 30, now + 30],
  ])(
    "waits at most 30 s when %s are busy, or until one expires",
    async (_label, state, retryAfter, resetsAt) => {
      arrangeState(state);

      expect(await claimChatAdmission(limits)).toMatchObject({
        retryAfter,
        reason: "busy",
        resetAt: new Date(resetsAt * 1000).toISOString(),
      });
    },
  );

  it("reports the short busy wait when the database refuses a claim the state would admit", async () => {
    arrangeClaim({ hourly: 3 }, false);

    expect(await claimChatAdmission(limits)).toEqual({
      retryAfter: 30,
      reason: "busy",
      resetAt: new Date((now + 30) * 1000).toISOString(),
      quota: {
        limit: 30,
        used: 3,
        remaining: 27,
        resetAt: "2026-10-19T15:00:00.000Z",
        concurrency: { limit: 2, inUse: 0 },
      },
    });
  });

  it("admits under every limit, reports the quota including this claim, and releases its own slot", async () => {
    arrangeState({ hourly: 17, own: 1, active: 5, daily: 400 });

    const grant = await claimChatAdmission(limits);

    expect(grant).toEqual({
      release: expect.any(Function),
      quota: {
        limit: 30,
        used: 18,
        remaining: 12,
        resetAt: "2026-10-19T15:00:00.000Z",
        concurrency: { limit: 2, inUse: 2 },
      },
    });
    expect(randomInt).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();

    query.mockResolvedValue({ rowCount: 1 });
    await (grant as { release: () => Promise<void> }).release();
    const token = tagged.mock.calls[0]![1][1];
    expect(query).toHaveBeenCalledExactlyOnceWith(
      "DELETE FROM chat_admissions WHERE token = $1",
      [token],
    );
  });

  describe("getInferenceQuota", () => {
    const principal = createHash("sha256").update("user_123").digest("hex");

    // Use the service-wide defaults even when a local .env.local overrides them.
    beforeEach(() => {
      vi.stubEnv("CHAT_DAILY_REQUEST_LIMIT", "");
      vi.stubEnv("CHAT_CONCURRENCY_LIMIT", "");
    });

    it("reads the state query once through the pool, with no claim, lock or writes", async () => {
      query.mockResolvedValue({ rows: [{ ...idle, hourly: 4, own: 1 }] });

      await getInferenceQuota("user_123");

      expect(query).toHaveBeenCalledOnce();
      expect(query.mock.calls[0]).toEqual([expect.any(String), [principal]]);
      expect(query.mock.calls[0]![0]).toContain('AS "dbNow"');
      expect(query.mock.calls[0]![0]).not.toMatch(
        /INSERT|UPDATE|DELETE|advisory|FOR UPDATE|BEGIN|claim_chat_admission/i,
      );
      expect(tagged).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    });

    it("names the same principal the claim does", async () => {
      arrangeState({});
      query.mockResolvedValue({ rows: [{ ...idle }] });

      await claimChatAdmission(admissionLimits("user_123"));
      await getInferenceQuota("user_123");

      expect(tagged.mock.calls[0]![1][0]).toBe(principal);
      expect(query.mock.calls[0]![1]).toEqual([principal]);
    });

    it("returns the account quota and a coarse status, never service-wide counts", async () => {
      query.mockResolvedValue({
        rows: [{ ...idle, hourly: 18, own: 1, active: 3, daily: 999 }],
      });

      expect(await getInferenceQuota("user_123")).toEqual({
        account: {
          limit: 30,
          used: 18,
          remaining: 12,
          resetAt: "2026-10-19T15:00:00.000Z",
          concurrency: { limit: 2, inUse: 1 },
        },
        service: "ok",
      });
    });

    it.each([
      [{ daily: 1_000, active: 8 }, "exhausted"],
      [{ daily: 999, active: 8 }, "busy"],
      [{ daily: 999, active: 7 }, "ok"],
    ])("maps service-wide state %o to %s", async (state, service) => {
      query.mockResolvedValue({ rows: [{ ...idle, ...state }] });

      expect((await getInferenceQuota("user_123")).service).toBe(service);
    });
  });
});

describe("clarify decision listing", () => {
  const row = {
    id: "d1",
    contractId: entityId,
    analysisId: null,
    itemKey: "v1:question:x",
    sourceRevision: "sha256:x",
    state: "open",
    reason: "Ask",
    itemLabel: "Question",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
  const none = Object.fromEntries(Object.keys(row).map((key) => [key, null]));

  it("reads the owner's contract and its decisions in one owner-scoped join", async () => {
    query.mockResolvedValue({ rows: [row], rowCount: 1 });

    expect(await listClarifyDecisionsForUser("Owner", entityId)).toEqual([row]);
    expect(query).toHaveBeenCalledOnce();
    const [text, values] = query.mock.calls[0]!;
    expect(text).toMatch(/FROM contracts c\s+LEFT JOIN clarify_decisions d ON d\.contract_id = c\.id AND d\.user_id = \$2/);
    expect(text).toContain("WHERE c.id = $1 AND c.user_id = $2");
    expect(values).toEqual([entityId, "Owner"]);
  });

  it("returns an empty list for the owner's contract without decisions", async () => {
    query.mockResolvedValue({ rows: [none], rowCount: 1 });

    expect(await listClarifyDecisionsForUser("Owner", entityId)).toEqual([]);
  });

  it("returns null when the contract is not the owner's", async () => {
    query.mockResolvedValue({ rows: [], rowCount: 0 });

    expect(await listClarifyDecisionsForUser("Owner", entityId)).toBeNull();
    expect(query).toHaveBeenCalledOnce();
  });
});

describe("chat thread renaming", () => {
  it("renames only the owner's thread and reports whether it did", async () => {
    tagged.mockResolvedValueOnce({ rows: [], rowCount: 1 });

    expect(await updateChatThreadTitleForUser("Owner", entityId, "Lease terms")).toBe(true);
    const [text, values] = tagged.mock.calls[0]!;
    expect(text.replace(/\s+/g, " ").trim()).toBe(
      "update chat_threads set title = $1 where id = $2 and user_id = $3",
    );
    expect(values).toEqual(["Lease terms", entityId, "Owner"]);

    tagged.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    expect(await updateChatThreadTitleForUser("Intruder", entityId, "Mine")).toBe(false);
  });

  it("changes the title only while it still reads the expected one", async () => {
    tagged.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    expect(
      await updateChatThreadTitleForUser("Owner", entityId, "Lease terms", "New chat"),
    ).toBe(false);
    const [text, values] = tagged.mock.calls[0]!;
    expect(text.replace(/\s+/g, " ").trim()).toBe(
      "update chat_threads set title = $1 where id = $2 and user_id = $3 and title = $4",
    );
    expect(values).toEqual(["Lease terms", entityId, "Owner", "New chat"]);
  });
});

describe("schema bootstrap", () => {
  // A fresh module per test: ensureSchema remembers a finished check for the process.
  async function freshEnsureSchema() {
    vi.resetModules();
    vi.stubEnv("SKIP_SCHEMA_BOOTSTRAP", "");
    return (await import("./server-db")).ensureSchema;
  }
  async function migrationFiles() {
    return (await import("../db/migrations.js")).listMigrationFiles();
  }

  it("checks recorded migrations in one plain query and opens no connection when all are applied", async () => {
    const files = await migrationFiles();
    tagged.mockResolvedValue({ rows: [{ applied_count: files.length }], rowCount: 1 });
    const ensureSchema = await freshEnsureSchema();

    await ensureSchema();
    await ensureSchema();

    expect(tagged).toHaveBeenCalledOnce();
    const [text, values] = tagged.mock.calls[0]!;
    expect(text).toMatch(/FROM schema_migrations\s+WHERE filename = ANY\(\$1::text\[\]\)/);
    expect(values).toEqual([`{${files.map((file) => `"${file}"`).join(",")}}`]);
    expect(values[0]).toContain('"028_performance_optimizations.sql"');
    expect(connect).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ["a migration is missing", async (files: string[]) => ({ rows: [{ applied_count: files.length - 1 }] })],
    ["the table does not exist yet", async () => Promise.reject(Object.assign(new Error("missing"), { code: "42P01" }))],
    ["the check itself fails", async () => Promise.reject(new Error("fetch failed"))],
  ])("takes the locked migration path when %s", async (_label, answer) => {
    const files = await migrationFiles();
    tagged.mockImplementation(() => answer(files));
    clientQuery.mockImplementation(async (statement: string) =>
      statement.startsWith("SELECT filename FROM schema_migrations")
        ? { rows: files.map((filename) => ({ filename })) }
        : { rows: [] },
    );
    const ensureSchema = await freshEnsureSchema();

    await ensureSchema();

    expect(connect).toHaveBeenCalledOnce();
    expect(clientQuery).toHaveBeenCalledWith("SELECT pg_advisory_xact_lock(736194821)");
    expect(release).toHaveBeenCalledOnce();
  });
});
