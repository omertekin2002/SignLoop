/**
 * Teardown (WP6 §11.2, program §9.6), each item verified: the trial accounts deleted through the
 * app and the storage outbox flushed; nothing left under the Blob prefix; the WorkOS users gone;
 * every branch-scoped variable removed; every deployment of the branch removed in both projects
 * (the ones the driver recorded and every preview Vercel built from the branch, so the Neon
 * branch with its copy of production's rows goes with them); the trial's draft pull request
 * closed; then `secrets/`, `workflow/` and `logs/` deleted, with `summary.*` kept.
 */
import { rmSync } from "node:fs";
import { OWNERS } from "@/evals/hosted/metrics";
import { allTrialVariables, TRIAL_BRANCH, TRIAL_PROJECT, type Owner, type Plan } from "../config";
import type { Options, TrialContext } from "../context";
import { deleteWorkosUser, workosUserStatus } from "../owners";
import { branchDeploymentListing, envNames, envRemove, exec, GATEWAY_PROJECT, inspect, removeDeployment } from "../vercel";

const DEPLOYMENT_ID = /^dpl_[0-9A-Za-z]+$/;

/**
 * The previews of the trial branch in one `vercel list --meta githubCommitRef=<branch> --json`
 * listing. A production deployment is never one of them, whatever its metadata says.
 */
export function branchPreviews(listing: unknown): string[] {
  const rows = (listing as { deployments?: unknown } | null)?.deployments;
  if (!Array.isArray(rows)) throw new Error("The deployment listing has no deployments array");
  return rows
    .filter((row): row is { id: string; target?: unknown; meta?: { githubCommitRef?: unknown } } => {
      const r = row as { id?: unknown; target?: unknown; meta?: { githubCommitRef?: unknown } } | null;
      return typeof r?.id === "string" && DEPLOYMENT_ID.test(r.id) && r.target !== "production" && r.meta?.githubCommitRef === TRIAL_BRANCH;
    })
    .map((row) => row.id);
}

/** Every deployment teardown removes: recorded by the driver, or found on the branch. */
export function deploymentsToRemove(
  plan: Pick<Plan, "deployments" | "gatewayDeployments" | "deploymentHistory">,
  discovered: readonly string[],
): string[] {
  const recorded = [
    ...Object.values(plan.deployments).map((d) => d?.id),
    ...plan.gatewayDeployments,
    ...plan.deploymentHistory,
  ];
  return [...new Set([...recorded, ...discovered])].filter((id): id is string => typeof id === "string" && DEPLOYMENT_ID.test(id)).sort();
}

export async function run(ctx: TrialContext, options: Options): Promise<boolean> {
  const failed: string[] = [];
  const step = (name: string, ok: boolean) => {
    ctx.log("teardown", { step: name, ok });
    ctx.say(`${ok ? "ok  " : "FAIL"} ${name}`);
    if (!ok) failed.push(name);
  };

  // 1. Accounts through the app (D may already have been deleted in H5), then the outbox flush.
  const owners: Owner[] = [...OWNERS];
  if (ctx.plan.deployments.s) {
    for (const owner of owners) {
      const answer = await ctx.client("s", owner).deleteAccount().catch(() => ({ status: 0 }));
      step(
        `account ${owner} deleted`,
        answer.status === 200 || answer.status === 204 || (owner === "D" && answer.status === 401),
      );
    }
    const flush = await ctx.cron("s").catch(() => ({ status: 0 }));
    step("storage outbox flushed", flush.status === 200);
  }
  // 2. Nothing under the prefix (leftovers deleted driver-side).
  const blob = ctx.blob();
  const left = await blob.listAll();
  if (left.length) await blob.delete(left.map((b) => b.url));
  step(`Blob prefix empty (${left.length} removed driver-side)`, (await blob.listAll()).length === 0);
  // 3. WorkOS users return 404.
  for (const owner of OWNERS) {
    const id = ctx.plan.owners[owner].workosId;
    if (!id) continue;
    if ((await workosUserStatus(ctx.secrets, id)) !== 404) await deleteWorkosUser(ctx.secrets, id);
    step(`WorkOS user ${owner} gone`, (await workosUserStatus(ctx.secrets, id)) === 404);
  }
  // 4. Branch-scoped variables.
  for (const name of allTrialVariables()) await envRemove(name);
  const remaining = (await envNames()).filter((n) => allTrialVariables().includes(n));
  step("branch variables removed", remaining.length === 0);
  // 5. Deployments in both projects: recorded ones and every preview of the branch.
  const projects = [TRIAL_PROJECT, GATEWAY_PROJECT] as const;
  const discovered: string[] = [];
  for (const project of projects) {
    const found = await branchDeploymentListing(project, ctx.plan.project.orgId).then(branchPreviews, () => null);
    step(`${project} previews of ${TRIAL_BRANCH} listed`, found !== null);
    discovered.push(...(found ?? []));
  }
  for (const id of deploymentsToRemove(ctx.plan, discovered)) {
    await removeDeployment(id).catch(() => undefined);
    step(`deployment ${id} removed`, await inspect(id).then(() => false, () => true));
  }
  for (const project of projects) {
    const after = await branchDeploymentListing(project, ctx.plan.project.orgId).then(branchPreviews, () => null);
    step(`no preview of ${TRIAL_BRANCH} left in ${project} (the Neon branch goes with them)`, after !== null && after.length === 0);
  }
  // 6. The trial's draft pull request (never another pull request of the branch).
  if (ctx.plan.pullRequest) {
    const closed = await exec("gh", ["pr", "close", String(ctx.plan.pullRequest)]);
    step(`pull request #${ctx.plan.pullRequest} closed`, closed.code === 0);
  }
  // 8. Private material; summaries stay.
  if (!failed.length && !options["keep-secrets"]) {
    await ctx.close();
    for (const dir of [ctx.paths.secrets, ctx.paths.workflow, ctx.paths.logs]) rmSync(dir, { recursive: true, force: true });
    step("secrets/, workflow/ and logs/ deleted", true);
  } else if (failed.length) ctx.say("Teardown incomplete: secrets/ kept so the failed steps can be retried.");
  return failed.length === 0;
}
