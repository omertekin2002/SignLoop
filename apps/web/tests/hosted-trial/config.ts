/**
 * The hosted-trial driver's configuration: where its state lives, the shape of `plan.json` and
 * `consent.json`, the deployment profiles (WP6 §3.1, X13, X18) and the start-up refusal.
 *
 * Every refusal the driver prints comes from `evals/hosted/guards.ts` (WP6 §6.6) or, for the few
 * checks §6.6 does not word, from DRIVER_MESSAGES below.
 */
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { chmodSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  BLOB_PREFIX,
  checkStateDir,
  DESIGN_TRIAL_CAPS,
  forbiddenEnv,
  MESSAGES,
  TRIAL_BRANCH,
  TRIAL_METRICS,
  TRIAL_PROJECT,
  type Refusal,
} from "@/evals/hosted/guards";
import { OWNERS, PROFILES, SCENARIOS, type Scenario } from "@/evals/hosted/metrics";

export const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const REPO_ROOT = resolve(WEB_ROOT, "../..");
export const DRIVER_ROOT = join(WEB_ROOT, "tests", "hosted-trial");
export const STATE_ROOT = join(homedir(), ".local", "state", "signloop-trials");
export const CURRENT_FILE = join(STATE_ROOT, "current");
export { TRIAL_BRANCH, TRIAL_PROJECT };

/** P1 of H8 (WP6 §5): the last commit before WP2's checkpoint fields. */
export const P1_SHA = "841aed3f17a3a5c6b46ec2b41022d532514cd22e";

export type Owner = (typeof OWNERS)[number];
export type Profile = (typeof PROFILES)[number];
/** Task owners on every task profile; C is the negative control (WP6 §3.4). */
export const ENROLLED: readonly Owner[] = ["A", "B", "D", "E", "F"];

/** Checks WP6 §6.6 does not word, in the same style. */
export const DRIVER_MESSAGES = {
  startup:
    "Refusing: start the driver as bun --no-env-file run trial:hosted from apps/web, so no env file is loaded.",
  migration: (found: string | null, expected: string) =>
    `Refusing: the branch database's newest migration is ${found ?? "none"}, not ${expected}.`,
  ownerMapping: (owner: string) =>
    `Refusing: trial owner ${owner} does not map to exactly one application user.`,
  blobNotEmpty: (prefix: string) => `Refusing: the trial prefix ${prefix}/ already holds objects.`,
  upload: "Refusing: the 2 KB upload as owner A did not parse on this deployment.",
  langfuse: "Refusing: Preview has LANGFUSE_* variables, so previews would register tracing.",
  ownerUnexpected: (owner: string) => `Refusing: owner ${owner} has task access on this deployment and must not.`,
  workosKey: "Refusing: the WorkOS key in apps/web/.env.local is not a staging (sk_test_) key.",
  workosClient: "Refusing: the WorkOS client ID in apps/web/.env.local is not Preview's.",
  missingSecret: (name: string) => `Refusing: the secret ${name} is missing from the state directory.`,
  noDeployment: (profile: string) => `Refusing: profile ${profile} has no recorded deployment.`,
  stagingOnP1: (profile: string, bytes: number) =>
    `Refusing: a ${bytes}-byte upload through ${profile} would be staged by P1 outside the trial prefix; upload it through a P2 profile.`,
  controlsUnreachable: (status: number) =>
    `Refusing: the trial commit ships the operator route, but it answered ${status}; H8 stops before removing P1.`,
  notInspected: (runId: string, surface: string) =>
    `Not inspected: run ${runId}'s ${surface} listing held no payload fields, so it is recorded as not inspected, never as clean.`,
  ungraded: (count: number) =>
    `Refusing: ${count} completed or partial runs of graded scenarios have no grade and would stay pending; grade them or record them with exclude.`,
} as const;

