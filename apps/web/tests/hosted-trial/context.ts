/**
 * The trial context every subcommand and scenario shares: the loaded state, the event log, the
 * run records, clients scoped to trial deployments, the branch database and Blob, and the gates
 * that print the operator messages of WP6 §6.6. The gates are pure functions over facts, so the
 * preflight dry run feeds them fixture facts through the same code the live paths use.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkBlockBudget,
  checkConsent,
  checkDeployment,
  checkFirecrawl,
  checkForeignRuns,
  checkPrimaryFailures,
  checkSweepWindow,
  FIRECRAWL_MONTH_RESERVE,
  MESSAGES,
  TEAM_ALLOWANCES,
  type DeploymentFacts,
  type Refusal,
  type TrialMetric,
} from "@/evals/hosted/guards";
import { RunRecord, TtfoSample } from "@/evals/hosted/metrics";
import { LiveSpecs, specKey, type SpecKey } from "@/evals/hosted/specs";
import liveSpecsJson from "@/evals/hosted/live-specs.json";
import { buildBudget, BLOCKS, loadAllowance, latestTeam, trialUse, workflowUnitLimit, type BlockCode, type Estimate } from "./allowance";
import { TrialBlob } from "./blob";
import {
  DRIVER_MESSAGES,
  ensurePrivateDir,
  isRefusal,
  loadState,
  savePlan,
  writeJson,
  type ConsentScenario,
  type Deployment,
  type Owner,
  type Profile,
  type TrialState,
} from "./config";
import { TrialDb } from "./db";
import { AppClient, cookieHeader, internalGet, internalPost, scopedFetch, type ScopedFetch } from "./http";
import { ownerIds, sessionFile } from "./owners";
import { firecrawlCredits, jinaRead, factsPresent, type ReaderRead } from "./readers";
import { SecretStore } from "./secrets";
import { gitFacts, inspect, openPullRequests, type PullRequestFacts } from "./vercel";

/** The month's Firecrawl allowance (`guards.TEAM_ALLOWANCES`). */
export const FIRECRAWL_MONTH = TEAM_ALLOWANCES.firecrawlCredits ?? 1_000;

export class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.message);
  }
}

/** Throws a refusal so a block stops where the check failed. */
export function enforce(refusal: Refusal | null) {
  if (refusal) throw new Refused(refusal);
}

// --- pure gates (WP6 §6.6), shared by the live paths and the dry run --------------------------

export function gateScenario(consent: { scenarios: readonly string[]; expiresAt: string }, scenario: ConsentScenario, now: Date) {
  return checkConsent(consent, scenario, now);
}

export type BlockFacts = {
  block: BlockCode;
  caps: Readonly<Record<TrialMetric, number>>;
  trialUsed: Estimate;
  teamUsed: Estimate;
  workflowUnitsUsedToday: number;
  workflowUnitLimit: number;
  now: Date;
  prOpen: boolean;
  /** Firecrawl blocks only: credits the trial spent and the month's remainder. */
  firecrawl: { spent: number; monthRemaining: number } | null;
  /** The block runs Jina-only instead (§3.5: under 300 credits left, H1 runs on `s`). */
  firecrawlSkipped?: boolean;
};

/** A block's estimate, without its Firecrawl part when it runs Jina-only. */
function blockSpec(code: BlockCode, firecrawlSkipped: boolean) {
  const spec = BLOCKS[code];
  if (!firecrawlSkipped || !spec.firecrawl) return spec;
  const { firecrawlCredits: _credits, ...estimate } = spec.estimate;
  return { ...spec, estimate, firecrawl: false };
}

/** Before a block: every allowance has room for twice its estimate, Firecrawl stays under its
 * stop, and the block ends before the 04:17 UTC preview sweep unless a pull request is open. */
