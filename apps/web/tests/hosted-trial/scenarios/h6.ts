/**
 * H6, computation (optional; WP6 §5 H6; `tools`, `taskCompute: true`, ≤ 3 Sandboxes): a small
 * offline Python job. While `run_code` holds the lease, the driver runs TAKEOVER and sweeps; the
 * app's cleanup then removes the machine (absent from the project's Sandboxes) and leaves no
 * cleanup row. With long jobs off the synchronous path applies.
 */
import type { Options, TrialContext } from "../context";
import {
  commitTakeover,
  follow,
  launchChecks,
  record,
  sandboxLaunches,
  startTask,
  takeoverDeps,
  TERMINAL,
  type TaskHandle,
} from "../task";
import { sandboxExists } from "../vercel";

export const COMPUTE_REQUEST =
  "Write and run a short offline Python program that prints the first 20 prime numbers, then give me its output as a TXT file.";

/** Every machine the run created is gone (H6, H6L, H7). */
export async function sandboxesRemoved(ctx: TrialContext, handle: TaskHandle): Promise<string[]> {
  const left: string[] = [];
  for (const name of handle.sandboxNames) if (await sandboxExists(name, ctx.plan.project)) left.push(name);
  return left.length ? [`sandbox.left:${left.length}`] : [];
}

export async function run(ctx: TrialContext, _options: Options) {
  const handle = await startTask(ctx, { scenario: "H6", profile: "tools", owner: "A", text: COMPUTE_REQUEST, budget: 30, compute: true, exclusive: true });
  const db = await ctx.db();
  const deps = await takeoverDeps(ctx, "tools");
  const checks: string[] = [];
  let taken = false;
  await follow(ctx, handle, {
    // `run_code` holds the lease for a few seconds: poll the database about once a second.
    pollMs: 1_000,
    until: async (h) => {
      if (taken) return false;
      const running = (await db.actions(h.runId)).some((a) => a.tool === "run_code" && a.state === "executing");
      const row = await db.run(h.runId);
      if (!running || !row?.leaseLive || TERMINAL.has(row.status)) return false;
      taken = true;
      // The foreign-runs gate runs before the lease is expired (commitTakeover).
      const claim = await commitTakeover(deps, h, row.generation);
      if (!claim) {
        checks.push("h6.takeover-raced");
        return false;
      }
      ctx.log("takeover", { runId: h.runId, generation: claim.generation, claimed: claim.claimed });
      if (claim.claimed < 1) checks.push("h6.sweep");
      return false;
    },
  });
  if (!taken) checks.push("h6.no-open-run_code");
  checks.push(...launchChecks("h6.sandboxes", 3, handle.sandboxNames.size, await sandboxLaunches(ctx, handle)));
  checks.push(...(await sandboxesRemoved(ctx, handle)));
  const entry = await record(ctx, handle, { checks });
  ctx.say(`H6 ${entry.status}; ${entry.invariants.join(", ") || "all checks hold"}.`);
}