/** The owner's decision of 16 December 2026 that approved the hosted trials (program.md). */
export const OWNER_DECISION_TEXT =
  "Previews: YES, deploy Vercel previews of feat/persistent-agent and run synthetic trials with the real model and readers (incl. 30/60-min workloads); delete previews afterwards.";

// --- start-up ---------------------------------------------------------------------------------

export type StartupFacts = {
  env: Readonly<Record<string, string | undefined>>;
  execArgv: readonly string[];
  /** `npm_lifecycle_event`: the package script that started the process. */
  lifecycle?: string | undefined;
  /** Names declared in apps/web's env files (values are never read here). */
  envFileNames: readonly string[];
  /**
   * The parent process's argv (the outer `bun … run trial:hosted`), from /proc on Linux; null
   * where it cannot be read, and then only the checks above apply.
   */
  launcher?: readonly string[] | null;
};

/** Whether the outer process was `bun --no-env-file run trial:hosted` (flag before `run`). */
export function launcherOk(argv: readonly string[]): boolean {
  const run = argv.indexOf("run");
  return (
    /^bun(\.exe)?$/.test(basename(argv[0] ?? "")) &&
    run > 0 &&
    argv.slice(1, run).includes("--no-env-file") &&
    argv[run + 1] === "trial:hosted"
  );
}

/**
 * What the driver guarantees at start (WP6 §3.7):
 * - its own process was started with `--no-env-file` by the `trial:hosted` script (the script
 *   runs `bun --no-env-file ./tests/hosted-trial/run.ts`, because Bun loads `.env.local` into a
 *   script's own process unless that process has the flag);
 * - on Linux, its parent is `bun --no-env-file run trial:hosted` (read from /proc; where the
 *   parent cannot be read this check does not run);
 * - the environment holds no production-style variable and no name an env file of apps/web
 *   declares (which would mean an env file was loaded somewhere up the chain).
 */
export function startupRefusal(facts: StartupFacts): Refusal | null {
  const fromFiles = facts.envFileNames.filter(
    (name) => facts.env[name] !== undefined && !["PATH", "HOME", "NODE_ENV"].includes(name),
  );
  const names = [...new Set([...forbiddenEnv(facts.env), ...fromFiles])].sort();
  if (names.length) return { code: "env", message: MESSAGES.env(names) };
  if (!facts.execArgv.includes("--no-env-file") || facts.lifecycle !== "trial:hosted")
    return { code: "startup", message: DRIVER_MESSAGES.startup };
  if (facts.launcher && !launcherOk(facts.launcher)) return { code: "startup", message: DRIVER_MESSAGES.startup };
  return null;
}

/** The parent process's argv from /proc (Linux), or null where it cannot be read. */
export function launcherArgv(): string[] | null {
  try {
    const raw = readFileSync(`/proc/${process.ppid}/cmdline`, "utf8");
    const argv = raw.split("\0").filter(Boolean);
    return argv.length ? argv : null;
  } catch {
    return null;
  }
}

/** Names of the variables apps/web's env files declare (names only). */
export function envFileNames(): string[] {
  const names = new Set<string>();
  for (const file of [".env", ".env.local", ".env.development", ".env.production", ".env.test"]) {
    const path = join(WEB_ROOT, file);
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (match) names.add(match[1]!);
    }
  }
  return [...names].sort();
}

// --- state layout -----------------------------------------------------------------------------

export function statePaths(dir: string) {
  return {
    dir,
    plan: join(dir, "plan.json"),
    consent: join(dir, "consent.json"),
    rc: join(dir, "rc.json"),
    rcSnapshots: join(dir, "rc"),
    candidateKey: join(dir, "live-specs.candidate.json"),
    events: join(dir, "events.jsonl"),
    runs: join(dir, "runs"),
    samples: join(dir, "samples"),
    workflow: join(dir, "workflow"),
    logs: join(dir, "logs"),
    privacy: join(dir, "privacy.json"),
    allowance: join(dir, "allowance.json"),
    summaryJson: join(dir, "summary.json"),
    summaryMd: join(dir, "summary.md"),
    secrets: join(dir, "secrets"),
    sessions: join(dir, "secrets", "sessions"),
  };
}
export type StatePaths = ReturnType<typeof statePaths>;

