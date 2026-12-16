import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TASK_LIMITS } from "@/lib/chat-runs/budget";
import {
  DAILY_WORKFLOW_UNITS,
  DESIGN_TRIAL_CAPS,
  MESSAGES,
  START_RESERVE_UNITS,
  SWEEP_DELAY_MARGIN_MS,
  TEAM_ALLOWANCES,
  blobPathAllowed,
  chatWorkspaceUrlOk,
  checkBlobPath,
  checkBlockBudget,
  checkConsent,
  checkDbHost,
  checkDeployment,
  checkEnv,
  checkFirecrawl,
  checkForeignRuns,
  checkOwnerAccess,
  checkPrimaryFailures,
  checkStateDir,
  checkSweepWindow,
  checkTrackedEnvFiles,
  checkWorkingTree,
  forbiddenEnv,
  previewWorkflowUnits,
  sweepWindowOk,
  type BlockBudget,
  type DeploymentFacts,
} from "./guards";
import * as sql from "./sql";

const web = (path: string) => new URL(`../../${path}`, import.meta.url);

describe("operator messages (WP6 §6.6, exact)", () => {
  it("words every refusal as the design does", () => {
    expect(MESSAGES.env(["CRON_SECRET", "POSTGRES_URL"])).toBe(
      "Refusing: production-style variables are set (CRON_SECRET, POSTGRES_URL). Run with bun --no-env-file.",
    );
    expect(MESSAGES.deployment("dpl_1", "abc123")).toBe(
      "Refusing: deployment dpl_1 is not a preview of feat/persistent-agent at abc123.",
    );
    expect(MESSAGES.dbHost).toBe("Refusing: the branch database host matches production's.");
    expect(MESSAGES.foreignRuns(3)).toBe(
      "Refusing: 3 active runs of other owners exist in the branch database. No sweep was sent.",
    );
    expect(MESSAGES.dirtyTree).toBe(
      "Refusing: the working tree has uncommitted changes. Trials deploy committed code only.",
    );
    expect(MESSAGES.consent("H3")).toBe("Refusing: consent.json does not list H3 or has expired.");
    expect(MESSAGES.stateDir).toBe("Refusing: the state directory must be outside the repository and private to you.");
    expect(MESSAGES.ownerAccess("D")).toBe("Refusing: owner D has no task access on this deployment.");
    expect(MESSAGES.budget("workflowEvents")).toBe(
      "Refusing: workflowEvents leaves less than twice this block's estimate.",
    );
    expect(MESSAGES.sweepWindow).toBe(
      "Refusing: this block would still run at 04:17 UTC and no pull request is open for the branch.",
    );
    expect(MESSAGES.blobPath("other/x")).toBe("Refusing: other/x is outside the trial prefix.");
    expect(MESSAGES.primaryPause).toBe("Paused: the primary model failed three times in a row with a usage limit.");
    expect(MESSAGES.activeRun("r1")).toBe(
      "Warning: run r1 is still active. Its Workflow payloads are deleted when it ends; inspect it now.",
    );
    expect(MESSAGES.readerStop("https://semver.org/", "jina")).toBe(
      "Stopped: reader conformance failed for https://semver.org/ through jina. See rc.json.",
    );
  });
});

