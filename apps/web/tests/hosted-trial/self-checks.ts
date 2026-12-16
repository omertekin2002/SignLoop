/**
 * Self-checks of the driver's own pure pieces that the live paths depend on, run by
 * `preflight --dry-run` with fixture inputs (`fixtures/preflight/cases-*.json`, gate "unit"). The
 * driver is outside Vitest by design (WP6 §7.4), so these are its regression tests: each check
 * runs the same function the live path calls and answers with one line the case pins.
 */
import { z } from "zod";
import type { RunEvent } from "@/lib/chat-runs/types";
import { DESIGN_TRIAL_CAPS, TEAM_ALLOWANCES, TRIAL_METRICS, type TrialMetric } from "@/evals/hosted/guards";
import { PROFILES, SCENARIOS, type RunRecord } from "@/evals/hosted/metrics";
import { launcherOk, type Plan } from "./config";
import { FIRECRAWL_MONTH, gateBlock, h1Route, trialPullRequest } from "./context";
import type { JobAttemptRow } from "./db";
import { toolNames, turnReply, uploadedFileId, type PublicMessage } from "./http";
import { mechanismSummary, stuckPending } from "./report";
import { editGrade } from "./scenarios/h5";
import { longJobChecks } from "./scenarios/h6l";
import { fencePath } from "./scenarios/h8";
import { inspectWorkflowData } from "./scenarios/pi";
import { branchPreviews, deploymentsToRemove } from "./scenarios/teardown";
import { commitTakeover, launchChecks, noteRow, settleTakeover, stagingRefusal, type TaskHandle } from "./task";

const Iso = z.iso.datetime({ offset: true });

/** H1's gate as `beforeBlock` runs it, with every other allowance comfortably free. */
function h1Gate(input: unknown): string {
  const { monthRemaining, spent } = z.object({ monthRemaining: z.number(), spent: z.number() }).parse(input);
  const route = h1Route(monthRemaining);
  const teamUsed: Partial<Record<TrialMetric, number>> = {};
  for (const metric of TRIAL_METRICS) if (TEAM_ALLOWANCES[metric] !== undefined) teamUsed[metric] = 0;
  teamUsed.firecrawlCredits = FIRECRAWL_MONTH - monthRemaining;
  const refusal = gateBlock({
    block: "H1",
    caps: DESIGN_TRIAL_CAPS,
    trialUsed: { firecrawlCredits: spent },
    teamUsed,
    workflowUnitsUsedToday: 0,
    workflowUnitLimit: 2_000,
    now: new Date("2026-12-20T10:00:00Z"),
    prOpen: false,
    firecrawl: route.firecrawlSkipped ? null : { spent, monthRemaining },
    firecrawlSkipped: route.firecrawlSkipped,
  });
  return `${route.profile}${refusal ? `: ${refusal.message}` : ""}`;
}

/** A TAKEOVER through the shared code with stand-in dependencies, then the report's summary. */
async function takeover(input: unknown): Promise<string> {
  const facts = z
    .object({
      foreignActiveRuns: z.number().int(),
      key: z.string().nullable(),
      claimed: z.number().int(),
      /** Events after the commit, in milliseconds after it (none: never recovered). */
      eventsAfterMs: z.array(z.object({ ms: z.number(), status: z.string() })),
    })
    .parse(input);
  let leaseExpired = false;
  const handle: Pick<TaskHandle, "runId" | "recovery" | "pendingTakeover"> = {
    runId: "00000000-0000-4000-8000-000000000001",
    recovery: [],
    pendingTakeover: null,
  };
  try {
    const claim = await commitTakeover(
      {
        foreignActiveRuns: async () => facts.foreignActiveRuns,
        takeover: async () => {
          leaseExpired = true;
          return facts.key;
        },
        sweep: async () => ({ claimed: facts.claimed }),
      },
      handle,
      7,
    );
    if (!claim) return "the step committed first";
    for (const event of facts.eventsAfterMs)
      settleTakeover(handle, { createdAt: new Date(claim.at.getTime() + event.ms).toISOString(), status: event.status as RunEvent["status"] });
  } catch (error) {
    return `${error instanceof Error ? error.message : String(error)}${leaseExpired ? " (lease expired anyway)" : ""}`;
  }
  const summary = mechanismSummary(handle.recovery);
  return `takeovers ${summary.takeovers}, recovered ${summary.recovered}, every one recovered: ${summary.everyRecovered}`;
}

/** PI's Workflow data pass, with a stand-in CLI that serves payloads only for `--withData`, as
 * `@workflow/cli` 5.4.4's list views do. */
async function workflowData(input: unknown): Promise<string> {
  const Listing = z.object({ plain: z.unknown(), withData: z.unknown() });
  const facts = z.object({ steps: Listing, events: Listing }).parse(input);
  const result = await inspectWorkflowData(async (args) => {
    const kind = args[1] === "events" ? facts.events : facts.steps;
    return args.includes("--withData") ? kind.withData : kind.plain;
  }, "wrun_0123456789ABCDEF");
  return `violations ${result.violations.length}; not inspected: ${result.notInspected.join(",") || "none"}`;
}

const JobAttempt = z.object({
  generation: z.number().int(),
  operation: z.string(),
  actionId: z.string().nullable(),
  tool: z.string().nullable(),
  outcome: z.string().nullable(),
  startedAt: Iso,
  finishedAt: Iso.nullable(),
  sandboxSeconds: z.number(),
});

