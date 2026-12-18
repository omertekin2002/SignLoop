/**
 * H0, preflight (WP6 §5 H0, program §9.4): collects every fact the trial depends on and refuses
 * unless each holds. `evaluatePreflight` is pure, so `preflight --dry-run` feeds it fixture facts
 * (`fixtures/preflight/`) and checks that every operator message of WP6 §6.6 is produced exactly,
 * through the same gates the live paths use.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  checkDbHost,
  checkOwnerAccess,
  checkStateDir,
  checkTrackedEnvFiles,
  checkWorkingTree,
  checkBlobPath,
  TEAM_ALLOWANCES,
  TRIAL_METRICS,
  type Refusal,
} from "@/evals/hosted/guards";
import { OWNERS } from "@/evals/hosted/metrics";
import { newestMigration } from "@/evals/hosted/sql";
import { recordSnapshot, loadAllowance, latestTeam, trialUse, workflowUnitLimit, teamFromVercelUsage } from "../allowance";
import {
  DRIVER_MESSAGES,
  DRIVER_ROOT,
  ENROLLED,
  envFileNames,
  launcherArgv,
  stateDirFacts,
  startupRefusal,
  type Owner,
} from "../config";
import {
  activeRunWarning,
  FIRECRAWL_MONTH,
  gateBlock,
  gateDeployment,
  gateScenario,
  gateSweep,
  PrimaryWatch,
  readerGate,
  type TrialContext,
} from "../context";
import { uploadedFileId } from "../http";
import { conformance, firecrawlCredits } from "../readers";
import { gitFacts, git, inspect, migrationsAt, openPullRequests, previewEnvNames, usage } from "../vercel";
import { SELF_CHECKS, type SelfCheck } from "../self-checks";

const Iso = z.iso.datetime({ offset: true });
const Metrics = z.partialRecord(z.enum(TRIAL_METRICS), z.number());
const Access = z
  .object({
    automatic: z.boolean(),
    paused: z.enum(["closed", "allowance"]).optional(),
  })
  .loose()
  .nullable();

/** Everything H0 reads, as plain data (the live collector and the fixtures produce the same shape). */
export const PreflightFacts = z.object({
  now: Iso,
  startup: z.object({
    env: z.record(z.string(), z.string()),
    execArgv: z.array(z.string()),
    lifecycle: z.string().optional(),
    envFileNames: z.array(z.string()),
    launcher: z.array(z.string()).nullable().optional(),
  }),
  stateDir: z.object({ path: z.string(), repoRoot: z.string(), mode: z.number(), ownerUid: z.number(), uid: z.number() }),
  consent: z.object({ scenarios: z.array(z.string()), expiresAt: Iso }),
  git: z.object({
    porcelain: z.string(),
    files: z.array(z.string()),
    branchHead: z.string(),
    trialSha: z.string(),
  }),
  deployments: z.array(
    z.object({
      profile: z.string(),
      sha: z.string(),
      facts: z.object({
        id: z.string(),
        project: z.string(),
        target: z.string().nullable(),
        ref: z.string().nullable(),
        sha: z.string().nullable(),
        readyState: z.string().nullable(),
      }),
    }),
  ),
  database: z.object({
    branchUrl: z.string(),
    productionUrl: z.string(),
    latestMigration: z.string().nullable(),
    expectedMigration: z.string(),
    foreignActiveRuns: z.number().int(),
    /** Application users per trial owner's WorkOS subject. */
    ownerMappings: z.record(z.enum(OWNERS), z.number().int()),
  }),
  blob: z.object({ prefix: z.string(), objects: z.number().int(), probe: z.string() }),
  allowance: z.object({
    caps: Metrics,
    trialUsed: Metrics,
    teamUsed: Metrics,
    workflowUnitsUsedToday: z.number(),
    workflowUnitLimit: z.number(),
    prOpen: z.boolean(),
  }),
  access: z.record(z.enum(OWNERS), Access),
  /** The 2 KB upload's status and response body (`{ file: ChatFileInfo }` when it worked). */
  upload: z.object({ status: z.number().int(), body: z.unknown() }),
  previewEnvNames: z.array(z.string()),
});
export type PreflightFacts = z.infer<typeof PreflightFacts>;

