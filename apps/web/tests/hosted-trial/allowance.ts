/**
 * Allowances, quotas and block estimates (WP6 §3.8, X13). Snapshots of month-to-date team usage
 * go to `allowance.json`; the trial's own use is the change since H0's snapshot or the tally of
 * its run records, whichever is larger; each block is refused unless every metric it uses has at
 * least twice its estimate left (`guards.checkBlockBudget`), including the preview database's
 * Workflow units above the start reserve (bucket `workflow`).
 */
import { existsSync } from "node:fs";
import { z } from "zod";
import {
  previewWorkflowUnits,
  TEAM_ALLOWANCES,
  TRIAL_METRICS,
  type BlockBudget,
  type TrialMetric,
} from "@/evals/hosted/guards";
import type { RunRecord } from "@/evals/hosted/metrics";
import { BASE_SET, readJson, writeJson, type TrialState } from "./config";

export type Estimate = Partial<Record<TrialMetric, number>>;

const scale = (per: Estimate, runs: number): Estimate =>
  Object.fromEntries(Object.entries(per).map(([metric, value]) => [metric, (value ?? 0) * runs]));
const add = (...parts: Estimate[]): Estimate => {
  const total: Estimate = {};
  for (const part of parts)
    for (const [metric, value] of Object.entries(part) as [TrialMetric, number][]) total[metric] = (total[metric] ?? 0) + value;
  return total;
};

/** Per-run estimates (§3.8: about 60 Workflow events per short run, 200 per long run). */
const SHORT_RUN: Estimate = {
  workflowEvents: 60, functionInvocations: 400, functionCpuHours: 0.005, functionGbHours: 0.4,
  neonComputeHours: 0.25, primaryCalls: 25, primaryInputTokens: 400_000, ngrokRequests: 25, ngrokMegabytes: 3,
};
const LONG_RUN: Estimate = {
  workflowEvents: 200, functionInvocations: 1_500, functionCpuHours: 0.02, functionGbHours: 1.5,
  neonComputeHours: 1, primaryCalls: 60, primaryInputTokens: 1_500_000, ngrokRequests: 60, ngrokMegabytes: 8,
};
const CHAT: Estimate = { functionInvocations: 6, primaryCalls: 2, primaryInputTokens: 6_000, ngrokRequests: 2, ngrokMegabytes: 0.1 };
/** Workflow units per run, roughly one per five events (X13: ~5,000 events are over 1,000 units). */
const UNITS = { short: 12, long: 40 } as const;

export const BLOCK_CODES = [
  "H0", "H0b", "H1", "H2", "H3", "H4", "H5", "H6", "H6L", "H7", "H8", "H9", "H10", "L1", "L2", "L3", "L4", "L5b",
] as const;
export type BlockCode = (typeof BLOCK_CODES)[number];

export type Block = { estimate: Estimate; workflowUnits: number; estimateMs: number; firecrawl: boolean };

const block = (short: number, long: number, extra: Estimate, hours: number, firecrawl = false): Block => ({
  estimate: add(scale(SHORT_RUN, short), scale(LONG_RUN, long), extra),
  workflowUnits: short * UNITS.short + long * UNITS.long,
  estimateMs: hours * 3_600_000,
  firecrawl,
});

/** Each block's estimate and expected duration (WP6 §5 order; H3's probes and L4's chats included). */
export const BLOCKS: Readonly<Record<BlockCode, Block>> = Object.freeze({
  H0: block(0, 0, scale(CHAT, 1), 0.5),
  H0b: block(0, 0, scale(CHAT, 2), 0.25),
  H1: block(1, 0, { firecrawlCredits: 25 }, 0.75, true),
  H2: block(3, 0, {}, 2.5),
  H3: block(2, 6, add(scale(CHAT, 20), { openrouterCallsToday: 25 }), 4),
  H4: block(16, 0, {}, 5),
  H5: block(2, 0, {}, 1),
  H6: block(1, 0, { sandboxCreations: 3, sandboxCpuMinutes: 3 }, 0.75),
  H6L: block(1, 0, { sandboxCreations: 1, sandboxCpuMinutes: 4 }, 0.75),
  H7: block(2, 0, { sandboxCreations: 8, sandboxCpuMinutes: 8 }, 1.5),
  H8: block(2, 1, {}, 2),
  H9: block(1, 0, scale(CHAT, 3), 0.75),
  H10: block(0, 2, {}, 2),
  L1: block(8, 0, {}, 3),
  L2: block(3, 0, {}, 1.5),
  L3: block(3, 0, {}, 1.5),
  L4: block(0, 0, scale(CHAT, 48), 2),
  L5b: block(4, 0, {}, 2),
});

export const Snapshot = z.object({
  at: z.iso.datetime({ offset: true }),
  /** "owner" (O-2, read from the Usage page), "vercel-usage", "firecrawl-api", "journal". */
  source: z.string().min(1),
  /** Month-to-date use (today's, for daily limits) per metric, team-wide. */
  team: z.partialRecord(z.enum(TRIAL_METRICS), z.number().nonnegative()),
});
export type Snapshot = z.infer<typeof Snapshot>;

