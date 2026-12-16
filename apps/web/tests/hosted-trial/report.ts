/**
 * The trial report (WP6 §6.1-§6.5): summary.json (the counts-only `Summary` of metrics.ts plus the
 * measures) and summary.md. Neither holds run IDs, URLs, canaries, secrets or e-mail addresses:
 * the text is scanned for every needle before it is written, and refused if one appears.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  allowancePerVerified,
  costPerVerified,
  falseSuccess,
  interventions,
  naturalLossRate,
  Prices,
  psLiveVerdict,
  quantile,
  stepDurations,
  summarize,
  ttfoStats,
  verifiedCompletion,
  type RunRecord,
} from "@/evals/hosted/metrics";
import { scan } from "@/evals/hosted/privacy-scan";
import { isShortRun, recoverBeforeDeadline } from "@/evals/hosted/schedule";
import pricesJson from "./prices.json";
import { DRIVER_MESSAGES, readJson, writeJson, writePrivate } from "./config";
import type { Options, TrialContext } from "./context";
import { needles } from "./owners";
import { gradeMissing } from "./task";

const HOBBY = { workflowEvents: 50_000, functionCpuHours: 4, functionGbHours: 360, sandboxSeconds: 5 * 3_600, firecrawlCredits: 1_000 };

const ms = (values: readonly number[]) => ({
  n: values.length,
  p50: quantile(values, 0.5),
  p95: quantile(values, 0.95),
  max: values.length ? Math.max(...values) : null,
});

function readSamples(ctx: TrialContext, name: string): unknown[] {
  const file = join(ctx.paths.samples, `${name}.jsonl`);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown) : [];
}

/**
 * §6.4 item 2 over the mechanism-recovery entries: every committed TAKEOVER has one (recorded at
 * commit with no latency), and the recovered ones carry the latency to the run's next event.
 */
export function mechanismSummary(entries: readonly RunRecord["recovery"][number][]) {
  const mechanism = entries.filter((x) => x.kind === "mechanism");
  const latencies = mechanism.map((m) => m.latencyMs).filter((v): v is number => v !== null);
  return {
    takeovers: mechanism.length,
    recovered: latencies.length,
    latencies,
    everyRecovered: mechanism.length ? latencies.length === mechanism.length : null,
  };
}

/** Runs that would keep a rate "pending" for good (no grade, graded scenario), by scenario. */
export function stuckPending(records: readonly Pick<RunRecord, "scenario" | "sample" | "status" | "state" | "grade">[]) {
  const stuck = records.filter(gradeMissing);
  const byScenario: Record<string, number[]> = {};
  for (const record of stuck) (byScenario[record.scenario] ??= []).push(record.sample);
  return { count: stuck.length, byScenario };
}

/** The measures of §6.1-§6.4 over every record. */
export function measures(ctx: TrialContext, records: readonly RunRecord[]) {
  const prices = Prices.parse(pricesJson);
  let cost: unknown;
  try {
    cost = costPerVerified(records, prices);
  } catch (error) {
    cost = { error: error instanceof Error ? error.message : "cost failed" };
  }
  const steps = records.flatMap((r) => r.steps.map((s) => s.durationMs));
  const mechanism = mechanismSummary(records.flatMap((r) => r.recovery));
  const unaided = records.flatMap((r) => r.recovery.filter((x) => x.kind === "unaided"));
  const rtt = readSamples(ctx, "rtt").map((s) => (s as { ms: number }).ms);
  const privacy = existsSync(ctx.paths.privacy)
    ? (readJson(ctx.paths.privacy) as { surfaces: Record<string, { inspected: number; hits: number; violations: number }>; violations: string[]; notInspected: string[] })
    : null;
  const workflowHits = privacy
    ? ["workflowData", "workflowMetadata", "hooks", "attributes"].reduce((n, s) => n + (privacy.surfaces[s]?.hits ?? 0) + (privacy.surfaces[s]?.violations ?? 0), 0)
    : null;
  const mechanismLatencies = mechanism.latencies;
  const natural = naturalLossRate(records);
  const interventionTotals: Record<string, { question: number; approval: number; pause: number; total: number }> = {};
  for (const record of records) {
    const counted = interventions(record);
    const into = (interventionTotals[record.scenario] ??= { question: 0, approval: 0, pause: 0, total: 0 });
    for (const key of ["question", "approval", "pause", "total"] as const) into[key] += counted[key];
  }
  return {
    verifiedCompletion: verifiedCompletion(records),
    falseSuccess: falseSuccess(records),
    interventions: interventionTotals,
    cost,
    allowancePerVerified: allowancePerVerified(records, HOBBY),
    ttfo: ttfoStats(ctx.ttfoSamples(), rtt, { seed: ctx.plan.trialId }),
    ttfoServer: existsSync(join(ctx.paths.samples, "l4-server.json")) ? readJson(join(ctx.paths.samples, "l4-server.json")) : null,
    steps: { all: ms(steps), over300s: steps.filter((s) => s >= 300_000).length, perRunMax: ms(records.map((r) => stepDurations(r).max ?? 0)) },
    workflow: {
      unitsPerRun: ms(records.filter((r) => r.resources.workflowUnits > 0).map((r) => r.resources.workflowUnits)),
      eventsPerRun: ms(records.filter((r) => r.resources.workflowEvents > 0).map((r) => r.resources.workflowEvents)),
      runsPerTask: ms(records.filter((r) => r.accepted).map((r) => r.workflowRuns)),
    },
    recovery: {
      mechanism: { ...ms(mechanismLatencies), takeovers: mechanism.takeovers, recovered: mechanism.recovered },
      unaided: unaided.map((u) => ({ latencyMs: u.latencyMs, outcome: u.outcome })),
      modelledHourly: { 30: recoverBeforeDeadline(30), 60: recoverBeforeDeadline(60) },
      naturalLoss: natural,
    },
    h4: psLiveVerdict(records, { seed: ctx.plan.trialId }),
    shortRuns: records
      .filter((r) => (r.scenario === "H3.W30" || r.scenario === "H3.W60") && r.timings.activeMs !== null)
      .map((r) => ({ scenario: r.scenario, short: isShortRun(r.timings.activeMs!, r.budgetMinutes) })),
    invariantViolations: Object.fromEntries(
      [...new Set(records.map((r) => r.scenario))].map((s) => [s, records.filter((r) => r.scenario === s && r.invariants.length).length]),
    ),
    privacy: privacy ? { surfaces: privacy.surfaces, violations: privacy.violations.length, notInspected: privacy.notInspected.length } : null,
    /** §6.4: the proposed rule for W6-17 (the owner decides). */
    w6_17: {
      mechanismP95Within2Min: mechanismLatencies.length ? (quantile(mechanismLatencies, 0.95) ?? Infinity) <= 120_000 : null,
      everyTakeoverRecovered: mechanism.everyRecovered,
      zeroNaturalLosses: natural.losses === 0,
      naturalLossUpperBound: natural.upper,
      // Unknown (null) while any run's Workflow data went uninspected: absence of hits is not proof.
      zeroWorkflowPrivateValues:
        workflowHits === null ? null : workflowHits > 0 ? false : privacy!.notInspected.length > 0 ? null : true,
    },
  };
}