/** Every H0 refusal, in the order WP6 §5 lists the items (all of them, not just the first). */
export function evaluatePreflight(facts: PreflightFacts): Refusal[] {
  const now = new Date(facts.now);
  const refusals: (Refusal | null)[] = [
    startupRefusal(facts.startup),
    checkStateDir(facts.stateDir),
    gateScenario(facts.consent, "H0", now),
    checkWorkingTree(facts.git.porcelain),
    checkTrackedEnvFiles(facts.git.files),
  ];
  for (const deployment of facts.deployments) {
    const refusal = gateDeployment(deployment.facts, {
      sha: deployment.sha,
      branchHead: facts.git.branchHead,
      trialSha: facts.git.trialSha,
    });
    refusals.push(refusal);
    if (refusal?.code === "branchHead") break;
  }
  const host = checkDbHost(facts.database.branchUrl, facts.database.productionUrl);
  refusals.push(host);
  if (!host) {
    if (facts.database.latestMigration !== facts.database.expectedMigration)
      refusals.push({
        code: "migration",
        message: DRIVER_MESSAGES.migration(facts.database.latestMigration, facts.database.expectedMigration),
      });
    refusals.push(gateSweep(facts.database.foreignActiveRuns));
    for (const owner of OWNERS)
      if (facts.database.ownerMappings[owner] !== 1)
        refusals.push({ code: "ownerMapping", message: DRIVER_MESSAGES.ownerMapping(owner) });
  }
  const probe = checkBlobPath(facts.blob.probe, facts.blob.prefix);
  refusals.push(probe);
  if (!probe && facts.blob.objects > 0)
    refusals.push({ code: "blobNotEmpty", message: DRIVER_MESSAGES.blobNotEmpty(facts.blob.prefix) });
  const caps = Object.fromEntries(TRIAL_METRICS.map((m) => [m, facts.allowance.caps[m] ?? 0])) as Record<
    (typeof TRIAL_METRICS)[number],
    number
  >;
  refusals.push(
    gateBlock({
      block: "H0",
      caps,
      trialUsed: facts.allowance.trialUsed,
      teamUsed: facts.allowance.teamUsed,
      workflowUnitsUsedToday: facts.allowance.workflowUnitsUsedToday,
      workflowUnitLimit: facts.allowance.workflowUnitLimit,
      now,
      prOpen: facts.allowance.prOpen,
      firecrawl: null,
    }),
  );
  for (const owner of ENROLLED) refusals.push(checkOwnerAccess(owner, facts.access[owner] ?? null));
  if (facts.access.C) refusals.push({ code: "ownerUnexpected", message: DRIVER_MESSAGES.ownerUnexpected("C") });
  if (facts.upload.status !== 200 || uploadedFileId(facts.upload.body) === null)
    refusals.push({ code: "upload", message: DRIVER_MESSAGES.upload });
  if (facts.previewEnvNames.some((name) => name.startsWith("LANGFUSE_")))
    refusals.push({ code: "langfuse", message: DRIVER_MESSAGES.langfuse });
  return refusals.filter((r): r is Refusal => r !== null);
}

// --- live ------------------------------------------------------------------------------------

/** Collects H0's facts from git, Vercel, the branch database, Blob and the deployments. */
export async function collectPreflight(ctx: TrialContext): Promise<PreflightFacts> {
  const { plan } = ctx;
  await git(["fetch", "origin", plan.branch]).catch(() => "");
  const facts = await gitFacts();
  const db = await ctx.db();
  const deployments = [];
  for (const [profile, deployment] of Object.entries(plan.deployments)) {
    if (!deployment) continue;
    const inspected = await inspect(deployment.url);
    deployments.push({ profile, sha: profile === "old" ? plan.commits.p1 : plan.commits.p2, facts: inspected });
  }
  const subjects = OWNERS.map((o) => plan.owners[o].workosId).filter((s): s is string => Boolean(s));
  const rows = await db.ownerIdsBySubject(subjects);
  const ownerMappings = Object.fromEntries(
    OWNERS.map((o) => [o, rows.filter((r) => r.subject === plan.owners[o].workosId).length]),
  ) as Record<Owner, number>;
  const access = {} as Record<Owner, z.infer<typeof Access>>;
  for (const owner of OWNERS) access[owner] = (await ctx.client("s", owner).usage()).body?.tasks ?? null;
  const upload = await uploadProbe(ctx);
  const allowance = loadAllowance(ctx.state);
  return PreflightFacts.parse({
    now: new Date().toISOString(),
    startup: {
      env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
      execArgv: process.execArgv,
      // eslint-disable-next-line turbo/no-undeclared-env-vars -- set by the package manager, not configuration.
      lifecycle: process.env.npm_lifecycle_event,
      envFileNames: envFileNames(),
      launcher: launcherArgv(),
    },
    stateDir: stateDirFacts(ctx.paths.dir),
    consent: ctx.state.consent,
    git: { porcelain: facts.porcelain, files: facts.files, branchHead: facts.branchHead, trialSha: plan.commits.p2 },
    deployments,
    database: {
      branchUrl: ctx.secrets.read("branch-db-url"),
      productionUrl: `postgresql://${ctx.secrets.read("production-db-host")}/`,
      latestMigration: await db.latestMigration(),
      expectedMigration: newestMigration(await migrationsAt(plan.commits.p2)) ?? "",
      foreignActiveRuns: await db.foreignActiveRuns(),
      ownerMappings,
    },
    blob: { prefix: plan.prefix, objects: (await ctx.blob().listAll()).length, probe: `${plan.prefix}/` },
    allowance: {
      caps: ctx.state.consent.caps,
      trialUsed: trialUse(allowance, ctx.records()),
      teamUsed: latestTeam(allowance),
      workflowUnitsUsedToday: await db.workflowUnitsUsed(),
      workflowUnitLimit: workflowUnitLimit(),
      prOpen: (await openPullRequests()).length > 0,
    },
    access,
    upload,
    previewEnvNames: await previewEnvNames(),
  });
}