describe("environment (F3)", () => {
  it("refuses every production-style variable by name, never by value", () => {
    const env = {
      PATH: "/usr/bin",
      HOME: "/home/me",
      VERCEL_ENV: "preview",
      SIGNLOOP_TEST_DATABASE_URL: "postgresql://localhost/signloop_test",
      POSTGRES_URL: "postgres://secret-value@host/db",
      CRON_SECRET: "secret-value",
      CHAT_TASK_DISPATCH_SECRET: "secret-value",
      WORKOS_CLIENT_ID: "client",
      LANGFUSE_PUBLIC_KEY: "pk",
    };
    expect(forbiddenEnv(env)).toEqual([
      "CHAT_TASK_DISPATCH_SECRET",
      "CRON_SECRET",
      "LANGFUSE_PUBLIC_KEY",
      "POSTGRES_URL",
      "WORKOS_CLIENT_ID",
    ]);
    const refusal = checkEnv(env)!;
    expect(refusal.code).toBe("env");
    expect(refusal.message).not.toContain("secret-value");
    expect(checkEnv({ PATH: "/usr/bin", HOME: "/home/me" })).toBeNull();
  });

  it("covers every credential the example env file and a Vercel pull can carry", () => {
    const names = [
      ...readFileSync(web(".env.local.example"), "utf8").matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm),
    ].map((m) => m[1]!);
    const secrets = names.filter((n) => /(?:KEY|SECRET|TOKEN|PASSWORD)$|^POSTGRES_/.test(n));
    expect(secrets.length).toBeGreaterThan(10);
    expect(forbiddenEnv(Object.fromEntries(secrets.map((n) => [n, "x"])))).toEqual([...new Set(secrets)].sort());
    const pulled = ["POSTGRES_PRISMA_URL", "PGPASSWORD", "PGHOST", "DATABASE_URL", "NEON_PROJECT_ID", "VERCEL_OIDC_TOKEN", "BLOB_STORE_ID", "CHAT_TASK_OPERATOR_SECRET", "PRIMARY_LLM_BASE_URL"];
    expect(forbiddenEnv(Object.fromEntries(pulled.map((n) => [n, "x"])))).toEqual([...pulled].sort());
  });
});

describe("state directory", () => {
  const ok = { path: "/home/me/.local/state/signloop-trials/t1", repoRoot: "/home/me/repo", mode: 0o40700, ownerUid: 1000, uid: 1000 };
  it("allows a private directory outside the repository", () => {
    expect(checkStateDir(ok)).toBeNull();
    expect(checkStateDir({ ...ok, path: "/home/me/repo-trials" })).toBeNull();
    expect(checkStateDir({ ...ok, path: "/home/me/..repo-trials" })).toBeNull();
    expect(checkStateDir({ ...ok, path: "/home/me/repo/../trials" })).toBeNull();
  });
  it.each([
    ["inside the repository", { path: "/home/me/repo/tmp/state" }],
    ["the repository itself", { path: "/home/me/repo" }],
    ["readable by the group", { mode: 0o40750 }],
    ["readable by others", { mode: 0o40701 }],
    ["owned by someone else", { ownerUid: 0 }],
    ["relative", { path: "state" }],
    ["inside the repository, named with two leading dots", { path: "/home/me/repo/..trial-state" }],
    ["inside the repository, two dots deeper down", { path: "/home/me/repo/tmp/..state" }],
  ])("refuses a directory %s", (_, change) => {
    expect(checkStateDir({ ...ok, ...change })?.message).toBe(MESSAGES.stateDir);
  });
});

describe("database (F3, §3.2)", () => {
  const prod = "postgresql://u:p@ep-cool-river-123456-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require";
  it("refuses production's host, pooled or direct, and anything that is not a PostgreSQL URL", () => {
    expect(checkDbHost("postgres://u:p@ep-other-branch-654321-pooler.eu-central-1.aws.neon.tech/neondb", prod)).toBeNull();
    expect(checkDbHost(prod, prod)?.message).toBe(MESSAGES.dbHost);
    expect(checkDbHost("postgresql://u:p@EP-COOL-RIVER-123456.eu-central-1.aws.neon.tech/neondb", prod)?.code).toBe("dbHost");
    expect(checkDbHost("https://example.org/db", prod)?.message).toBe(MESSAGES.dbUrl);
    expect(checkDbHost("not a url", prod)?.code).toBe("dbUrl");
  });
  it("refuses a sweep while other owners' runs are unfinished", () => {
    expect(checkForeignRuns(0)).toBeNull();
    expect(checkForeignRuns(2)?.message).toBe(MESSAGES.foreignRuns(2));
  });
});