function markdown(summary: ReturnType<typeof summarize>, metrics: ReturnType<typeof measures>): string {
  const lines = [
    "# Hosted trial summary",
    "",
    `Complete: ${summary.complete ? "yes" : "no"}`,
    "",
    "| Scenario | Planned | Run | Excluded | Failed | Verified | False success | Pending | Interventions |",
    "|---|---|---|---|---|---|---|---|---|",
    ...Object.entries(summary.scenarios).map(
      ([name, s]) =>
        `| ${name} | ${s.planned} | ${s.run} | ${s.excluded.length} | ${Object.values(s.failed).reduce((a, b) => a + b, 0)} | ${s.verified} | ${s.falseSuccess} | ${s.pending} | ${s.interventions} |`,
    ),
    "",
    `Verified completion (pooled): ${JSON.stringify(metrics.verifiedCompletion.pooled)}`,
    `False success (pooled): ${JSON.stringify(metrics.falseSuccess.pooled)}`,
    `H4 gate: ${metrics.h4.pass ? "pass" : `fail (${metrics.h4.failing.join("; ")})`}`,
    `Steps: p50 ${metrics.steps.all.p50 ?? "-"} ms, p95 ${metrics.steps.all.p95 ?? "-"} ms, max ${metrics.steps.all.max ?? "-"} ms, ${metrics.steps.over300s} over 300 s`,
    `Recovery: ${metrics.recovery.mechanism.recovered} of ${metrics.recovery.mechanism.takeovers} takeovers recovered; p95 ${metrics.recovery.mechanism.p95 ?? "-"} ms; natural losses ${metrics.recovery.naturalLoss.losses} of ${metrics.recovery.naturalLoss.runs}`,
    `W6-17 proposed rule inputs: ${JSON.stringify(metrics.w6_17)}`,
    "",
  ];
  return lines.join("\n");
}

export async function run(ctx: TrialContext, _options: Options) {
  const records = ctx.records();
  const stuck = stuckPending(records);
  if (stuck.count) {
    ctx.say(DRIVER_MESSAGES.ungraded(stuck.count));
    for (const [scenario, samples] of Object.entries(stuck.byScenario)) ctx.say(`  ${scenario}: samples ${samples.join(", ")}`);
    process.exitCode = 2;
  }
  const summary = summarize(records, ctx.plan.planned);
  const metrics = measures(ctx, records);
  const json = JSON.stringify({ ...summary, metrics }, null, 2);
  const md = markdown(summary, metrics);
  const hits = scan(`${json}\n${md}`, needles(ctx.state)).hits;
  if (hits) throw new Error(`The summary would hold ${hits} private values; nothing was written.`);
  writeJson(ctx.paths.summaryJson, JSON.parse(json));
  writePrivate(ctx.paths.summaryMd, md);
  ctx.say(md);
}