/** Item 8: a 2 KB TXT upload as A parses, which proves the in-deployment bypass. */
async function uploadProbe(ctx: TrialContext) {
  const client = ctx.client("s", "A");
  const thread = await client.createThread("Trial upload check");
  const text = `Trial upload check ${randomUUID()}\n${"synthetic line\n".repeat(140)}`;
  const uploaded = await client.uploadChatFile(thread, "trial-upload.txt", new TextEncoder().encode(text));
  await client.deleteThread(thread);
  return { status: uploaded.status, body: uploaded.body };
}

/** Records H0's allowance snapshot: Firecrawl credits, and `vercel usage` where it answers. */
async function snapshotAllowance(ctx: TrialContext) {
  const at = new Date().toISOString();
  const remaining = await firecrawlCredits(ctx.secrets.read("firecrawl-api-key"));
  recordSnapshot(ctx.state, { at, source: "firecrawl-api", team: { firecrawlCredits: FIRECRAWL_MONTH - remaining } });
  const fromVercel = await usage().then(teamFromVercelUsage).catch(() => ({}));
  if (Object.keys(fromVercel).length) recordSnapshot(ctx.state, { at, source: "vercel-usage", team: fromVercel });
  return { firecrawlRemaining: remaining, vercelMetrics: Object.keys(fromVercel).length };
}

export async function runPreflight(ctx: TrialContext): Promise<boolean> {
  const allowance = await snapshotAllowance(ctx);
  const facts = await collectPreflight(ctx);
  const refusals = evaluatePreflight(facts);
  for (const refusal of refusals) ctx.say(refusal.message);
  const team = latestTeam(loadAllowance(ctx.state));
  const missing = TRIAL_METRICS.filter((m) => TEAM_ALLOWANCES[m] !== undefined && team[m] === undefined);
  if (missing.length)
    ctx.say(`Allowance snapshot lacks ${missing.join(", ")}: record them with allowance record --from <file> (owner step O-2).`);
  ctx.say(`Workflow units left today: ${facts.allowance.workflowUnitLimit - facts.allowance.workflowUnitsUsedToday}`);
  ctx.say(`Firecrawl credits left this month: ${allowance.firecrawlRemaining}`);
  ctx.say("H0 item 10 (minRetention on a preview): proven locally by tests/workflows/start-retention.test.ts; not repeated.");
  ctx.log("preflight", { refusals: refusals.map((r) => r.code) });
  if (!refusals.length) ctx.say("Preflight passed.");
  return refusals.length === 0;
}

// --- dry run ---------------------------------------------------------------------------------

/** The operator messages of WP6 §6.6, by the code of the refusal (or warning) that prints them. */
export const SECTION_6_6 = [
  "env", "deployment", "dbHost", "foreignRuns", "dirtyTree", "consent", "stateDir", "ownerAccess",
  "budget", "sweepWindow", "blobPath", "primaryPause", "activeRun", "readerStop",
] as const;

