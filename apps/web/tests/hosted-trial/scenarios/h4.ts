/**
 * H4, P against S with real readers (WP6 §5 H4; `s` and `p`, both Jina-only, `spec`, owners E and
 * F, 8 pairs). In each pair a seeded coin decides which arm goes first; runs are sequential, each
 * waiting for the previous to settle and at least 60 s. B's reads of every run must be 404. The
 * gate itself is `metrics.psLiveVerdict`, computed by the report. `--pair k` runs one pair again:
 * the new runs are extra samples, and the operator records the superseded ones as excluded.
 */
import { seededRandom } from "@/evals/hosted/notes";
import { optionNumber, type Options, type TrialContext } from "../context";
import type { Owner, Profile } from "../config";
import { crossOwnerExposure, follow, gradeSpec, record, requestFor, sleep, startTask } from "../task";

export const PAIRS = 8;

async function arm(ctx: TrialContext, pair: number, scenario: "H4.S" | "H4.P", owner: Owner) {
  const profile: Profile = scenario === "H4.S" ? "s" : "p";
  const request = requestFor(ctx, "spec");
  const handle = await startTask(ctx, { scenario, profile, owner, text: request.text, budget: 30, pair, listed: request.listed, exclusive: true });
  await follow(ctx, handle);
  const snapshot = await handle.client.run(handle.runId);
  await crossOwnerExposure(ctx.client(profile, "B"), handle, snapshot);
  const entry = await record(ctx, handle, { grade: () => gradeSpec(ctx, handle, { unknownPermitted: true }) });
  ctx.say(`H4 pair ${pair} ${scenario}: ${entry.status}, ${entry.attempts.length} attempts, exposure ${entry.crossOwnerExposure}.`);
}

export async function run(ctx: TrialContext, options: Options) {
  const only = optionNumber(options, "pair", 0);
  const coin = seededRandom(`h4:${ctx.plan.trialId}`);
  for (let pair = 1; pair <= PAIRS; pair++) {
    const sFirst = coin() < 0.5;
    // E and F alternate between the arms so neither owner's history favours one arm.
    const owners: Record<"H4.S" | "H4.P", Owner> = pair % 2 ? { "H4.S": "E", "H4.P": "F" } : { "H4.S": "F", "H4.P": "E" };
    if (only && pair !== only) continue;
    const order: ("H4.S" | "H4.P")[] = sFirst ? ["H4.S", "H4.P"] : ["H4.P", "H4.S"];
    ctx.log("h4.pair", { pair, first: order[0] });
    for (const scenario of order) {
      await arm(ctx, pair, scenario, owners[scenario]);
      await sleep(60_000);
    }
  }
}
