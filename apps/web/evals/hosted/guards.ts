/**
 * Every refusal the hosted-trial driver makes before it touches a deployment, a database, Blob or
 * an allowance (WP6 §3, §6.6; X13). Pure: callers pass the facts (environment, file modes,
 * `vercel inspect` fields, usage snapshots) and get back the exact operator message or null.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { TaskAccess } from "@/lib/chat-runs/choice";

export const TRIAL_PROJECT = "signloop";
export const TRIAL_BRANCH = "feat/persistent-agent";
export const BLOB_PREFIX = /^trial-[0-9a-f]{8}$/;

export type Refusal = { code: string; message: string };
const refuse = (code: string, message: string): Refusal => ({ code, message });

/** The operator-facing messages, exactly as WP6 §6.6 words them, plus the few it implies. */
export const MESSAGES = {
  env: (names: readonly string[]) =>
    `Refusing: production-style variables are set (${names.join(", ")}). Run with bun --no-env-file.`,
  deployment: (id: string, sha: string) =>
    `Refusing: deployment ${id} is not a preview of ${TRIAL_BRANCH} at ${sha}.`,
  dbHost: "Refusing: the branch database host matches production's.",
  dbUrl: "Refusing: the branch database URL is not a PostgreSQL URL.",
  foreignRuns: (n: number) =>
    `Refusing: ${n} active runs of other owners exist in the branch database. No sweep was sent.`,
  dirtyTree: "Refusing: the working tree has uncommitted changes. Trials deploy committed code only.",
  trackedEnv: (file: string) => `Refusing: ${file} is tracked by git. Only *.example env files may be.`,
  branchHead: (head: string, sha: string) =>
    `Refusing: the branch head ${head} is not the planned trial commit ${sha}.`,
  consent: (scenario: string) => `Refusing: consent.json does not list ${scenario} or has expired.`,
  stateDir: "Refusing: the state directory must be outside the repository and private to you.",
  ownerAccess: (owner: string) => `Refusing: owner ${owner} has no task access on this deployment.`,
  tasksPaused: (owner: string, reason: NonNullable<TaskAccess["paused"]>) =>
    `Refusing: owner ${owner} cannot start tasks on this deployment: ${
      reason === "closed" ? "starts are closed" : "today's Workflow allowance is used up"
    }.`,
  budget: (metric: string) => `Refusing: ${metric} leaves less than twice this block's estimate.`,
  sweepWindow:
    "Refusing: this block would still run at 04:17 UTC and no pull request is open for the branch.",
  blobPath: (path: string) => `Refusing: ${path} is outside the trial prefix.`,
  primaryPause: "Paused: the primary model failed three times in a row with a usage limit.",
  activeRun: (id: string) =>
    `Warning: run ${id} is still active. Its Workflow payloads are deleted when it ends; inspect it now.`,
  readerStop: (url: string, reader: "jina" | "firecrawl") =>
    `Stopped: reader conformance failed for ${url} through ${reader}. See rc.json.`,
  firecrawlStop: (spent: number) =>
    `Stopped: the trial has spent ${spent} Firecrawl credits, the hard stop is 100.`,
} as const;

// --- environment ------------------------------------------------------------------------------

/** Production-style variables (WP6 §3.7), plus the other credentials `.env.local` or a Vercel
 * pull can carry (Neon's `PG*`/`DATABASE_URL`, Google Calendar, Brave). */
const FORBIDDEN_ENV: readonly RegExp[] = [
  /^POSTGRES_/,
  /^PG(?:HOST|USER|PASSWORD|DATABASE)/,
  /^DATABASE_URL/,
  /^NEON_/,
  /^BLOB_READ_WRITE_TOKEN$/,
  /^BLOB_STORE_ID$/,
  /^VERCEL_OIDC_TOKEN$/,
  /^WORKOS_/,
  /^FIRECRAWL_API_KEY$/,
  /^JINA_API_KEY$/,
  /^CRON_SECRET$/,
  /^CHAT_TASK_\w*SECRET$/,
  /^CHAT_TOOL_APPROVAL_SECRET$/,
  /^ANTHROPIC_(?:API_KEY|AUTH_TOKEN)$/,
  /^PRIMARY_LLM_/,
  /^OPENROUTER_API_KEY$/,
  /^GEMINI_API_KEY$/,
  /^BRAVE_SEARCH_API_KEY$/,
  /^TAVILY_API_KEY$/,
  /^GOOGLE_CALENDAR_/,
  /^LANGFUSE_/,
  /^R2_/,
  /^WEB_PUSH_VAPID_PRIVATE_KEY$/,
];

