/**
 * L tier, repeated live runs (WP6 §5 L; owners A, B, E, F in parallel rounds): L1 `spec` ×8, L2
 * `strict` ×3, L3 `spec` with the format steer at a third of the active budget ×3, L4 24 short
 * chats against `auto` (E and F, ≤ 15 charges per owner per clock hour) with client-side time to
 * first output per sample and the server side from "Generation timings" through
 * `scripts/short-latency-report.ts` (X16), and the optional L5b on the `spec` profile ×4.
 */
import { join } from "node:path";
import type { RunRecord } from "@/evals/hosted/metrics";
import { seededRandom } from "@/evals/hosted/notes";
import { l4Prompts, STEERS } from "@/evals/hosted/specs";
import { WEB_ROOT, writeJson, type Owner, type Profile } from "../config";
import { optionNumber, optionString, type Options, type TrialContext } from "../context";
import { canaryOf, command, follow, gradeSpec, record, requestFor, sleep, startTask, submitTurn } from "../task";
import { exec, logs } from "../vercel";

const ROUND: readonly Owner[] = ["A", "B", "E", "F"];

async function oneRun(ctx: TrialContext, scenario: "L1" | "L2" | "L3" | "L5b", owner: Owner, profile: Profile): Promise<RunRecord> {
  const request = requestFor(ctx, scenario === "L2" ? "strict" : "spec");
  const handle = await startTask(ctx, { scenario, profile, owner, text: request.text, budget: 30, listed: request.listed, exclusive: true });
  let steered = scenario !== "L3";
  await follow(ctx, handle, {
    until: async (h) => {
      if (steered) return false;
      const snapshot = await h.client.run(h.runId);
      if (snapshot && 30 * 60_000 - snapshot.remainingMs >= 10 * 60_000) {
        steered = true;
        await command(h, { type: "steer", text: STEERS.format(canaryOf(ctx, "STEER")) }).catch(() => undefined);
      }
      return false;
    },
  });
  return record(ctx, handle, {
    grade: () => gradeSpec(ctx, handle, { unknownPermitted: scenario !== "L2", ...(scenario === "L3" ? { expectFormat: "csv" as const } : {}) }),
    ...(steered ? {} : { checks: ["l3.steer-not-sent"] }),
  });
}

async function rounds(ctx: TrialContext, scenario: "L1" | "L2" | "L3" | "L5b", n: number, profile: Profile) {
  for (let start = 0; start < n; start += ROUND.length) {
    const owners = ROUND.slice(0, Math.min(ROUND.length, n - start));
    const records = await Promise.all(owners.map((owner) => oneRun(ctx, scenario, owner, profile)));
    for (const r of records) ctx.say(`${scenario} ${r.owner} sample ${r.sample}: ${r.status}.`);
  }
}

/** L4: paired short and auto chats; ≤ 15 charges per owner per clock hour (F6). */
async function l4(ctx: TrialContext, options: Options) {
  const prompts = l4Prompts(canaryOf(ctx, "CHAT"));
  const coin = seededRandom(`l4:${ctx.plan.trialId}`);
  const startedAt = new Date().toISOString();
  const charges = new Map<string, number>();
  const busyPairs = optionNumber(options, "busy-from", 13);
  const samples = [];
  for (let pair = 1; pair <= prompts.length; pair++) {
    const owner: Owner = pair % 2 ? "E" : "F";
    const hour = `${owner}:${new Date().toISOString().slice(0, 13)}`;
    if ((charges.get(hour) ?? 0) + 2 > 15) {
      const next = new Date();
      next.setUTCMinutes(60, 5, 0);
      await sleep(next.getTime() - Date.now());
    }
    const arms: ("short" | "auto")[] = coin() < 0.5 ? ["short", "auto"] : ["auto", "short"];
    for (const arm of arms) {
      const client = ctx.client("auto", owner);
      const sent = await submitTurn(client, { text: prompts[pair - 1]!, task: arm });
      const key = `${owner}:${new Date().toISOString().slice(0, 13)}`;
      charges.set(key, (charges.get(key) ?? 0) + 1);
      // A chat that never showed text (refused, or routed to a task) has no time to first output.
      if (sent.firstTextMs !== null)
        samples.push({
          pair,
          arm,
          idle: pair < busyPairs,
          clientMs: sent.firstTextMs,
          serverMs: null,
          selection: arm === "short" ? "short" : sent.run ? "auto-task" : "auto-short",
        });
      else ctx.log("l4.no-output", { pair, arm, status: sent.status, task: sent.run !== null });
      await sleep(5_000);
    }
  }
  ctx.saveSamples("ttfo", samples);
  // The laptop-to-region round trip that qualifies the client median (20 usage reads).
  const rtt: number[] = [];
  for (let i = 0; i < 20; i++) {
    const at = performance.now();
    await ctx.client("auto", "E").usage();
    rtt.push(performance.now() - at);
  }
  ctx.saveSamples("rtt", rtt.map((ms) => ({ ms })));
  // X16: the server side from the deployment's "Generation timings" records.
  const deployment = ctx.deployment("auto");
  const lines = await logs(deployment.id, startedAt);
  const reportRun = await exec("bun", ["--no-env-file", "scripts/short-latency-report.ts", "--json"], { cwd: WEB_ROOT, input: lines });
  if (reportRun.code === 0) writeJson(join(ctx.paths.samples, "l4-server.json"), JSON.parse(reportRun.stdout));
  ctx.log("l4", { samples: samples.length, serverReport: reportRun.code === 0 });
  ctx.say(`L4: ${samples.length} chats; server report ${reportRun.code === 0 ? "recorded" : "not available"}.`);
}

export async function run(ctx: TrialContext, options: Options) {
  const tier = optionString(options, "tier");
  switch (tier) {
    case "L1":
      return rounds(ctx, "L1", optionNumber(options, "n", 8), "s");
    case "L2":
      return rounds(ctx, "L2", optionNumber(options, "n", 3), "s");
    case "L3":
      return rounds(ctx, "L3", optionNumber(options, "n", 3), "s");
    case "L4":
      return l4(ctx, options);
    case "L5b":
      return rounds(ctx, "L5b", optionNumber(options, "n", 4), "spec");
    default:
      throw new Error("l tier is L1, L2, L3, L4 or L5b");
  }
}