describe("deployments and the tree", () => {
  const sha = "a".repeat(40);
  const ok: DeploymentFacts = { id: "dpl_1", project: "signloop", target: null, ref: "feat/persistent-agent", sha, readyState: "READY" };
  const expectation = { sha, branchHead: sha, trialSha: sha };
  it("accepts a ready preview of the branch at the planned commit", () => {
    expect(checkDeployment(ok, expectation)).toBeNull();
    expect(checkDeployment({ ...ok, target: "preview" }, expectation)).toBeNull();
    // H8's old deployment is a preview of the branch at P1, while the head stays at the trial commit.
    expect(checkDeployment({ ...ok, sha: "b".repeat(40) }, { ...expectation, sha: "b".repeat(40) })).toBeNull();
  });
  it.each<[string, Partial<DeploymentFacts>]>([
    ["production", { target: "production" }],
    ["another project", { project: "signloop-chat-api" }],
    ["another branch", { ref: "main" }],
    ["another commit", { sha: "c".repeat(40) }],
    ["a failed build", { readyState: "ERROR" }],
  ])("refuses %s", (_, change) => {
    expect(checkDeployment({ ...ok, ...change }, expectation)?.message).toBe(MESSAGES.deployment("dpl_1", sha));
  });
  it("refuses when the branch moved since plan.json (the freeze)", () => {
    expect(checkDeployment(ok, { ...expectation, branchHead: "d".repeat(40) })?.code).toBe("branchHead");
  });
  it("refuses uncommitted changes and tracked env files", () => {
    expect(checkWorkingTree("")).toBeNull();
    expect(checkWorkingTree(" M apps/web/lib/x.ts\n")?.message).toBe(MESSAGES.dirtyTree);
    expect(checkTrackedEnvFiles(["apps/web/.env.local.example", "apps/gateway/.env.example", "README.md"])).toBeNull();
    expect(checkTrackedEnvFiles(["apps/web/.env.local"])?.message).toBe(MESSAGES.trackedEnv("apps/web/.env.local"));
    expect(checkTrackedEnvFiles([".env"])?.code).toBe("trackedEnv");
  });
});

describe("consent and access", () => {
  const consent = { scenarios: ["H1", "H3"], expiresAt: "2026-12-31T00:00:00Z" };
  it("allows a listed scenario before expiry only", () => {
    expect(checkConsent(consent, "H1", new Date("2026-12-20T00:00:00Z"))).toBeNull();
    expect(checkConsent(consent, "H9", new Date("2026-12-20T00:00:00Z"))?.message).toBe(MESSAGES.consent("H9"));
    expect(checkConsent(consent, "H1", new Date("2026-12-31T00:00:00Z"))?.code).toBe("consent");
    expect(checkConsent({ ...consent, expiresAt: "soon" }, "H1", new Date("2026-12-20T00:00:00Z"))?.code).toBe("consent");
  });
  it("refuses an owner without task access", () => {
    expect(checkOwnerAccess("A", { automatic: false })).toBeNull();
    expect(checkOwnerAccess("C", null)?.message).toBe(MESSAGES.ownerAccess("C"));
  });
  it("refuses access while new tasks are paused for everyone: starts closed or the allowance used up", () => {
    expect(checkOwnerAccess("A", { automatic: false, paused: "closed" })).toEqual({
      code: "tasksPaused",
      message: "Refusing: owner A cannot start tasks on this deployment: starts are closed.",
    });
    expect(checkOwnerAccess("B", { automatic: true, paused: "allowance" })?.message).toBe(
      "Refusing: owner B cannot start tasks on this deployment: today's Workflow allowance is used up.",
    );
    expect(checkOwnerAccess("B", { automatic: true, paused: "allowance" })?.message).toBe(MESSAGES.tasksPaused("B", "allowance"));
  });
});