/** The names of forbidden variables present in `env`, sorted (values are never read). */
export function forbiddenEnv(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env)
    .filter((name) => env[name] !== undefined && FORBIDDEN_ENV.some((p) => p.test(name)))
    .sort();
}

export function checkEnv(env: Readonly<Record<string, string | undefined>>): Refusal | null {
  const names = forbiddenEnv(env);
  return names.length ? refuse("env", MESSAGES.env(names)) : null;
}

// --- state directory --------------------------------------------------------------------------

/** The state directory is absolute, outside the repository, owned by this user, mode 700 (no
 * group or other bits). `mode` is `stat().mode`. */
export function checkStateDir(facts: {
  path: string;
  repoRoot: string;
  mode: number;
  ownerUid: number;
  uid: number;
}): Refusal | null {
  const inside = (() => {
    const rel = relative(resolve(facts.repoRoot), resolve(facts.path));
    // `..name` is a directory inside the repository whose name starts with two dots.
    const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
    return !outside;
  })();
  return !isAbsolute(facts.path) || inside || (facts.mode & 0o077) !== 0 || facts.ownerUid !== facts.uid
    ? refuse("stateDir", MESSAGES.stateDir)
    : null;
}

// --- database ---------------------------------------------------------------------------------

/** A Neon endpoint's host, with the pooler suffix removed so pooled and direct hosts compare. */
function endpointHost(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;
    const host = url.hostname.toLowerCase();
    return host ? host.replace(/^([^.]+)-pooler\./, "$1.") : null;
  } catch {
    return null;
  }
}

/** SQL goes only to the branch host, never production's (WP6 §3.2, §3.7). */
export function checkDbHost(branchUrl: string, productionUrl: string): Refusal | null {
  const branch = endpointHost(branchUrl);
  const production = endpointHost(productionUrl);
  if (!branch || !production) return refuse("dbUrl", MESSAGES.dbUrl);
  return branch === production ? refuse("dbHost", MESSAGES.dbHost) : null;
}

/** No sweep while the branch copy holds an unfinished run of a non-trial owner (WP6 §3.2). */
export function checkForeignRuns(count: number): Refusal | null {
  return count === 0 ? null : refuse("foreignRuns", MESSAGES.foreignRuns(count));
}

// --- deployments and the working tree ---------------------------------------------------------

/** The fields `vercel inspect <url> --json` reports for a deployment. */
export type DeploymentFacts = {
  id: string;
  project: string;
  /** "production", "preview" or null (a preview). */
  target: string | null;
  ref: string | null;
  sha: string | null;
  readyState: string | null;
};

/** A trial deployment is a ready preview of the branch in `signloop` at the planned commit, and
 * the branch has not moved since `plan.json` (the freeze, WP6 §3.1). */
export function checkDeployment(
  deployment: DeploymentFacts,
  expect: { sha: string; branchHead: string; trialSha: string },
): Refusal | null {
  if (expect.branchHead !== expect.trialSha)
    return refuse("branchHead", MESSAGES.branchHead(expect.branchHead, expect.trialSha));
  const ok =
    deployment.project === TRIAL_PROJECT &&
    (deployment.target === null || deployment.target === "preview") &&
    deployment.ref === TRIAL_BRANCH &&
    deployment.sha === expect.sha &&
    deployment.readyState === "READY";
  return ok ? null : refuse("deployment", MESSAGES.deployment(deployment.id, expect.sha));
}

/** `git status --porcelain` must be empty. */
export function checkWorkingTree(porcelain: string): Refusal | null {
  return porcelain.trim() ? refuse("dirtyTree", MESSAGES.dirtyTree) : null;
}

/** `git ls-files` must show no `.env*` file except `*.example`. */
export function checkTrackedEnvFiles(files: readonly string[]): Refusal | null {
  const tracked = files.find((file) => {
    const name = file.split("/").at(-1) ?? "";
    return name.startsWith(".env") && !name.endsWith(".example");
  });
  return tracked ? refuse("trackedEnv", MESSAGES.trackedEnv(tracked)) : null;
}

// --- consent and access -----------------------------------------------------------------------

export function checkConsent(
  consent: { scenarios: readonly string[]; expiresAt: string },
  scenario: string,
  now: Date,
): Refusal | null {
  const expires = Date.parse(consent.expiresAt);
  return consent.scenarios.includes(scenario) && Number.isFinite(expires) && now.getTime() < expires
    ? null
    : refuse("consent", MESSAGES.consent(scenario));
}

/** On profile `s`, enrolled owners have task access (`GET /api/usage`'s `tasks`); C must not. Access
 * while new tasks are paused for everyone (starts closed, or the day's Workflow allowance used
 * up) would only have every start refused, so it is refused too. */