export function gateBlock(facts: BlockFacts): Refusal | null {
  const spec = blockSpec(facts.block, facts.firecrawlSkipped === true);
  const budget = buildBudget({
    block: spec,
    caps: facts.caps,
    trialUsed: facts.trialUsed,
    teamUsed: facts.teamUsed,
    workflowUnitsUsedToday: facts.workflowUnitsUsedToday,
    workflowUnitLimit: facts.workflowUnitLimit,
  });
  return (
    checkBlockBudget(budget) ??
    (spec.firecrawl
      ? facts.firecrawl
        ? checkFirecrawl(facts.firecrawl.spent, facts.firecrawl.monthRemaining)
        : { code: "budget", message: MESSAGES.budget("firecrawlCredits") }
      : null) ??
    checkSweepWindow(facts.now, spec.estimateMs, facts.prOpen)
  );
}

/**
 * WP6 §3.5: with fewer than 300 Firecrawl credits left in the month, Firecrawl blocks are skipped
 * and H1 runs on `s` (Jina only), so production keeps its credits. Otherwise H1 runs on `s-fc`.
 */
export function h1Route(monthRemaining: number): { profile: "s" | "s-fc"; firecrawlSkipped: boolean } {
  return monthRemaining < FIRECRAWL_MONTH_RESERVE ? { profile: "s", firecrawlSkipped: true } : { profile: "s-fc", firecrawlSkipped: false };
}

/**
 * The draft pull request the trial opened for a window across 04:17 UTC (§9.2 item 3): a draft
 * opened after the trial was prepared, newest first. Any other open pull request of the branch
 * (someone's real one) still keeps the previews, but teardown never closes it.
 */
export function trialPullRequest(open: readonly PullRequestFacts[], trialCreatedAt: string): number | null {
  const since = Date.parse(trialCreatedAt);
  const drafts = open
    .filter((pr) => pr.isDraft && Date.parse(pr.createdAt) >= since)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return drafts[0]?.number ?? null;
}

/** Before every sweep (WP6 §3.2): no unfinished run of another owner in the branch copy. */
export const gateSweep = (foreignActiveRuns: number) => checkForeignRuns(foreignActiveRuns);

/** Trial deployments: a ready preview of the branch at the planned commit, branch frozen. */
export const gateDeployment = (facts: DeploymentFacts, expect: { sha: string; branchHead: string; trialSha: string }) =>
  checkDeployment(facts, expect);

/** Three consecutive primary 429 or usage-limit failures pause the trial (WP6 §3.8). */
export class PrimaryWatch {
  private readonly recent: { status: number | null; usageLimit?: boolean }[] = [];
  observe(failure: { status: number | null; usageLimit?: boolean } | null): Refusal | null {
    // A success breaks the run of failures.
    this.recent.push(failure ?? { status: 200 });
    return checkPrimaryFailures(this.recent);
  }
}

/** PI (WP6 §5): a run still active when its payloads are inspected gets the warning. */
export function activeRunWarning(runId: string, active: boolean): string | null {
  return active ? MESSAGES.activeRun(runId) : null;
}

/** RC (WP6 §5): the first candidate a reader failed stops the trial. */
export function readerGate(results: readonly { url: string; reader: "jina" | "firecrawl"; conforms: boolean }[]): Refusal | null {
  const failed = results.find((r) => !r.conforms);
  return failed ? { code: "readerStop", message: MESSAGES.readerStop(failed.url, failed.reader) } : null;
}

/** Whether a reader read conforms to §4.1 for a key page (2xx content holding every fact). */
export function readConforms(read: ReaderRead, page: Parameters<typeof factsPresent>[1] | null): boolean {
  if (!read.ok) return false;
  return page ? factsPresent(read.content, page).ok : true;
}

// --- the live context -------------------------------------------------------------------------