describe("Blob paths (F3, F7)", () => {
  const prefix = "trial-1a2b3c4d";
  it.each([
    "trial-1a2b3c4d/",
    "trial-1a2b3c4d",
    "/trial-1a2b3c4d/chat-workspace/8c0b1f1e-6c2a-4a8e-9a43-0f3d5f2b9e11",
    "https://abc123.private.blob.vercel-storage.com/trial-1a2b3c4d/uploads/x.pdf",
  ])("allows %s", (path) => {
    expect(blobPathAllowed(path, prefix)).toBe(true);
    expect(checkBlobPath(path, prefix)).toBeNull();
  });
  it.each([
    "chat-workspace/8c0b1f1e",
    "trial-1a2b3c4e/x",
    "trial-1a2b3c4d-x/y",
    "trial-1a2b3c4d/../uploads/x",
    "trial-1a2b3c4d/%2e%2e/uploads/x",
    "trial-1a2b3c4d//x",
    "trial-1a2b3c4d\\..\\x",
    "https://abc123.private.blob.vercel-storage.com/uploads/x.pdf",
    "https://abc123.private.blob.vercel-storage.com/trial-1a2b3c4d/x?download=1",
  ])("refuses %s", (path) => {
    expect(blobPathAllowed(path, prefix)).toBe(false);
    expect(checkBlobPath(path, prefix)?.message).toBe(MESSAGES.blobPath(path));
  });
  it("refuses everything under an invalid prefix", () => {
    expect(blobPathAllowed("trial-XYZ/x", "trial-XYZ")).toBe(false);
    expect(blobPathAllowed("anything/x", "anything")).toBe(false);
  });
  it("checks a staged chat file's URL: private store host, prefix, chat-workspace and a UUID", () => {
    const good = `https://abc123.private.blob.vercel-storage.com/${prefix}/chat-workspace/8c0b1f1e-6c2a-4a8e-9a43-0f3d5f2b9e11`;
    expect(chatWorkspaceUrlOk(good, prefix)).toBe(true);
    expect(chatWorkspaceUrlOk(good.replace(".private.", ".public."), prefix)).toBe(false);
    expect(chatWorkspaceUrlOk(good.replace(prefix, "trial-00000000"), prefix)).toBe(false);
    expect(chatWorkspaceUrlOk(good.replace("chat-workspace", "uploads"), prefix)).toBe(false);
    expect(chatWorkspaceUrlOk(`${good}?x=1`, prefix)).toBe(false);
  });
});