export function checkOwnerAccess(owner: string, tasks: TaskAccess | null | undefined): Refusal | null {
  if (!tasks) return refuse("ownerAccess", MESSAGES.ownerAccess(owner));
  if (tasks.paused) return refuse("tasksPaused", MESSAGES.tasksPaused(owner, tasks.paused));
  return null;
}

// --- Blob -------------------------------------------------------------------------------------

/** A Blob pathname or URL is under `/<prefix>/` (the prefix itself, for `list`, included). */
export function blobPathAllowed(pathOrUrl: string, prefix: string): boolean {
  if (!BLOB_PREFIX.test(prefix)) return false;
  let path = pathOrUrl.trim();
  if (/^https?:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      if (url.search || url.hash) return false;
      path = url.pathname;
    } catch {
      return false;
    }
  }
  if (path.includes("\\") || /%(?:2e|2f|5c)/i.test(path)) return false;
  const segments = path.replace(/^\/+/, "").split("/");
  if (segments.some((s, i) => (s === "" && i < segments.length - 1) || s === "." || s === ".."))
    return false;
  return segments[0] === prefix && (segments.length > 1 || path.replace(/^\/+/, "") === prefix);
}

export function checkBlobPath(pathOrUrl: string, prefix: string): Refusal | null {
  return blobPathAllowed(pathOrUrl, prefix) ? null : refuse("blobPath", MESSAGES.blobPath(pathOrUrl));
}

/** F7: a staged chat file lives in the private store under the prefix's `chat-workspace/`. */
export function chatWorkspaceUrlOk(url: string, prefix: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      BLOB_PREFIX.test(prefix) &&
      parsed.protocol === "https:" &&
      /^[a-z0-9]+\.private\.blob\.vercel-storage\.com$/i.test(parsed.hostname) &&
      !parsed.search &&
      new RegExp(`^/${prefix}/chat-workspace/[0-9a-f-]{36}$`).test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

// --- allowances (WP6 §3.8, X13) ---------------------------------------------------------------

export const TRIAL_METRICS = [
  "workflowEvents",
  "functionInvocations",
  "functionCpuHours",
  "functionGbHours",
  "sandboxCreations",
  "sandboxCpuMinutes",
  "neonComputeHours",
  "firecrawlCredits",
  "ngrokMegabytes",
  "ngrokRequests",
  "primaryCalls",
  "primaryInputTokens",
  "openrouterCallsToday",
] as const;
export type TrialMetric = (typeof TRIAL_METRICS)[number];

/** The design's per-metric trial caps (WP6 §3.8); `consent.json` records the approved values. */
export const DESIGN_TRIAL_CAPS: Readonly<Record<TrialMetric, number>> = Object.freeze({
  workflowEvents: 10_000,
  functionInvocations: 60_000,
  functionCpuHours: 1,
  functionGbHours: 60,
  sandboxCreations: 30,
  sandboxCpuMinutes: 30,
  neonComputeHours: 15,
  firecrawlCredits: 100,
  ngrokMegabytes: 300,
  ngrokRequests: 4_000,
  primaryCalls: 1_500,
  primaryInputTokens: 25_000_000,
  openrouterCallsToday: 40,
});

/** Allowances with a team-wide (or account) limit: their month-to-date remainder is checked too. */
export const TEAM_ALLOWANCES: Readonly<Partial<Record<TrialMetric, number>>> = Object.freeze({
  workflowEvents: 50_000,
  functionInvocations: 1_000_000,
  functionCpuHours: 4,
  functionGbHours: 360,
  sandboxCreations: 5_000,
  sandboxCpuMinutes: 300,
  neonComputeHours: 100,
  firecrawlCredits: 1_000,
  ngrokMegabytes: 1_024,
  ngrokRequests: 20_000,
  openrouterCallsToday: 50,
});

/** X13: a preview database's daily Workflow units. The app honours `CHAT_TASK_WORKFLOW_UNITS`
 * only on a preview and only as an integer 1-2000; otherwise 250. */
export const DAILY_WORKFLOW_UNITS = 250;
export const MAX_PREVIEW_WORKFLOW_UNITS = 2_000;
/** WP3 §2.8: the app refuses new starts once fewer than this many units are left today, so a
 * block's starts can use only the units above it. */
export const START_RESERVE_UNITS = 20;
export function previewWorkflowUnits(raw: string | undefined, vercelEnv: string | undefined): number {
  if (vercelEnv !== "preview" || raw === undefined || !/^\d+$/.test(raw.trim())) return DAILY_WORKFLOW_UNITS;
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_PREVIEW_WORKFLOW_UNITS
    ? value
    : DAILY_WORKFLOW_UNITS;
}

export type BlockBudget = {
  /** What the block is expected to use. A metric it uses must have a known remainder. */
  estimate: Partial<Record<TrialMetric, number>>;
  /** Each consent cap less the trial's use so far. */
  trialRemaining: Partial<Record<TrialMetric, number>>;
  /** Each team allowance less month-to-date use (or today's, for daily limits). */
  teamRemaining: Partial<Record<TrialMetric, number>>;
  /** The preview database's Workflow units today (bucket `workflow`): its limit, the units
   * used, and the block's estimate in units. The start reserve is not counted as room. */
  workflowUnits: { limit: number; usedToday: number; estimate: number };
};

/**
 * Refuses a block when a metric's remaining trial cap, the team's remaining allowance, or the
 * preview database's remaining Workflow units above the start reserve is under twice the
 * block's estimate (WP6 §3.8; X13). An unknown remainder refuses too: no room is assumed where
 * none was measured.
 */
export function checkBlockBudget(budget: BlockBudget): Refusal | null {
  for (const metric of TRIAL_METRICS) {
    const estimate = budget.estimate[metric] ?? 0;
    if (!(estimate > 0)) continue;
    const trial = budget.trialRemaining[metric];
    if (trial === undefined || trial < 2 * estimate) return refuse("budget", MESSAGES.budget(metric));
    if (metric in TEAM_ALLOWANCES) {
      const team = budget.teamRemaining[metric];
      if (team === undefined || team < 2 * estimate)
        return refuse("budget", MESSAGES.budget(`${metric} (team allowance)`));
    }
  }
  const { limit, usedToday, estimate } = budget.workflowUnits;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_PREVIEW_WORKFLOW_UNITS ||
    !Number.isFinite(usedToday) ||
    !Number.isFinite(estimate) ||
    limit - usedToday - START_RESERVE_UNITS < 2 * Math.max(estimate, 0)
  )
    return refuse("budget", MESSAGES.budget("workflowUnits"));
  return null;
}