/** Which consent entry and allowance block each scenario code belongs to. */
export const SCENARIO_CODES = {
  h0b: { consent: "H0b", block: "H0b", profiles: ["s"] },
  h1: { consent: "H1", block: "H1", profiles: ["s-fc"] },
  h2: { consent: "H2", block: "H2", profiles: ["s"] },
  h3: { consent: "H3", block: "H3", profiles: ["s", "s-badfc", "down"] },
  h4: { consent: "H4", block: "H4", profiles: ["s", "p"] },
  h5: { consent: "H5", block: "H5", profiles: ["s"] },
  h6: { consent: "H6", block: "H6", profiles: ["tools"] },
  h6l: { consent: "H6L", block: "H6L", profiles: ["tools-long"] },
  h7a: { consent: "H7a", block: "H7", profiles: ["tools"] },
  h7b: { consent: "H7b", block: "H7", profiles: ["tools"] },
  h7c: { consent: "H7c", block: "H7", profiles: ["tools"] },
  h8: { consent: "H8", block: "H8", profiles: ["old", "s"] },
  h9: { consent: "H9", block: "H9", profiles: ["tools"] },
  h10: { consent: "H10", block: "H10", profiles: ["s"] },
  l1: { consent: "L1", block: "L1", profiles: ["s"] },
  l2: { consent: "L2", block: "L2", profiles: ["s"] },
  l3: { consent: "L3", block: "L3", profiles: ["s"] },
  l4: { consent: "L4", block: "L4", profiles: ["auto"] },
  l5b: { consent: "L5b", block: "L5b", profiles: ["spec"] },
} as const satisfies Record<string, { consent: ConsentScenario; block: BlockCode; profiles: readonly Profile[] }>;
export type ScenarioCode = keyof typeof SCENARIO_CODES;

export class TrialContext {
  readonly secrets: SecretStore;
  readonly primary = new PrimaryWatch();
  private database: TrialDb | null = null;
  private blobStore: TrialBlob | null = null;

  private constructor(readonly state: TrialState) {
    this.secrets = new SecretStore(state.paths.secrets);
  }

  static load(trialId: string): TrialContext | Refusal {
    const state = loadState(trialId);
    return isRefusal(state) ? state : new TrialContext(state);
  }

  get plan() {
    return this.state.plan;
  }
  get paths() {
    return this.state.paths;
  }

  /** events.jsonl: what the driver did, with IDs and counts only (no secrets, canaries or e-mail). */
  log(kind: string, data: Record<string, unknown> = {}) {
    ensurePrivateDir(this.paths.dir);
    appendFileSync(this.paths.events, `${JSON.stringify({ at: new Date().toISOString(), kind, ...data })}\n`, { mode: 0o600 });
  }

  say(line: string) {
    console.log(line);
  }

  deployment(profile: Profile): Deployment {
    const deployment = this.plan.deployments[profile];
    if (!deployment) throw new Refused({ code: "noDeployment", message: DRIVER_MESSAGES.noDeployment(profile) });
    return deployment;
  }

  private bypass(): string | null {
    return this.secrets.readOptional("bypass");
  }

  /** The bypass-only fetch for a deployment's internal routes. */
  internal(profile: Profile): ScopedFetch {
    return scopedFetch(new URL(this.deployment(profile).url).origin, { bypass: this.bypass(), cookies: null });
  }

  /** An owner's client on a profile's deployment, with the session that owner signed in there. */
  client(profile: Profile, owner: Owner): AppClient {
    const origin = new URL(this.deployment(profile).url).origin;
    const cookies = cookieHeader(sessionFile(this.state, profile, owner), origin);
    if (!cookies) throw new Error(`Owner ${owner} has not signed in on ${profile} (run users sign-in --profile ${profile})`);
    return new AppClient(origin, scopedFetch(origin, { bypass: this.bypass(), cookies }), profile);
  }

  async db(): Promise<TrialDb> {
    if (this.database) return this.database;
    const opened = TrialDb.open(this.secrets, ownerIds(this.state));
    if (isRefusal(opened)) throw new Refused(opened);
    this.database = opened;
    return opened;
  }

  blob(): TrialBlob {
    this.blobStore ??= new TrialBlob(this.secrets, this.plan.prefix);
    return this.blobStore;
  }

  async close() {
    await this.database?.close();
    this.database = null;
  }

  /** The grading key (refused while live-specs.json is provisional). */
  key(): SpecKey {
    return specKey(liveSpecsJson, this.plan.trialId);
  }