describe("allowances (F10, X13)", () => {
  const budget = (change: Partial<BlockBudget> = {}): BlockBudget => ({
    estimate: { workflowEvents: 500, functionInvocations: 2_000, primaryCalls: 100 },
    trialRemaining: { workflowEvents: 9_000, functionInvocations: 50_000, primaryCalls: 1_000 },
    teamRemaining: { workflowEvents: 40_000, functionInvocations: 900_000 },
    workflowUnits: { limit: 2_000, usedToday: 1_000, estimate: 400 },
    ...change,
  });
  it("allows a block with room for twice its estimate everywhere", () => {
    expect(checkBlockBudget(budget())).toBeNull();
    // Exactly twice is enough.
    expect(checkBlockBudget(budget({ trialRemaining: { workflowEvents: 1_000, functionInvocations: 4_000, primaryCalls: 200 } }))).toBeNull();
  });
  it("refuses a metric whose trial cap or team allowance leaves less than twice the estimate", () => {
    expect(checkBlockBudget(budget({ trialRemaining: { workflowEvents: 999, functionInvocations: 50_000, primaryCalls: 1_000 } }))?.message).toBe(
      MESSAGES.budget("workflowEvents"),
    );
    expect(checkBlockBudget(budget({ teamRemaining: { workflowEvents: 40_000, functionInvocations: 3_999 } }))?.message).toBe(
      MESSAGES.budget("functionInvocations (team allowance)"),
    );
  });
  it("refuses a metric whose remainder was never measured", () => {
    expect(checkBlockBudget(budget({ trialRemaining: { workflowEvents: 9_000, functionInvocations: 50_000 } }))?.message).toBe(
      MESSAGES.budget("primaryCalls"),
    );
    expect(checkBlockBudget(budget({ teamRemaining: { workflowEvents: 40_000 } }))?.message).toBe(
      MESSAGES.budget("functionInvocations (team allowance)"),
    );
  });
  it("refuses when the preview database's Workflow units leave less than twice the block's estimate", () => {
    // The 20 units of the start reserve are not room: 2000 − 1180 − 20 is exactly 800.
    expect(checkBlockBudget(budget({ workflowUnits: { limit: 2_000, usedToday: 1_181, estimate: 400 } }))?.message).toBe(
      MESSAGES.budget("workflowUnits"),
    );
    expect(checkBlockBudget(budget({ workflowUnits: { limit: 2_000, usedToday: 1_180, estimate: 400 } }))).toBeNull();
    // Without the preview variable the database has 250 units a day.
    expect(checkBlockBudget(budget({ workflowUnits: { limit: DAILY_WORKFLOW_UNITS, usedToday: 100, estimate: 100 } }))?.code).toBe("budget");
    for (const limit of [0, 2_001, 1.5, Number.NaN])
      expect(checkBlockBudget(budget({ workflowUnits: { limit, usedToday: 0, estimate: 1 } }))?.message).toBe(
        MESSAGES.budget("workflowUnits"),
      );
  });
  it("keeps the app's start reserve out of the room a block may use (WP3 §2.8)", () => {
    expect(START_RESERVE_UNITS).toBe(20);
    // 15 units left: twice a 6-unit block fits, but the app already refuses starts below 20.
    expect(checkBlockBudget(budget({ workflowUnits: { limit: 2_000, usedToday: 1_985, estimate: 6 } }))?.message).toBe(
      MESSAGES.budget("workflowUnits"),
    );
    expect(checkBlockBudget(budget({ workflowUnits: { limit: 2_000, usedToday: 1_970, estimate: 15 } }))?.code).toBe("budget");
    expect(checkBlockBudget(budget({ workflowUnits: { limit: 2_000, usedToday: 1_968, estimate: 6 } }))).toBeNull();
    // Pinned against the app once w7-wp3-allowance adds lib/chat-runs/workflow-allowance.ts.
    const allowance = web("lib/chat-runs/workflow-allowance.ts");
    if (existsSync(allowance)) {
      const text = readFileSync(allowance, "utf8");
      expect(text).toMatch(new RegExp(`\\bSTART_RESERVE_UNITS\\s*(?::\\s*\\w+\\s*)?=\\s*${START_RESERVE_UNITS}\\b`));
      expect(text).toMatch(new RegExp(`\\bDAILY_WORKFLOW_UNITS\\s*(?::\\s*\\w+\\s*)?=\\s*${DAILY_WORKFLOW_UNITS}\\b`));
    }
  });
  it("reads the preview Workflow units as the app does: an integer 1-2000 on previews only", () => {
    expect(previewWorkflowUnits("2000", "preview")).toBe(2_000);
    expect(previewWorkflowUnits(" 12 ", "preview")).toBe(12);
    expect(previewWorkflowUnits("2000", "production")).toBe(250);
    expect(previewWorkflowUnits("2000", undefined)).toBe(250);
    for (const raw of [undefined, "", "0", "2001", "1.5", "-3", "lots"]) expect(previewWorkflowUnits(raw, "preview")).toBe(250);
  });
  it("records the design's caps and allowances for every metric", () => {
    for (const [metric, cap] of Object.entries(DESIGN_TRIAL_CAPS)) {
      expect(cap).toBeGreaterThan(0);
      const allowance = TEAM_ALLOWANCES[metric as keyof typeof TEAM_ALLOWANCES];
      if (allowance !== undefined) expect(cap, metric).toBeLessThanOrEqual(allowance);
    }
    expect(DESIGN_TRIAL_CAPS.workflowEvents / TEAM_ALLOWANCES.workflowEvents!).toBe(0.2);
  });
  it("stops Firecrawl at 100 credits spent and below the month's reserve", () => {
    expect(checkFirecrawl(55, 600)).toBeNull();
    expect(checkFirecrawl(100, 600)?.code).toBe("firecrawlStop");
    expect(checkFirecrawl(10, 299)?.code).toBe("budget");
  });
  it("pauses after three consecutive usage-limit failures of the primary", () => {
    expect(checkPrimaryFailures([{ status: 429 }, { status: 429 }])).toBeNull();
    expect(checkPrimaryFailures([{ status: 429 }, { status: 500 }, { status: 429 }])).toBeNull();
    expect(checkPrimaryFailures([{ status: 200 }, { status: 429 }, { status: null, usageLimit: true }, { status: 429 }])?.message).toBe(
      MESSAGES.primaryPause,
    );
  });
});

