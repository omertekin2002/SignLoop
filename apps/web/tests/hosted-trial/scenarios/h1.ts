/**
 * H1, smoke and isolation (WP6 §5; profile `s-fc`, `spec`, n = 1): one charge for a resubmitted
 * turn, the run followed to its end and graded, every read of it 404 for B, C refused with no run,
 * A's export holding the run, and the reader of each read from Firecrawl's credit counter. Below
 * the month's Firecrawl reserve the block runs on `s` instead (§3.5): every read is Jina's.
 */
import { unzip } from "@/lib/test-unzip";
import { optionString, type Options, type TrialContext } from "../context";
import { firecrawlCredits } from "../readers";
import { crossOwnerExposure, follow, gradeSpec, record, requestFor, startTask, submitTurn } from "../task";

export async function run(ctx: TrialContext, options: Options) {
  // Set by the block's gate (`beforeBlock`): s-fc, or s below the Firecrawl reserve.
  const profile = optionString(options, "profile") === "s" ? "s" : "s-fc";
  const key = ctx.secrets.read("firecrawl-api-key");
  const creditsBefore = await firecrawlCredits(key);
  const request = requestFor(ctx, "spec");
  const handle = await startTask(ctx, {
    scenario: "H1",
    profile,
    owner: "A",
    text: request.text,
    budget: 30,
    listed: request.listed,
    exclusive: true,
  });
  const checks: string[] = [];
  // 1. The same turn again: the same run, and still one charge.
  const usageBefore = (await handle.client.usage()).body?.account;
  const again = await handle.client.submit({ threadId: handle.threadId, turnId: handle.turnId, text: request.text, task: 30 });
  const usageAfter = (await handle.client.usage()).body?.account;
  if (again.run && again.run.id !== handle.runId) checks.push("resubmit.new-run");
  if (again.status >= 300) checks.push(`resubmit.status:${again.status}`);
  if (usageBefore && usageAfter && usageBefore.resetAt === usageAfter.resetAt && usageAfter.used !== usageBefore.used)
    checks.push(`resubmit.charged:${usageAfter.used - usageBefore.used}`);

  // 2. Follow as A to the end.
  await follow(ctx, handle);
  const snapshot = await handle.client.run(handle.runId);

  // 3. B sees nothing of it.
  const exposure = await crossOwnerExposure(ctx.client(profile, "B"), handle, snapshot);
  if (exposure) checks.push(`isolation.exposed:${exposure}`);

  // 4. C is refused (404 hidden feature, or 400/403) and holds no run.
  const refused = await submitTurn(ctx.client(profile, "C"), { text: request.text, task: 30 });
  if (refused.status !== 400 && refused.status !== 403 && refused.status !== 404) checks.push(`control.status:${refused.status}`);
  const db = await ctx.db();
  const cId = ctx.plan.owners.C.userId;
  if ((await db.activeTrialRuns()).some((r) => r.owner === cId) || refused.run) checks.push("control.run");

  // 5. A's export holds the run's files and progress.
  const exported = await handle.client.exportZip();
  if (exported.status !== 200) checks.push(`export.status:${exported.status}`);
  else {
    const entries = await unzip(exported.bytes);
    const text = [...entries.values()].map((b) => b.toString("utf8")).join("\n");
    if (!text.includes(handle.runId)) checks.push("export.run");
    for (const file of snapshot?.files ?? []) if (!text.includes(file.name)) checks.push("export.file");
  }

  // 6. Reader attribution (§3.5): credits consumed are the reads Firecrawl served.
  const creditsAfter = await firecrawlCredits(key);
  const consumed = Math.max(0, creditsBefore - creditsAfter);
  const reads = (await db.sources(handle.runId)).length;
  const reader = profile === "s" ? "jina" : consumed === 0 ? "jina-fallback" : consumed >= reads ? "firecrawl" : "mixed";
  ctx.log("h1.readers", { runId: handle.runId, profile, consumed, reads, label: reader === "mixed" ? `mixed: ${consumed} of ${reads} via Firecrawl` : reader });

  const entry = await record(ctx, handle, {
    grade: () => gradeSpec(ctx, handle, { unknownPermitted: true }),
    checks,
    reader,
    resources: { firecrawlCredits: profile === "s" ? 0 : consumed },
  });
  ctx.say(`H1 ${entry.status}; checks ${checks.length ? checks.join(", ") : "all hold"}; invariants ${entry.invariants.join(", ") || "all hold"}.`);
}