const Grade = z.object({ defects: z.array(z.unknown()), inaccessible: z.unknown() }).nullable();

export const SELF_CHECKS = {
  /** F1: the new file's ID from a `POST /api/chat/files` body. */
  uploadBody: (input: unknown) => uploadedFileId(input) ?? "no file id",
  /** F3: the turn's answer and the files it published (drafts are not deliveries). */
  turnReply: (input: unknown) => {
    const { messages, turnId } = z.object({ messages: z.array(z.unknown()), turnId: z.string() }).parse(input);
    const turn = turnReply(messages as PublicMessage[], turnId);
    return turn.found
      ? `answer "${turn.answer}"; files: ${turn.files.map((f) => f.name).join(", ") || "none"}; replies ${turn.replies}; tools: ${toolNames(turn.reply?.toolActivity).join(", ") || "none"}`
      : "no reply";
  },
  /** F2: Workflow payloads are read (`--withData`) and a listing without them is not clean. */
  workflowData,
  /** F5, F10: the foreign-runs gate before the lease expires; every takeover counted. */
  takeover,
  /** F4: an edit run gets a grade, not null. */
  editGrade: (input: unknown) => {
    const { original, files } = z
      .object({ original: z.string(), files: z.array(z.object({ name: z.string(), text: z.string() })) })
      .parse(input);
    const grade = editGrade(original, { files });
    return grade.defects.map((d) => d.code).join(", ") || "no defects";
  },
  /** F4: runs that would stay pending for good, by scenario and sample. */
  ungraded: (input: unknown) => {
    const records = z
      .array(
        z.object({
          scenario: z.enum(SCENARIOS),
          sample: z.number().int(),
          status: z.string().nullable(),
          state: z.enum(["run", "excluded", "failed"]),
          grade: Grade,
        }),
      )
      .parse(input) as Pick<RunRecord, "scenario" | "sample" | "status" | "state" | "grade">[];
    const stuck = stuckPending(records);
    return `${stuck.count} ungraded${stuck.count ? `: ${JSON.stringify(stuck.byScenario)}` : ""}`;
  },
  /** F6: every deployment teardown removes (recorded and found on the branch). */
  teardown: (input: unknown) => {
    const facts = z
      .object({
        plan: z.object({
          deployments: z.record(z.string(), z.object({ id: z.string() })),
          gatewayDeployments: z.array(z.string()),
          deploymentHistory: z.array(z.string()),
        }),
        listings: z.array(z.unknown()),
      })
      .parse(input);
    const found = facts.listings.flatMap((listing) => branchPreviews(listing));
    return deploymentsToRemove(facts.plan as Pick<Plan, "deployments" | "gatewayDeployments" | "deploymentHistory">, found).join(", ");
  },
  /** F7: H6L's wait and charge from the database's attempt times. */
  longJob: (input: unknown) => {
    const attempts = z.array(JobAttempt).parse(input) as JobAttemptRow[];
    return longJobChecks(attempts).checks.join(", ") || "ok";
  },
  /** F8: P1 never stages an upload outside the trial prefix. */
  staging: (input: unknown) => {
    const { profile, bytes } = z.object({ profile: z.enum(PROFILES), bytes: z.number().int() }).parse(input);
    return stagingRefusal(profile, bytes) ?? "ok";
  },
  /** F9: H8's path from the trial commit's tree and the route's answer. */
  fencePath: (input: unknown) => {
    const { routeShipped, status } = z.object({ routeShipped: z.boolean(), status: z.number().int() }).parse(input);
    const decided = fencePath(routeShipped, status);
    return decided.message ? `${decided.path}: ${decided.message}` : decided.path;
  },
  /** F11: launches from the durable bucket as well as the cleanup rows seen. */
  launches: (input: unknown) => {
    const facts = z.object({ limit: z.number().int(), namesSeen: z.number().int(), bucketDelta: z.number().int().nullable() }).parse(input);
    return launchChecks("launches", facts.limit, facts.namesSeen, facts.bucketDelta).join(", ") || "ok";
  },
  /** F12: only the trial's own draft pull request is adopted (and closed at teardown). */
  pullRequest: (input: unknown) => {
    const facts = z
      .object({
        trialCreatedAt: Iso,
        open: z.array(z.object({ number: z.number().int(), isDraft: z.boolean(), createdAt: Iso })),
      })
      .parse(input);
    const adopted = trialPullRequest(facts.open, facts.trialCreatedAt);
    return adopted === null ? "none adopted" : `#${adopted}`;
  },
  /** F13: every Workflow run the task was bound to is counted. */
  workflowRuns: (input: unknown) => {
    const rows = z.array(z.object({ status: z.string(), workflowId: z.string().nullable() })).parse(input);
    const handle = { status: "queued", workflowIds: new Set<string>() };
    for (const row of rows) noteRow(handle, row);
    return `${handle.workflowIds.size} Workflow runs; ${handle.status}`;
  },
  /** F14: H1's profile and gate by the month's Firecrawl remainder. */
  h1Gate,
  /** F15: the outer process must be `bun --no-env-file run trial:hosted`. */
  launcher: (input: unknown) => (launcherOk(z.array(z.string()).parse(input)) ? "ok" : "refused"),
} satisfies Record<string, (input: unknown) => string | Promise<string>>;

export type SelfCheck = keyof typeof SELF_CHECKS;