describe("the 04:17 UTC preview sweep (§3.9)", () => {
  const hour = 3_600_000;
  it("allows a block that ends 30 minutes before the next sweep", () => {
    const minute = 60_000;
    // 01:00 + 167 minutes is 03:47, exactly 30 minutes before 04:17.
    expect(sweepWindowOk(new Date("2026-12-20T01:00:00Z"), 167 * minute, false)).toBe(true);
    expect(sweepWindowOk(new Date("2026-12-20T01:00:00Z"), 168 * minute, false)).toBe(false);
  });
  it("refuses a block that would cross 04:17 UTC unless a pull request is open", () => {
    const now = new Date("2026-12-20T03:30:00Z");
    expect(sweepWindowOk(now, hour, false)).toBe(false);
    expect(checkSweepWindow(now, hour, false)?.message).toBe(MESSAGES.sweepWindow);
    expect(sweepWindowOk(now, hour, true)).toBe(true);
  });
  it("treats the late start of GitHub's scheduled run as part of the sweep", () => {
    expect(SWEEP_DELAY_MARGIN_MS).toBe(1.5 * hour);
    expect(sweepWindowOk(new Date("2026-12-20T04:20:00Z"), 0.5 * hour, false)).toBe(false);
    expect(sweepWindowOk(new Date("2026-12-20T05:47:00Z"), 0.5 * hour, false)).toBe(true);
    // Across midnight the next sweep is the following day's.
    expect(sweepWindowOk(new Date("2026-12-20T23:00:00Z"), 4 * hour, false)).toBe(true);
    expect(sweepWindowOk(new Date("2026-12-20T23:00:00Z"), 5 * hour, false)).toBe(false);
  });
});