export const AllowanceFile = z.object({
  schema: z.literal(1),
  /** H0's snapshot first; later ones at block boundaries. */
  snapshots: z.array(Snapshot),
});
export type AllowanceFile = z.infer<typeof AllowanceFile>;

export function loadAllowance(state: TrialState): AllowanceFile {
  return existsSync(state.paths.allowance)
    ? AllowanceFile.parse(readJson(state.paths.allowance))
    : { schema: 1, snapshots: [] };
}

export function recordSnapshot(state: TrialState, snapshot: Snapshot) {
  const file = loadAllowance(state);
  file.snapshots.push(Snapshot.parse(snapshot));
  writeJson(state.paths.allowance, file);
}

/** The latest known value of each metric across snapshots. */
export function latestTeam(file: AllowanceFile): Estimate {
  const latest: Estimate = {};
  for (const snapshot of file.snapshots) Object.assign(latest, snapshot.team);
  return latest;
}

/** The trial's use per metric: Σ of its run records, or the team's change since the first
 * snapshot that measured the metric, whichever is larger. */
export function trialUse(file: AllowanceFile, records: readonly RunRecord[]): Estimate {
  const tally: Estimate = {
    workflowEvents: records.reduce((n, r) => n + r.resources.workflowEvents, 0),
    firecrawlCredits: records.reduce((n, r) => n + r.resources.firecrawlCredits, 0),
    functionCpuHours: records.reduce((n, r) => n + r.resources.functionCpuHours, 0),
    functionGbHours: records.reduce((n, r) => n + r.resources.functionGbHours, 0),
    sandboxCpuMinutes: records.reduce((n, r) => n + r.resources.sandboxSeconds / 60, 0),
    primaryCalls: records.reduce((n, r) => n + r.attempts.filter((a) => a.inputTokens > 0).length, 0),
    primaryInputTokens: records.reduce((n, r) => n + r.attempts.reduce((m, a) => m + a.inputTokens, 0), 0),
  };
  const first: Estimate = {};
  for (const snapshot of file.snapshots)
    for (const [metric, value] of Object.entries(snapshot.team) as [TrialMetric, number][])
      if (first[metric] === undefined) first[metric] = value;
  const latest = latestTeam(file);
  const use: Estimate = {};
  for (const metric of TRIAL_METRICS) {
    const delta = first[metric] !== undefined && latest[metric] !== undefined ? latest[metric]! - first[metric]! : 0;
    use[metric] = Math.max(delta, tally[metric] ?? 0);
  }
  return use;
}

/** X13: the preview database's daily Workflow units, as base set B sets them. */
export function workflowUnitLimit(): number {
  const value = BASE_SET.CHAT_TASK_WORKFLOW_UNITS;
  return previewWorkflowUnits(value && "literal" in value ? value.literal : undefined, "preview");
}

/**
 * The facts `checkBlockBudget` reads (pure): the consent caps less the trial's use, the team
 * allowances less month-to-date use (an unmeasured metric stays unknown, which refuses), and the
 * Workflow units.
 */
export function buildBudget(input: {
  block: Block;
  caps: Readonly<Record<TrialMetric, number>>;
  trialUsed: Estimate;
  teamUsed: Estimate;
  workflowUnitsUsedToday: number;
  workflowUnitLimit: number;
}): BlockBudget {
  const trialRemaining: Estimate = {};
  const teamRemaining: Estimate = {};
  for (const metric of TRIAL_METRICS) {
    trialRemaining[metric] = input.caps[metric] - (input.trialUsed[metric] ?? 0);
    const allowance = TEAM_ALLOWANCES[metric];
    const used = input.teamUsed[metric];
    if (allowance !== undefined && used !== undefined) teamRemaining[metric] = allowance - used;
  }
  return {
    estimate: input.block.estimate,
    trialRemaining,
    teamRemaining,
    workflowUnits: {
      limit: input.workflowUnitLimit,
      usedToday: input.workflowUnitsUsedToday,
      estimate: input.block.workflowUnits,
    },
  };
}

/** Best effort: month-to-date figures `vercel usage --json` reports, by the names it uses. */
export function teamFromVercelUsage(raw: unknown): Estimate {
  const found: Estimate = {};
  const want: [TrialMetric, RegExp][] = [
    ["workflowEvents", /workflow.*(event|step)/i],
    ["functionInvocations", /function.*invocation/i],
    ["functionCpuHours", /active.?cpu/i],
    ["functionGbHours", /(provisioned.?memory|gb.?h)/i],
    ["sandboxCreations", /sandbox.*creat/i],
    ["sandboxCpuMinutes", /sandbox.*cpu/i],
  ];
  const visit = (node: unknown, path: string) => {
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const name = `${path}.${key}`;
      if (typeof value === "number") {
        for (const [metric, pattern] of want) if (pattern.test(name) && found[metric] === undefined) found[metric] = value;
      } else visit(value, name);
    }
  };
  visit(raw, "");
  return found;
}