const Case = z.discriminatedUnion("gate", [
  z.object({ name: z.string(), gate: z.literal("preflight"), patch: z.record(z.string(), z.unknown()), expect: z.string().nullable() }),
  z.object({
    name: z.string(),
    gate: z.literal("primary"),
    failures: z.array(z.object({ status: z.number().nullable(), usageLimit: z.boolean().optional() }).nullable()),
    expect: z.string().nullable(),
  }),
  z.object({ name: z.string(), gate: z.literal("activeRun"), runId: z.string(), active: z.boolean(), expect: z.string().nullable() }),
  /** The driver's own pure pieces the live paths depend on (parsers, accounting, gates in use). */
  z.object({
    name: z.string(),
    gate: z.literal("unit"),
    check: z.enum(Object.keys(SELF_CHECKS) as [SelfCheck, ...SelfCheck[]]),
    input: z.unknown(),
    expect: z.string(),
  }),
  z.object({
    name: z.string(),
    gate: z.literal("reader"),
    pages: z.array(
      z.object({
        url: z.string(),
        title: z.string(),
        titleAliases: z.array(z.string()),
        version: z.string().nullable(),
        person: z.string().nullable(),
      }),
    ),
    reads: z.array(z.object({ reader: z.enum(["jina", "firecrawl"]), url: z.string(), ok: z.boolean(), content: z.string() })),
    expect: z.string().nullable(),
  }),
]);
const Cases = z.object({ schema: z.literal(1), cases: z.array(Case).min(1) });

function merge(base: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  if (base === null || typeof base !== "object" || Array.isArray(base)) return patch;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) out[key] = merge(out[key], value);
  return out;
}

/** The messages a case produces through the driver's own gates. */
async function produced(testCase: z.infer<typeof Case>, base: unknown): Promise<Refusal[]> {
  switch (testCase.gate) {
    case "unit":
      return [{ code: `unit.${testCase.check}`, message: await SELF_CHECKS[testCase.check](testCase.input) }];
    case "preflight":
      return evaluatePreflight(PreflightFacts.parse(merge(base, testCase.patch)));
    case "primary": {
      const watch = new PrimaryWatch();
      const out: Refusal[] = [];
      for (const failure of testCase.failures) {
        const refusal = watch.observe(failure);
        if (refusal) out.push(refusal);
      }
      return out.slice(-1);
    }
    case "activeRun": {
      const warning = activeRunWarning(testCase.runId, testCase.active);
      return warning ? [{ code: "activeRun", message: warning }] : [];
    }
    case "reader": {
      const refusal = readerGate(conformance(testCase.reads, testCase.pages));
      return refusal ? [refusal] : [];
    }
  }
}

/**
 * `preflight --dry-run`: every case must produce exactly its expected message (or none), and
 * together the cases must produce every message of WP6 §6.6. No network, database or state.
 */
export async function dryRun(fixturesDir = join(DRIVER_ROOT, "fixtures", "preflight")): Promise<boolean> {
  const base: unknown = JSON.parse(readFileSync(join(fixturesDir, "base.json"), "utf8"));
  PreflightFacts.parse(base);
  const files = existsSync(fixturesDir) ? readdirSync(fixturesDir).filter((f) => f.startsWith("cases") && f.endsWith(".json")).sort() : [];
  let ok = true;
  const covered = new Set<string>();
  for (const file of files) {
    for (const testCase of Cases.parse(JSON.parse(readFileSync(join(fixturesDir, file), "utf8"))).cases) {
      const messages = await produced(testCase, base).catch((error: unknown) => [
        { code: "error", message: `threw: ${error instanceof Error ? error.message : String(error)}` },
      ]);
      const got = messages.map((m) => m.message);
      const pass = testCase.expect === null ? got.length === 0 : got.length === 1 && got[0] === testCase.expect;
      if (pass) for (const m of messages) covered.add(m.code);
      ok &&= pass;
      console.log(`${pass ? "ok  " : "FAIL"} ${testCase.name}${pass ? "" : `\n     expected: ${testCase.expect ?? "(no message)"}\n     got:      ${got.join(" || ") || "(no message)"}`}`);
    }
  }
  const missing = SECTION_6_6.filter((code) => !covered.has(code));
  if (missing.length) {
    ok = false;
    console.log(`FAIL coverage: no case produced ${missing.join(", ")}`);
  } else console.log(`ok   coverage: all ${SECTION_6_6.length} messages of WP6 §6.6 produced exactly`);
  return ok;
}