const HEX8 = /^[0-9a-f]{8}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const SHA = /^[0-9a-f]{40}$/;

export const Deployment = z.object({
  id: z.string().regex(/^dpl_[0-9A-Za-z]+$/),
  url: z.url(),
  sha: z.string().regex(SHA),
  createdAt: z.iso.datetime({ offset: true }),
  /** The variable names this deployment was built with (values are never stored). */
  variables: z.array(z.string()),
});
export type Deployment = z.infer<typeof Deployment>;

export const OwnerEntry = z.object({
  email: z.email(),
  /** WorkOS user ID (`user_…`), once created. */
  workosId: z.string().regex(/^user_[0-9A-Za-z]+$/).nullable(),
  /** Application user ID in the branch database, once looked up. */
  userId: z.string().min(1).nullable(),
});

export const Plan = z.object({
  schema: z.literal(1),
  trialId: z.string().regex(HEX8),
  createdAt: z.iso.datetime({ offset: true }),
  project: z.object({ name: z.literal(TRIAL_PROJECT), id: z.string().min(1), orgId: z.string().min(1) }),
  branch: z.literal(TRIAL_BRANCH),
  commits: z.object({ p1: z.string().regex(SHA), p2: z.string().regex(SHA) }),
  prefix: z.string().regex(BLOB_PREFIX),
  /** Preview's PRIMARY_LLM_MODEL (a Config variable), priced through prices.json. */
  primaryModel: z.string().min(1),
  /** One space (Jina-only), or the invalid key when Vercel refuses whitespace (WP6 §3.1). */
  firecrawlBlank: z.enum([" ", "invalid-trial-key"]),
  canaries: z.object({
    REQ: z.string().regex(HEX16),
    STEER: z.string().regex(HEX16),
    DOC: z.string().regex(HEX16),
    CHAT: z.string().regex(HEX16),
  }),
  owners: z.object(Object.fromEntries(OWNERS.map((o) => [o, OwnerEntry])) as Record<Owner, typeof OwnerEntry>),
  deployments: z.partialRecord(z.enum(PROFILES), Deployment),
  /** The gateway project's preview of the same push, removed at teardown. */
  gatewayDeployments: z.array(z.string().regex(/^dpl_[0-9A-Za-z]+$/)),
  /**
   * Every deployment the driver built or was given (`--url`, `--from`, each redeploy, also the
   * ones a later redeploy of the same profile replaced), so teardown removes all of them.
   */
  deploymentHistory: z.array(z.string().regex(/^dpl_[0-9A-Za-z]+$/)).default([]),
  planned: z.partialRecord(z.enum(SCENARIOS), z.number().int().nonnegative()),
  /** A draft pull request opened for a window that crosses 04:17 UTC (closed at teardown). */
  pullRequest: z.number().int().positive().nullable(),
});
export type Plan = z.infer<typeof Plan>;

/** The scenario names consent.json lists (WP6 §5, X17, X18). */
export const CONSENT_SCENARIOS = [
  "RC", "H0", "H0b", "H1", "H2", "H3", "H4", "H5", "H6", "H6L", "H7a", "H7b", "H7c",
  "H8", "H9", "H10", "L1", "L2", "L3", "L4", "L5b", "PI", "S1", "teardown",
] as const;
export type ConsentScenario = (typeof CONSENT_SCENARIOS)[number];

