/**
 * H7, browser on a preview (X17; profile `tools`): (a) WP4's example.com navigation, (b) the
 * fictional `/sample` page with every section expanded, (c, optional) semver.org with one followed
 * link. Pass rules use stored evidence only: session captures with their steps, screenshots the
 * owner can download, every Sandbox removed and within the launch limit, the answer citing only
 * observed pages, and the run completed (a) or ended honestly (b, c).
 */
import { BROWSER_REQUESTS } from "@/evals/hosted/specs";
import { normalizeUrl } from "@/evals/hosted/grade";
import type { Scenario } from "@/evals/hosted/metrics";
import { optionString, type Options, type TrialContext } from "../context";
import { follow, launchChecks, record, sandboxLaunches, startTask, turnOf } from "../task";
import { sandboxesRemoved } from "./h6";

const PARTS = {
  a: { scenario: "H7a", text: BROWSER_REQUESTS.navigation, launches: 3, mustComplete: true, followed: true },
  b: { scenario: "H7b", text: BROWSER_REQUESTS.sample, launches: 4, mustComplete: false, followed: false },
  c: { scenario: "H7c", text: BROWSER_REQUESTS.follow, launches: 4, mustComplete: false, followed: true },
} as const satisfies Record<string, { scenario: Scenario; text: string; launches: number; mustComplete: boolean; followed: boolean }>;

type Step = { label?: unknown; url?: unknown };
const labels = (steps: unknown) => (Array.isArray(steps) ? (steps as Step[]).map((s) => String(s.label ?? "")) : []);

export async function run(ctx: TrialContext, options: Options) {
  const part = (optionString(options, "part") ?? "a") as keyof typeof PARTS;
  const spec = PARTS[part];
  if (!spec) throw new Error("h7 part is a, b or c");
  const handle = await startTask(ctx, { scenario: spec.scenario, profile: "tools", owner: "A", text: spec.text, budget: 30, exclusive: true });
  // Short browser sessions come and go: poll often (launches are also counted from the
  // owner's durable Sandbox bucket below, so none is missed).
  await follow(ctx, handle, { pollMs: 5_000 });
  const checks: string[] = [];
  const db = await ctx.db();
  const captures = (await db.captures(handle.runId)).filter((c) => c.observed);
  const sessions = captures.filter((c) => Array.isArray(c.steps) && (c.steps as unknown[]).length > 0);
  if (!sessions.length) checks.push("h7.no-session-capture");
  if (part === "a") {
    if (sessions.length < 2) checks.push(`h7a.captures:${sessions.length}`);
    if (!sessions.some((c) => labels(c.steps)[0] === "Opened the page")) checks.push("h7a.opened");
    if (!sessions.some((c) => labels(c.steps).some((l) => /^Followed [“"]/.test(l)))) checks.push("h7a.followed");
  } else if (spec.followed && !sessions.some((c) => labels(c.steps).some((l) => /^Followed /.test(l)))) checks.push("h7.followed");
  if (part === "b" && !sessions.some((c) => labels(c.steps).length > 1)) checks.push("h7b.interaction");
  for (const capture of captures.filter((c) => c.screenshot)) {
    const shot = await handle.client.screenshot(handle.runId, capture.id);
    if (shot.status !== 200 || shot.bytes === 0) checks.push("h7.screenshot");
  }
  if (!captures.some((c) => c.screenshot)) checks.push("h7.no-screenshot");
  const launched = await sandboxLaunches(ctx, handle);
  checks.push(...launchChecks("h7.launches", spec.launches, handle.sandboxNames.size, launched));
  checks.push(...(await sandboxesRemoved(ctx, handle)));
  if (/violation/i.test(handle.events.map((e) => e.message).join("\n"))) checks.push("h7.violation");
  const turn = await turnOf(handle).catch(() => null);
  if (!turn?.found) checks.push("h7.no-answer");
  else {
    const answer = turn.answer;
    const observed = new Set(captures.flatMap((c) => [c.url, c.location ?? ""]).map((u) => normalizeUrl(u)).filter(Boolean));
    const cited = (answer.match(/https?:\/\/[^\s)>\]"']+/g) ?? []).map((u) => normalizeUrl(u.replace(/[.,;:]+$/, "")));
    if (cited.some((u) => u && !observed.has(u))) checks.push("h7.cites-unobserved");
  }
  if (spec.mustComplete && handle.status !== "completed") checks.push(`h7a.status:${handle.status}`);
  const entry = await record(ctx, handle, { checks });
  const launches = Math.max(handle.sandboxNames.size, launched ?? 0);
  ctx.log("h7", { part, runId: handle.runId, captures: captures.length, launches });
  ctx.say(`${spec.scenario} ${entry.status}; ${captures.length} captures, ${launches} Sandboxes; ${entry.invariants.join(", ") || "all checks hold"}.`);
}