describe("sql.ts", () => {
  const scoped = {
    TAKEOVER: sql.TAKEOVER,
    OPEN_DECISION_ATTEMPT: sql.OPEN_DECISION_ATTEMPT,
    INVARIANTS: sql.INVARIANTS,
    ATTEMPT_TIMINGS: sql.ATTEMPT_TIMINGS,
    RUN_SOURCES: sql.RUN_SOURCES,
    FOREIGN_ACTIVE_RUNS: sql.FOREIGN_ACTIVE_RUNS,
    OWNER_TASK_SLOTS: sql.OWNER_TASK_SLOTS,
    OWNER_OPERATIONS_TODAY: sql.OWNER_OPERATIONS_TODAY,
  };
  const placeholders = (text: string) => [...new Set(text.match(/\$\d+/g) ?? [])].sort();

  it("restates TASK_LIMITS exactly", () => {
    expect(sql.USAGE_LIMITS).toEqual({ ...TASK_LIMITS });
  });

  it("binds $1 run, $2 generation and $3 owners as text[] in every scoped statement, restricted to the owners", () => {
    for (const [name, text] of Object.entries(scoped)) {
      expect(placeholders(text), name).toEqual(["$1", "$2", "$3"]);
      expect(text, name).toContain("p AS (SELECT $1::uuid AS run_id, $2::integer AS generation, $3::text[] AS owners)");
      expect(text, name).toMatch(/(?:ANY|unnest)\(p\.owners\)/);
    }
    expect(placeholders(sql.OWNER_IDS_BY_SUBJECT)).toEqual(["$1"]);
    expect(placeholders(sql.LATEST_MIGRATION)).toEqual([]);
    expect(placeholders(sql.WORKFLOW_UNITS_USED)).toEqual([]);
    expect(sql.WORKFLOW_UNITS_USED).toContain("bucket = 'workflow'");
  });

  it("writes only in TAKEOVER, which rotates the key for the current generation of a trial owner's run", () => {
    const writes = Object.entries({ ...scoped, OWNER_IDS_BY_SUBJECT: sql.OWNER_IDS_BY_SUBJECT, LATEST_MIGRATION: sql.LATEST_MIGRATION, WORKFLOW_UNITS_USED: sql.WORKFLOW_UNITS_USED })
      .filter(([, text]) => /\b(?:UPDATE|INSERT|DELETE|TRUNCATE|ALTER|DROP)\b/i.test(text))
      .map(([name]) => name);
    expect(writes).toEqual(["TAKEOVER"]);
    for (const clause of [
      "lease_until = CASE WHEN r.slot_token IS NULL THEN NULL ELSE clock_timestamp() - interval '1 second' END",
      "recover_at = clock_timestamp() - interval '1 second'",
      "delivery_until = NULL",
      "dispatch_key = gen_random_uuid()",
      "workflow_id = NULL",
      "r.lease_generation = p.generation AND r.completed_at IS NULL",
      // A committed step clears the lease without moving the generation (WP6 §5 H2: 0 rows then).
      "AND r.lease_until > clock_timestamp()",
      "t.user_id = ANY(p.owners)",
      'RETURNING r.dispatch_key AS "dispatchKey"',
    ])
      expect(sql.TAKEOVER).toContain(clause);
  });

  it("checks every end-of-run invariant", () => {
    for (const invariant of ["run.missing", "action.executing", "attempt.open", "lease.future", "slot.finished", "usage.limit", "turn.pair", "sandbox.cleanup", "operations.charged", "usage.attempts"])
      expect(sql.INVARIANTS).toContain(`'${invariant}'`);
    for (const [key, max] of Object.entries(TASK_LIMITS)) expect(sql.INVARIANTS).toContain(`('${key}', ${max})`);
  });

  it("restricts every invariant to the run's own rows, so a thread deleted the same day reports nothing (§6.3)", () => {
    // H5 deletes owner A's thread; its attempts go with it while the owner's day bucket keeps
    // their charges. A check over the owner's day would then fail every later run of A.
    expect(sql.INVARIANTS).not.toMatch(/chat_request_budgets|'tasks:'|window_start|started_at/);
    const checks = sql.INVARIANTS.slice(sql.INVARIANTS.indexOf("checks(invariant, violations)"));
    const tables = [...checks.matchAll(/\b(?:FROM|JOIN)\s+(chat_\w+)\s+(\w+)/g)];
    expect(tables.length).toBeGreaterThan(0);
    for (const [clause, table, alias] of tables) {
      if (table === "chat_messages") continue; // turn.pair: scoped by run.thread_id and the run's message ids
      expect(checks, clause).toMatch(new RegExp(`${alias}\\.run_id = run\\.id`));
    }
    expect(checks).toContain("(a.reservation->>'attempts')::integer");
    expect(checks).toContain("(run.usage_json->>'attempts')::integer");
  });

  it("counts an owner it cannot place as foreign, so the sweep guard fails closed", () => {
    // `x = ANY(NULL)` is NULL, and NOT NULL would drop the run from the count.
    expect(sql.FOREIGN_ACTIVE_RUNS).toContain("NOT coalesce(t.user_id = ANY(p.owners), false)");
    expect(sql.FOREIGN_ACTIVE_RUNS).not.toMatch(/NOT \(t\.user_id = ANY\(p\.owners\)\)/);
  });

  it("reads each owner's daily operations for the driver's before-and-after comparison", () => {
    expect(sql.OWNER_OPERATIONS_TODAY).toContain("'tasks:' || encode(sha256(convert_to(o.owner, 'UTF8')), 'hex')");
    expect(sql.OWNER_OPERATIONS_TODAY).toContain("unnest(p.owners)");
    expect(sql.OWNER_OPERATIONS_TODAY).not.toMatch(/\b(?:UPDATE|INSERT|DELETE)\b/);
  });

  it("validates its parameters", () => {
    expect(sql.trialParams({ owners: ["a"] })).toEqual([null, null, ["a"]]);
    expect(sql.trialParams({ runId: "r", generation: 3, owners: ["a", "b"] })).toEqual(["r", 3, ["a", "b"]]);
    expect(() => sql.trialParams({ owners: [] })).toThrow(RangeError);
    expect(() => sql.trialParams({ owners: [""] })).toThrow(RangeError);
    expect(() => sql.trialParams({ generation: 1.5, owners: ["a"] })).toThrow(RangeError);
  });

  it("finds the newest migration of a commit", () => {
    const files = readdirSync(web("db/migrations"));
    expect(sql.newestMigration(files)).toBe([...files].filter((f) => f.endsWith(".sql")).sort().at(-1));
    expect(sql.newestMigration(["db/migrations/036_a.sql", "db/migrations/043_b.sql", "db/migrations/README.md"])).toBe("043_b.sql");
    expect(sql.newestMigration([])).toBeNull();
  });
});