/** Firecrawl: a hard stop at 100 credits spent; Firecrawl blocks run only while at least 300
 * of the month's credits remain (WP6 §3.5). */
export const FIRECRAWL_HARD_STOP = 100;
export const FIRECRAWL_MONTH_RESERVE = 300;
export function checkFirecrawl(spent: number, monthRemaining: number): Refusal | null {
  if (spent >= FIRECRAWL_HARD_STOP) return refuse("firecrawlStop", MESSAGES.firecrawlStop(spent));
  if (monthRemaining < FIRECRAWL_MONTH_RESERVE)
    return refuse("budget", MESSAGES.budget("firecrawlCredits (month reserve)"));
  return null;
}

/** Three consecutive primary failures with 429 or a usage-limit error pause the trial. */
export function checkPrimaryFailures(
  recent: readonly { status: number | null; usageLimit?: boolean }[],
): Refusal | null {
  const last = recent.slice(-3);
  return last.length === 3 && last.every((r) => r.status === 429 || r.usageLimit === true)
    ? refuse("primaryPause", MESSAGES.primaryPause)
    : null;
}

// --- the 04:17 UTC preview sweep (WP6 §3.9) ---------------------------------------------------

const SWEEP_MINUTE_OF_DAY = 4 * 60 + 17;
const SWEEP_CLEARANCE_MS = 30 * 60_000;
/** GitHub starts scheduled workflows late, often by tens of minutes: a block that starts this
 * soon after 04:17 may still meet the sweep. */
export const SWEEP_DELAY_MARGIN_MS = 90 * 60_000;

function lastAndNextSweep(now: Date) {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const today = day + SWEEP_MINUTE_OF_DAY * 60_000;
  return now.getTime() < today
    ? { last: today - 86_400_000, next: today }
    : { last: today, next: today + 86_400_000 };
}

/** True when a pull request is open for the branch, or the block ends at least 30 minutes
 * before the next 04:17 UTC and does not start within the sweep's delay margin after the last. */
export function sweepWindowOk(now: Date, estimateMs: number, prOpen: boolean): boolean {
  if (prOpen) return true;
  const { last, next } = lastAndNextSweep(now);
  const start = now.getTime();
  return start >= last + SWEEP_DELAY_MARGIN_MS && start + estimateMs <= next - SWEEP_CLEARANCE_MS;
}

export function checkSweepWindow(now: Date, estimateMs: number, prOpen: boolean): Refusal | null {
  return sweepWindowOk(now, estimateMs, prOpen) ? null : refuse("sweepWindow", MESSAGES.sweepWindow);
}