  // --- records ---

  saveRecord(record: RunRecord) {
    const parsed = RunRecord.parse(record);
    writeJson(join(this.paths.runs, `${parsed.scenario}-${parsed.sample}${parsed.pair ? `-p${parsed.pair}` : ""}-${parsed.runId}.json`), parsed);
    this.log("record", { scenario: parsed.scenario, sample: parsed.sample, runId: parsed.runId, state: parsed.state, status: parsed.status });
  }

  records(): RunRecord[] {
    if (!existsSync(this.paths.runs)) return [];
    return readdirSync(this.paths.runs)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => RunRecord.parse(JSON.parse(readFileSync(join(this.paths.runs, name), "utf8"))));
  }

  private readonly reserved = new Map<string, number>();

  /** The next sample number of a scenario (a retry adds a sample, §6.5). Runs started together
   * (W30's two owners, an L round) each get their own number. */
  nextSample(scenario: RunRecord["scenario"], pair: number | null = null): number {
    const key = `${scenario}:${pair ?? ""}`;
    const recorded = this.records().filter((r) => r.scenario === scenario && r.pair === pair).length;
    const next = Math.max(recorded, this.reserved.get(key) ?? 0) + 1;
    this.reserved.set(key, next);
    return next;
  }

  saveSamples(name: string, rows: readonly unknown[]) {
    ensurePrivateDir(this.paths.samples);
    for (const row of rows) appendFileSync(join(this.paths.samples, `${name}.jsonl`), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }

  ttfoSamples(): TtfoSample[] {
    const file = join(this.paths.samples, "ttfo.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => TtfoSample.parse(JSON.parse(line)));
  }

  // --- gates in use ---

  /** Consent, deployments, allowances, the sweep window, Firecrawl and drift, before a block.
   * Returns the profiles the block runs on (H1 moves to `s` below the Firecrawl reserve). */
  async beforeBlock(code: ScenarioCode, options: { firecrawlSpent?: number } = {}): Promise<{ profiles: readonly Profile[] }> {
    const entry = SCENARIO_CODES[code];
    const now = new Date();
    enforce(gateScenario(this.state.consent, entry.consent, now));
    let profiles: readonly Profile[] = entry.profiles;
    let firecrawlSkipped = false;
    let remaining: number | null = null;
    if (BLOCKS[entry.block].firecrawl) {
      remaining = await firecrawlCredits(this.secrets.read("firecrawl-api-key"));
      if (code === "h1") {
        const route = h1Route(remaining);
        profiles = [route.profile];
        firecrawlSkipped = route.firecrawlSkipped;
        if (firecrawlSkipped) {
          this.log("h1.route", { profile: route.profile, reason: "firecrawl month reserve", remaining });
          this.say(`Fewer than ${FIRECRAWL_MONTH_RESERVE} Firecrawl credits left this month: H1 runs on s (Jina only).`);
        }
      }
    }
    const git = await gitFacts();
    for (const profile of profiles) {
      const deployment = this.deployment(profile);
      const facts = await inspect(deployment.url);
      const sha = profile === "old" ? this.plan.commits.p1 : this.plan.commits.p2;
      enforce(gateDeployment(facts, { sha, branchHead: git.branchHead, trialSha: this.plan.commits.p2 }));
    }
    const db = await this.db();
    const file = loadAllowance(this.state);
    const spec = BLOCKS[entry.block];
    let firecrawl: BlockFacts["firecrawl"] = null;
    if (spec.firecrawl && !firecrawlSkipped && remaining !== null) {
      const spent = options.firecrawlSpent ?? this.firecrawlSpent(remaining);
      // Without H0's reading the spend is unknown, and gateBlock refuses the block.
      firecrawl = spent === null ? null : { spent, monthRemaining: remaining };
    }
    const pullRequests = await openPullRequests();
    const draft = trialPullRequest(pullRequests, this.plan.createdAt);
    if (draft !== null && this.plan.pullRequest === null) {
      // Teardown closes the draft pull request opened for a window across 04:17 UTC, and no other.
      this.plan.pullRequest = draft;
      savePlan(this.state);
    }
    enforce(
      gateBlock({
        block: entry.block,
        caps: this.state.consent.caps,
        trialUsed: trialUse(file, this.records()),
        teamUsed: latestTeam(file),
        workflowUnitsUsedToday: await db.workflowUnitsUsed(),
        workflowUnitLimit: workflowUnitLimit(),
        now,
        // Any open pull request of the branch keeps its previews across the sweep.
        prOpen: pullRequests.length > 0,
        firecrawl,
        firecrawlSkipped,
      }),
    );
    enforce(gateSweep(await db.foreignActiveRuns()));
    await this.driftCheck();
    this.log("block", { code, block: entry.block, profiles: profiles.join(",") });
    return { profiles };
  }

  /** Credits the trial spent: the month's use now less its use at the first reading (H0 or RC),
   * or null when no reading was recorded. */
  firecrawlSpent(remaining: number): number | null {
    const first = loadAllowance(this.state).snapshots.find(
      (s) => s.source === "firecrawl-api" && s.team.firecrawlCredits !== undefined,
    );
    if (!first) return null;
    return Math.max(0, FIRECRAWL_MONTH - remaining - first.team.firecrawlCredits!);
  }

  /** §4.1: one page re-checked through Jina per block, in rotation; a drifted page is excluded. */
  private async driftCheck() {
    const parsed = LiveSpecs.safeParse(liveSpecsJson);
    if (!parsed.success || parsed.data.status !== "frozen") {
      this.log("drift", { checked: false, reason: "key not frozen" });
      return;
    }
    const pages = parsed.data.pages;
    const blocks = existsSync(this.paths.events)
      ? readFileSync(this.paths.events, "utf8").split("\n").filter((l) => l.includes('"kind":"block"')).length
      : 0;
    const page = pages[blocks % pages.length]!;
    const read = await jinaRead(page.url, this.secrets.readOptional("jina-api-key"));
    const drifted = !readConforms(read, page);
    this.log("drift", { checked: true, url: page.url, drifted });
    if (drifted) this.say(`Excluded from grading: ${page.url} no longer states its frozen facts.`);
  }

  /** Posts one bounded recovery sweep on a deployment, after the foreign-runs gate. */
  async sweep(profile: Profile): Promise<{ status: number; claimed: number; started: number }> {
    const db = await this.db();
    enforce(gateSweep(await db.foreignActiveRuns()));
    const answer = await internalPost(this.internal(profile), "/api/internal/chat-run-dispatch", this.secrets.read("dispatch-secret"));
    const claimed = Number(answer.body?.claimed ?? 0);
    const started = Number(answer.body?.started ?? 0);
    this.log("sweep", { profile, status: answer.status, claimed, started });
    return { status: answer.status, claimed, started };
  }

  /** The daily maintenance route (storage outbox and recovery) with the branch CRON_SECRET. */
  async cron(profile: Profile) {
    const db = await this.db();
    enforce(gateSweep(await db.foreignActiveRuns()));
    const answer = await internalGet(this.internal(profile), "/api/cron/storage-cleanup", this.secrets.read("cron-secret"));
    this.log("cron", { profile, status: answer.status });
    return answer;
  }
}

/** Command-line options after the subcommand (`--name value` or a bare `--flag`). */
export type Options = Readonly<Record<string, string | true>>;

export function optionString(options: Options, name: string): string | undefined {
  const value = options[name];
  return typeof value === "string" ? value : undefined;
}

export function optionNumber(options: Options, name: string, fallback: number): number {
  const value = optionString(options, name);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} must be a number`);
  return parsed;
}

export function loadContext(trialId: string | null): TrialContext {
  if (!trialId) throw new Error("No trial: run prepare first, or pass --trial <id>");
  const loaded = TrialContext.load(trialId);
  if (isRefusal(loaded)) throw new Refused(loaded);
  return loaded;
}