export const Consent = z.object({
  schema: z.literal(1),
  decision: z.string().min(20),
  decidedOn: z.iso.date(),
  scenarios: z.array(z.enum(CONSENT_SCENARIOS)).min(1),
  caps: z.object(Object.fromEntries(TRIAL_METRICS.map((m) => [m, z.number().nonnegative()])) as Record<
    (typeof TRIAL_METRICS)[number],
    z.ZodNumber
  >),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type Consent = z.infer<typeof Consent>;

/** Planned samples (WP6 §5, program §9.4); optional scenarios plan none. */
export const PLANNED: Partial<Record<Scenario, number>> = {
  H1: 1, H2a: 1, H2b: 1, H2c: 1, H3c: 1, "H3.W30": 2, "H3.W60": 2, H3x: 1, H3r: 1, H3f: 1,
  "H4.S": 8, "H4.P": 8, H5: 2, H6L: 1, H7a: 1, H7b: 1,
  "H8.T-a": 1, "H8.T-b": 1, "H8.T-c": 1, H9: 1, H10a: 1, H10b: 1, L1: 8, L2: 3, L3: 3,
};

export function defaultConsent(now: Date): Consent {
  return {
    schema: 1,
    decision: OWNER_DECISION_TEXT,
    decidedOn: "2026-12-16",
    scenarios: CONSENT_SCENARIOS.filter((s) => s !== "H6" && s !== "H7c" && s !== "L5b"),
    caps: { ...DESIGN_TRIAL_CAPS },
    expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
  };
}

// --- profiles (WP6 §3.1, X13, X18) ------------------------------------------------------------

/** A variable's value: literal, a generated secret by file name, or the owners list. */
export type VarValue = { literal: string } | { secret: string } | { owners: readonly Owner[] } | { firecrawlBlank: true };

/** Base set B: branch-scoped Preview variables of every task profile. */
export const BASE_SET: Readonly<Record<string, VarValue>> = Object.freeze({
  CHAT_TASK_STARTS: { literal: "1" },
  CHAT_TASK_WORKERS: { literal: "1" },
  CHAT_TASK_FILES: { literal: "1" },
  CHAT_TASK_OWNER_IDS: { owners: ENROLLED },
  CHAT_TASK_DISPATCH_SECRET: { secret: "dispatch-secret" },
  CRON_SECRET: { secret: "cron-secret" },
  CHAT_TOOL_APPROVAL_SECRET: { secret: "approval-secret" },
  CHAT_TASK_OPERATOR_SECRET: { secret: "operator-secret" },
  BLOB_KEY_PREFIX: { literal: "<prefix>" },
  FIRECRAWL_API_KEY: { firecrawlBlank: true },
  PRIMARY_LLM_MODEL: { literal: "<primaryModel>" },
  // X13: the preview database's daily Workflow units (the app honours it on previews only).
  CHAT_TASK_WORKFLOW_UNITS: { literal: "2000" },
});

const TOOLS: Record<string, VarValue> = {
  CHAT_TASK_COMPUTE: { literal: "1" },
  CHAT_TASK_BROWSER: { literal: "1" },
  CHAT_TASK_BROWSER_SESSIONS: { literal: "1" },
  CHAT_TASK_CONTRACTS: { literal: "1" },
  CHAT_TASK_APPROVALS: { literal: "1" },
};

export type ProfileSpec = {
  commit: "p1" | "p2";
  /** False: the git deployment itself, built with no branch variables (`p0`). */
  redeploy: boolean;
  /** Variables on top of B; `null` removes one of B. */
  changes: Readonly<Record<string, VarValue | null>>;
  base: boolean;
};

export const PROFILE_SPECS: Readonly<Record<Profile, ProfileSpec>> = Object.freeze({
  p0: { commit: "p2", redeploy: false, base: false, changes: {} },
  s: { commit: "p2", redeploy: true, base: true, changes: {} },
  "s-fc": { commit: "p2", redeploy: true, base: true, changes: { FIRECRAWL_API_KEY: null } },
  "s-badfc": { commit: "p2", redeploy: true, base: true, changes: { FIRECRAWL_API_KEY: { literal: "invalid-trial-key" } } },
  down: { commit: "p2", redeploy: true, base: true, changes: { PRIMARY_LLM_API_KEY: { literal: "invalid-trial-key" } } },
  p: { commit: "p2", redeploy: true, base: true, changes: { CHAT_TASK_PARALLEL_READS: { literal: "1" } } },
  auto: { commit: "p2", redeploy: true, base: true, changes: { CHAT_TASK_AUTO: { literal: "1" } } },
  tools: { commit: "p2", redeploy: true, base: true, changes: TOOLS },
  // X18: H6L's live long job; failing it keeps CHAT_TASK_LONG_JOBS off.
  "tools-long": { commit: "p2", redeploy: true, base: true, changes: { ...TOOLS, CHAT_TASK_LONG_JOBS: { literal: "1" } } },
  old: { commit: "p1", redeploy: true, base: true, changes: {} },
  spec: {
    commit: "p2",
    redeploy: true,
    base: true,
    changes: { CHAT_TASK_PARALLEL_READS: { literal: "1" }, CHAT_TASK_SPECIALISTS: { literal: "1" } },
  },
});

/** Every variable name a profile may set, for removal at teardown and the leftover check. */
export function allTrialVariables(): string[] {
  const names = new Set(Object.keys(BASE_SET));
  for (const spec of Object.values(PROFILE_SPECS)) for (const name of Object.keys(spec.changes)) names.add(name);
  return [...names].sort();
}

/** The variables of a profile, by name (`null`: absent). */
export function profileVariables(profile: Profile): Record<string, VarValue | null> {
  const spec = PROFILE_SPECS[profile];
  const vars: Record<string, VarValue | null> = Object.fromEntries(allTrialVariables().map((n) => [n, null]));
  if (spec.base) Object.assign(vars, BASE_SET);
  Object.assign(vars, spec.changes);
  return vars;
}

// --- files ------------------------------------------------------------------------------------

/** Creates a directory with mode 700 (and its parents, each made private). */
export function ensurePrivateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/** Writes a file with mode 600 atomically; refuses a symlink in its place. */
export function writePrivate(path: string, content: string | Uint8Array) {
  ensurePrivateDir(dirname(path));
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, content);
    if ((fstatSync(fd).mode & 0o077) !== 0) throw new Error(`${temp} is not private`);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

export function writeJson(path: string, value: unknown) {
  writePrivate(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** The state directory's facts for `guards.checkStateDir`. */
export function stateDirFacts(path: string) {
  const stat = statSync(path);
  return {
    path,
    repoRoot: REPO_ROOT,
    mode: stat.mode,
    ownerUid: stat.uid,
    uid: process.getuid?.() ?? -1,
  };
}

export function checkState(path: string): Refusal | null {
  if (!existsSync(path)) return { code: "stateDir", message: MESSAGES.stateDir };
  return checkStateDir(stateDirFacts(path));
}

export function currentTrialId(explicit: string | undefined): string | null {
  if (explicit) return HEX8.test(explicit) ? explicit : null;
  if (!existsSync(CURRENT_FILE)) return null;
  const id = readFileSync(CURRENT_FILE, "utf8").trim();
  return HEX8.test(id) ? id : null;
}

export type TrialState = { trialId: string; paths: StatePaths; plan: Plan; consent: Consent };

export function loadState(trialId: string): TrialState | Refusal {
  const paths = statePaths(join(STATE_ROOT, trialId));
  const refusal = checkState(paths.dir);
  if (refusal) return refusal;
  const plan = Plan.parse(readJson(paths.plan));
  const consent = Consent.parse(readJson(paths.consent));
  return { trialId, paths, plan, consent };
}

export function savePlan(state: TrialState) {
  writeJson(state.paths.plan, Plan.parse(state.plan));
}

export const isRefusal = (value: unknown): value is Refusal =>
  typeof value === "object" && value !== null && "code" in value && "message" in value;
