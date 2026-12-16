import { randomInt } from "node:crypto";
import { tool } from "ai";
import { z } from "zod";
import { readSources, type NewCapture } from "../artifacts";
import {
  addUsage,
  EMPTY_USAGE,
  reserveUsage,
  settleUsage,
  type TaskUsage,
} from "../budget";
import type { TaskContext } from "../context";
import { prepareModel } from "../model";
import {
  commitLeased,
  isAttemptCurrent,
  MAX_PARALLEL_READS,
  OPERATION_MS,
  type LeasedCommit,
} from "../operations";
import { taskSpecialistsEnabled } from "../policy";
import { pageKey } from "../pricing-checks";
import { groupsEnabled, runWave, SAVE_MARGIN_MS } from "../read-groups";
import {
  createTaskResearch,
  researchReservation,
  type TaskResearch,
  type TaskResearchResult,
} from "../research";
import { RunError } from "../store";
import type { Capability, ToolOutcome } from "../task-tools";
import type { Lease, RunAction, RunRow, SourceCapture } from "../types";
import {
  buildReport,
  checkGaps,
  childModelPolicy,
  childPrompt,
  closeGaps,
  decisionCandidates,
  endStage,
  filterChildProposals,
  foldLostStage,
  initialReceipt,
  isResearchReceipt,
  MAX_DELEGATIONS,
  MAX_SENDS,
  ownerProjection,
  planStage,
  RECEIPT_MAX_BYTES,
  receiptBytes,
  recordDecision,
  recordRead,
  researchMenuNote,
  researchReportNote,
  STAGE_MAX_MS,
  type StagePlan,
} from "./scope";
import type {
  ResearchChild,
  ResearchReceipt,
  ResearchReport,
  SpecialistOptions,
} from "./types";

// The research specialists' runtime (§3). A delegation is one read action, delegate_research,
// whose lease runs one stage per wake: a wave of the researchers' reads under a private lane, one
// researcher's isolated decision, or the report. Every write goes through commitLeased or the
// stage's saveStep, so Stop, Pause, a steer, deletion and the switch reach the researchers through
// the parent's lease, and nothing runs without it.

const TOOL = "delegate_research";
const READ = researchReservation("read_url");
type Prepared = ReturnType<typeof prepareModel>;
type Stage = Exclude<StagePlan, { waitMs: number }>;
/** A wake's plan for one delegation, memoized so the claim and the stage agree. */
type Planned = {
  width: number;
  plan?: StagePlan;
  models?: Partial<Record<1 | 2, Prepared>>;
  /** The delegation's first stage: no receipt was saved before it. */
  first?: boolean;
  /** Why the delegation runs as an ordinary action and is denied (A33). */
  refusal?: string;
};

const REFUSALS = {
  repeated:
    "Researchers already have this request. Use their report, or read the pages yourself.",
  spent:
    "This task has used all of its research delegations. Read the pages yourself.",
  ineligible:
    "This request cannot be split between researchers now. Read the pages yourself.",
} as const;

const DONE = tool({
  description:
    "Finish this round: no page on your products' own sites could close a gap.",
  inputSchema: z.strictObject({}),
});

const full = (usage: Partial<TaskUsage>): TaskUsage => ({
  ...EMPTY_USAGE,
  ...usage,
});
const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;
const products = (receipt: ResearchReceipt) =>
  receipt.children.reduce((sum, child) => sum + child.items.length, 0);
const childOf = (receipt: ResearchReceipt, ordinal: 1 | 2) =>
  receipt.children[ordinal - 1] as ResearchChild;
/** A capture committed in this lease, as the ledger will return it. */
const asSource = (capture: NewCapture, actionId: string): SourceCapture => ({
  ...capture,
  actionId,
  digest: "",
});

/** The owner's line when the researchers report: counts by outcome, app-written. */
function summary(receipt: ResearchReceipt) {
  const items = receipt.children.flatMap((child) => child.items);
  const count = (test: (item: (typeof items)[number]) => boolean) =>
    items.filter(test).length;
  const found = count((item) => item.status === "found");
  const conflicts = count((item) => item.status === "conflict");
  const unreadable = count(
    (item) =>
      item.status === "accepted-gap" ||
      (item.status === "gap" && item.gap === "unreadable"),
  );
  const open = items.length - found - conflicts - unreadable;
  const parts = [
    found ? `${found} found` : "",
    conflicts ? `${conflicts} with conflicting prices` : "",
    unreadable ? `${unreadable} unreadable` : "",
    open ? `${open} still open` : "",
  ].filter(Boolean);
  return `Researchers reported on ${plural(items.length, "product")}: ${parts.join(", ")}`;
}

/** Only a delegation the run can still hold reaches the bound; anything larger is a bug. */
function bounded(receipt: ResearchReceipt) {
  if (receiptBytes(receipt) > RECEIPT_MAX_BYTES)
    throw new Error("The research record outgrew its bound.");
  return receipt;
}

/**
 * A stage's planned receipt without what only its stage-start commit stores: a wave's sends,
 * which its planning counted for every read (A29). Until that commit is stored nothing was sent,
 * so a failure then counts no send, as it charges no share (A18).
 */
function unsent(plan: Stage): ResearchReceipt {
  if (plan.stage !== "wave") return plan.receipt;
  const sends = { ...plan.receipt.sends };
  for (const { url } of plan.reads) {
    const count = (sends[url] ?? 0) - 1;
    if (count > 0) sends[url] = count;
    else delete sends[url];
  }
  return { ...plan.receipt, sends };
}

/** What a task's menu passes: its options, and whether it offers web reads in this wake. */
export type ComposeOptions = SpecialistOptions & {
  /** The menu offers web reads now. Without them delegate_research is never registered. */
  web: boolean;
};

/**
 * Register delegate_research in a task's menu and return its note, or "". Nothing is registered
 * unless the menu offers web reads (`options.web`), the specialists switch holds for the owner and
 * the run groups its reads (runtime 1, no calendar, contract, computation or browser). In a
 * decision it is offered when no delegation exists at this goal version, the run has had fewer
 * than MAX_DELEGATIONS, and a first receipt can be built (eligible products, viable shares and
 * time); its note says what it does and how to read its report. A decision that is not offered it
 * but whose history holds a report still gets the guide to its codes (A7, A8), whatever the switch
 * says now and even once a steer has turned web reads off or browser mode on (NX6), so task-tools
 * calls this in every wake. While acting it is registered for dispatch when the current batch
 * holds a delegation; with the switch off it is not, so a pending delegation is denied at dispatch
 * and keeps its receipt (A34).
 */
export function composeSpecialists(
  run: RunRow,
  ctx: TaskContext,
  signal: AbortSignal,
  capabilities: Map<string, Capability>,
  options: ComposeOptions,
): string {
  const delegations = ctx.actions.filter((a) => a.tool === TOOL);
  const guide =
    run.work.next === "decide" && delegations.some(reported)
      ? researchReportNote()
      : "";
  if (
    !options.web ||
    !taskSpecialistsEnabled(run.userId) ||
    !groupsEnabled(run)
  )
    return guide;
  const current = delegations.filter((a) => a.goalVersion === run.goalVersion);
  if (run.work.next === "act") {
    if (current.some((a) => a.batch === run.work.batch))
      capabilities.set(TOOL, delegation(run, ctx, signal, options));
    return "";
  }
  if (
    run.work.next !== "decide" ||
    current.length ||
    delegations.length >= MAX_DELEGATIONS
  )
    return guide;
  const receipt = initialReceipt(run, ctx, latestReceipt(delegations));
  if (!receipt) return guide;
  capabilities.set(TOOL, delegation(run, ctx, signal, options));
  return researchMenuNote(products(receipt));
}

/** A delegation that ended with a report, which the parent's replayed history holds with it. */
function reported(action: RunAction) {
  const { result } = action;
  return (
    (action.state === "succeeded" || action.state === "failed") &&
    typeof result === "object" &&
    result !== null &&
    Array.isArray((result as Partial<ResearchReport>).researchers)
  );
}

/** The run's most recent research receipt among `delegations`, in batch and ordinal order. */
function latestReceipt(delegations: readonly RunAction[]) {
  return (
    [...delegations]
      .reverse()
      .map((a) => a.receipt)
      .find(isResearchReceipt) ?? null
  );
}

function delegation(
  run: RunRow,
  ctx: TaskContext,
  signal: AbortSignal,
  options: SpecialistOptions,
): Capability {
  // The run clock and the database clock as of the snapshot this wake loaded.
  const loadedAt = Date.now();
  const elapsed = () => Date.now() - loadedAt;
  const asOf = new Date(run.asOf).getTime();
  const memo = new Map<string, Planned>();

  /** A researcher's reader: its own sites (one-way), read_url only, and its share. */
  const researcher = (child: ResearchChild, lane: AbortSignal): TaskResearch =>
    createTaskResearch({
      guard: ctx.guard,
      documents: ctx.documents,
      signal: lane,
      usage: full(child.spent),
      limits: full(child.share),
      sites: child.sites,
      offer: ["read_url"],
    });

  /** A researcher's decision, prepared with its policy, or null when no provider can take it. */
  function prepareChild(receipt: ResearchReceipt, ordinal: 1 | 2) {
    const providers = options.providers;
    if (!providers?.length) return null;
    const child = childOf(receipt, ordinal);
    const reader = researcher(child, signal).tools.read_url;
    if (!reader) throw new RunError("budget");
    return prepareModel(
      run,
      providers,
      {
        ...childPrompt(receipt, ordinal, ctx.sources, new Date(asOf)),
        tools: { read_url: reader, done: DONE },
        toolChoice: "required",
      },
      childModelPolicy(run.id, child),
    );
  }

  function prepare(action: RunAction, width: number): Planned {
    const delegations = ctx.actions.filter((a) => a.tool === TOOL);
    const index = delegations.findIndex((a) => a.id === action.id);
    if (index >= MAX_DELEGATIONS) return { width, refusal: REFUSALS.spent };
    if (
      index < 0 ||
      action.goalVersion !== run.goalVersion ||
      delegations.find((a) => a.goalVersion === run.goalVersion)?.id !==
        action.id
    )
      return { width, refusal: REFUSALS.repeated };
    const first = !isResearchReceipt(action.receipt);
    // A receipt names its own delegation, so planning tells this delegation's captures from the
    // parent's and an earlier delegation's: a page another action failed to read is retried only
    // at a time the receipt stores (AX4), and a new delegation takes over only the times no newer
    // capture has overtaken (`initialReceipt`, which reads the run's captures from `ctx`).
    const receipt = isResearchReceipt(action.receipt)
      ? { ...action.receipt, actionId: action.id }
      : initialReceipt(
          run,
          ctx,
          latestReceipt(delegations.slice(0, index)),
          undefined,
          action.id,
        );
    if (!receipt) return { width, refusal: REFUSALS.ineligible };
    // Any stage in flight now was lost (A18): planning runs before this wake's claim.
    const folded = checkGaps(foldLostStage(receipt), ctx.sources);
    const models: Partial<Record<1 | 2, Prepared>> = {};
    const decisions: Partial<
      Record<1 | 2, Partial<TaskUsage> | "out-of-budget" | null>
    > = {};
    // The candidates and the plan get the same egress guard, so both agree on who may decide: a
    // researcher whose only page to propose carries private wording is never asked (R1).
    for (const ordinal of decisionCandidates(receipt, ctx.sources, {
      guard: ctx.guard,
    })) {
      try {
        const model = prepareChild(folded, ordinal);
        if (model) models[ordinal] = model;
        decisions[ordinal] = model?.amount ?? null;
      } catch (error) {
        // A3: a share that cannot pay is out of budget; anything else ends its decisions.
        decisions[ordinal] =
          error instanceof RunError && error.code === "budget"
            ? "out-of-budget"
            : null;
      }
    }
    const plan = planStage({
      receipt,
      sources: ctx.sources,
      usage: run.usage,
      remainingMs: run.remainingMs,
      width,
      now: asOf,
      decisions,
      goalVersion: run.goalVersion,
      guard: ctx.guard,
    });
    return { width, plan, models, first };
  }

  function planned(action: RunAction, width: number) {
    const known = memo.get(action.id);
    if (known?.width === width) return known;
    let next: Planned;
    try {
      next = prepare(action, width);
    } catch {
      // A plan that cannot be made never ends the run: the delegation is denied instead.
      next = { width, refusal: REFUSALS.ineligible };
    }
    memo.set(action.id, next);
    return next;
  }

  return {
    effect: "read",
    streamed: true,
    schema: tool({
      description:
        "Hand the request's listed products to two read-only researchers, who read each product's own pages and report what each page settles. Takes no input. Use it at most once for each version of the request.",
      inputSchema: z.strictObject({}),
    }),
    amountFor(action, { width }) {
      const { plan } = planned(action, width);
      if (!plan) return null;
      return "waitMs" in plan
        ? { waitMs: plan.waitMs }
        : { amount: plan.amount, units: plan.units };
    },
    async run(_input, lease, action) {
      const known = action ? memo.get(action.id) : undefined;
      const plan = known?.plan;
      // A33: a delegation planned as an ordinary action reaches here without a streamed lease.
      if (
        !known ||
        !plan ||
        "waitMs" in plan ||
        !lease?.streamed ||
        !action ||
        lease.actionId !== action.id
      )
        return refused(known?.refusal ?? REFUSALS.ineligible);
      return runStage(plan, known, lease, action);
    },
  };

  /** One stage, from its stage-start commit to the outcome the stage's saveStep writes. */
  async function runStage(
    plan: Stage,
    known: Planned,
    lease: Lease,
    action: RunAction,
  ): Promise<ToolOutcome> {
    const startedAt = Date.now();
    // What the database holds of this stage, which is all a failure may save of it. Until its
    // start is stored, that is the planned receipt without the sends its wave would make
    // (`unsent`). Each commit's next receipt and sources are built aside and kept only once
    // commitLeased resolves, so a commit that fails, and rolls back, leaves nothing it did not
    // store in the state `failure` reports from (AX1).
    let receipt = unsent(plan);
    let started = receipt;
    let sources: SourceCapture[] = [...ctx.sources];
    const committed: NewCapture[] = [];
    // Bytes of the captures this stage committed, which its save settles as storedBytes.
    let bytes = 0;
    let usage: Partial<TaskUsage> = {};
    // Retries this stage scheduled, by address: a wait for one is its planned delay (A35).
    const delays: Record<string, number> = {};
    const write = (
      next: ResearchReceipt,
      message: string,
      extra: Partial<LeasedCommit> = {},
    ) =>
      commitLeased(
        lease,
        { actionId: action.id, receipt: bounded(next), message, ...extra },
        signal,
      );
    try {
      if (plan.stage !== "report") {
        // Persist the researchers, the stage and its sends before any of their I/O, so a lost
        // stage is charged to their shares by the next wake. A stage whose start was never stored
        // did no I/O, so a failure then charges no share (A18) and counts no send (A29).
        const opening: ResearchReceipt = {
          ...plan.receipt,
          inflight: {
            generation: lease.generation,
            stage: plan.stage,
            ...(plan.stage === "decide" ? { child: plan.child } : {}),
            reservations: plan.reservations,
          },
          owner: ownerProjection(plan.receipt, sources, action.id),
        };
        await write(
          opening,
          plan.stage === "decide"
            ? `Researcher ${plan.child} is choosing follow-up pages`
            : known.first
              ? `Two researchers are checking ${plural(products(plan.receipt), "product")}`
              : `Researchers are reading ${plural(plan.reads.length, "more page")}`,
        );
        receipt = started = opening;
      }
      let message = "";
      if (plan.stage === "wave") {
        const lane = new AbortController();
        const readers = new Map(
          receipt.children.map((child) => [
            child.ordinal,
            researcher(child, lane.signal),
          ]),
        );
        const endsAt =
          options.endsAt ?? startedAt + Math.min(run.remainingMs, OPERATION_MS);
        let index = 0;
        // The shares are charged when the stage is saved: until then the receipt's inflight
        // reservations stand for the wave, so a lost wave is charged once, by the next wake.
        const charges: Partial<Record<1 | 2, Partial<TaskUsage>>> = {};
        const charge = (child: 1 | 2, amount: Partial<TaskUsage>) => {
          charges[child] = addUsage(charges[child] ?? {}, amount);
        };
        // A31: the wave's own lane carries the network deadline, so it cuts off only these reads
        // and never the operation, and the stage still saves.
        await runWave<TaskResearchResult>({
          reads: plan.reads.map((read) => ({
            key: read.url,
            start: () =>
              readers.get(read.child)!.execute("read_url", { url: read.url }),
          })),
          signal,
          lane,
          networkMs: endsAt - Date.now() - SAVE_MARGIN_MS,
          async commit(_read, outcome) {
            const { child, url } = plan.reads[index++]!;
            if (outcome === "cut-off") {
              // Its request may have been sent: its reservation stays charged and the send counts.
              charge(child, { ...READ, attempts: 1 });
              usage = addUsage(usage, READ);
              receipt = recordRead(receipt, {
                child,
                url,
                charge: {},
                outcome: "cut-off",
              });
              return;
            }
            usage = addUsage(usage, { ...READ, ...outcome.usage });
            const capture = outcome.sources[0];
            if (!capture) {
              // Refused before it was counted or sent: final, with nothing to commit. The run gets
              // its read back; the share keeps it, so it bounds the addresses ever sent.
              charge(child, { ...READ, attempts: 1 });
              receipt = recordRead(receipt, {
                child,
                url,
                charge: {},
                outcome: "refused",
              });
              return;
            }
            charge(child, { ...READ, ...outcome.usage, attempts: 1 });
            const retry = retryOf(receipt, sources, url, outcome);
            const scheduled = retry && retry !== "late" ? retry : null;
            // A read is final unless a retry is scheduled; its due time comes from the database,
            // in this commit, and is copied into the receipt afterwards (A4).
            const recorded = scheduled
              ? receipt
              : recordRead(receipt, {
                  child,
                  url,
                  charge: {},
                  outcome:
                    retry === "late"
                      ? "late"
                      : outcome.failed
                        ? "final"
                        : "read",
                });
            const stored = [...sources, asSource(capture, action.id)];
            const projected = scheduled
              ? {
                  ...recorded,
                  retryAt: {
                    ...recorded.retryAt,
                    [url]: new Date(
                      asOf + elapsed() + scheduled.delayMs,
                    ).toISOString(),
                  },
                }
              : recorded;
            const next: ResearchReceipt = {
              ...recorded,
              owner: ownerProjection(projected, stored, action.id),
            };
            const saved = await write(
              next,
              `Researchers have read ${index} of ${plural(plan.reads.length, "page")}`,
              {
                sources: [capture],
                ...(scheduled ? { retry: { url, ...scheduled } } : {}),
              },
            );
            receipt = next;
            sources = stored;
            bytes += saved.bytes;
            committed.push(capture);
            if (scheduled) {
              receipt = recordRead(receipt, {
                child,
                url,
                charge: {},
                outcome: { retryAt: saved.retryAt! },
              });
              delays[url] = scheduled.delayMs;
            }
          },
        });
        receipt = {
          ...receipt,
          children: receipt.children.map((child) => ({
            ...child,
            spent: addUsage(child.spent, charges[child.ordinal] ?? {}),
          })) as ResearchReceipt["children"],
        };
        sources = await readSources(run);
        message = `Researchers have read ${plural(plan.reads.length, "page")}`;
      } else if (plan.stage === "decide") {
        const k = plan.child;
        const model = known.models?.[k];
        if (!model)
          throw new Error("The researcher's decision was not prepared.");
        // The reviewer's rule: a call starts only while the lease is still current.
        if (!(await isAttemptCurrent(lease))) throw new RunError("stale");
        const call = await model.call(signal);
        signal.throwIfAborted();
        usage = call.usage;
        // The proposals are held to the rules that made the decision worth its call (N2-4): the
        // products the researcher was asked about, as planned, and the addresses a wave could
        // still send, by the record this stage started from.
        const urls = call.reply.ok
          ? filterChildProposals(call.reply.decision, childOf(receipt, k), {
              guard: ctx.guard,
              sources: ctx.sources,
              state: receipt,
            })
          : null;
        receipt = recordDecision(receipt, k, urls, {
          ...call.usage,
          attempts: 1,
        });
        message =
          urls === null
            ? `Researcher ${k} could not continue`
            : urls.length
              ? `Researcher ${k} chose ${plural(urls.length, "follow-up page")}`
              : `Researcher ${k} found no other page to read`;
      }
      return await finish(
        plan,
        receipt,
        sources,
        { usage, bytes },
        committed,
        message,
        lease,
        action,
        delays,
      );
    } catch (error) {
      if (error instanceof RunError || signal.aborted) throw error;
      return failure(started, receipt, sources, committed, lease, action);
    }
  }

  /**
   * A retryable failure is retried under the serial rules (A29): fewer than three sends, and a
   * wait that ends with a wave's time left above the delegation's deadline (A23); otherwise it is
   * final, and `late` when only the deadline stopped it. Its sends, which bound the retries and
   * set the backoff, are the larger of the delegation's count and the run's captures of the page,
   * this one included, as planning counts them (`readState`, NX7). `sources` are the run's
   * captures before this one.
   */
  function retryOf(
    receipt: ResearchReceipt,
    sources: readonly SourceCapture[],
    url: string,
    outcome: TaskResearchResult,
  ): { delayMs: number } | "late" | null {
    const key = pageKey(url);
    const captured =
      1 + (key ? sources.filter((s) => pageKey(s.url) === key).length : 0);
    const sends = Math.max(receipt.sends[url] ?? 1, captured);
    if (
      !outcome.failed ||
      outcome.retryAfterMs === undefined ||
      sends >= MAX_SENDS
    )
      return null;
    const delayMs = Math.min(
      89_999,
      Math.ceil(
        Math.max(outcome.retryAfterMs, 2000 * 2 ** (sends - 1)) +
          randomInt(1000),
      ),
    );
    const remaining = run.remainingMs - elapsed();
    return remaining - delayMs - STAGE_MAX_MS.wave >=
      Math.max(receipt.floorMs, receipt.stopAtRemainingMs)
      ? { delayMs }
      : "late";
  }

  /**
   * The run's usage once this stage's save has settled it, exactly as saveStep settles it (NX3):
   * the claim's reservation, then what the stage actually used, with the bytes its commits stored
   * as storedBytes and its attempts left at the reservation. A read the stage refused, or a page
   * smaller than its reservation, then never makes the next read look unaffordable.
   */
  function settled(
    plan: Stage,
    { usage, bytes }: { usage: Partial<TaskUsage>; bytes: number },
  ): TaskUsage {
    const reservation = { ...plan.amount, attempts: plan.units };
    const claimed = reserveUsage(run.usage, reservation);
    return claimed
      ? settleUsage(claimed, reservation, {
          ...usage,
          storedBytes: bytes,
          draftRevisions: 0,
        })
      : run.usage;
  }

  /**
   * After the stage: the gap check, then the report in this wake when nothing is left to do, or
   * the action stays pending for the next stage, after a wait for a scheduled retry if that is
   * all that remains. When this stage ends with that wait, a retry it scheduled waits its planned
   * delay (`delays`) from the stage's end, as a read group's does (A35): it is due at the next
   * wake, its sleep is the delay S would sleep, and retries scheduled with equal delays are read
   * together. Jitter gives each retry its own delay, so one due later is read by a later wave. A
   * planned wait that would end past the deadline becomes a wait until the stored due time
   * (`planStage`). When a researcher's decision comes first, the wait planned after it has only
   * the stored due times, which the wave's commits stagger by a few milliseconds. The next stage
   * is planned against the run's usage as this stage's save will settle it (`settled`, NX3).
   */
  async function finish(
    plan: Stage,
    stage: ResearchReceipt,
    sources: SourceCapture[],
    spent: { usage: Partial<TaskUsage>; bytes: number },
    committed: NewCapture[],
    message: string,
    lease: Lease,
    action: RunAction,
    delays: Readonly<Record<string, number>>,
  ): Promise<ToolOutcome> {
    const { usage } = spent;
    let receipt = checkGaps(endStage(stage, lease.generation), sources);
    let next: StagePlan | null = plan.stage === "report" ? plan : null;
    if (
      !next &&
      !decisionCandidates(receipt, sources, { guard: ctx.guard }).length
    )
      next = planStage({
        receipt,
        sources,
        usage: settled(plan, spent),
        remainingMs: run.remainingMs - elapsed(),
        width: MAX_PARALLEL_READS,
        now: asOf + elapsed(),
        decisions: {},
        goalVersion: run.goalVersion,
        guard: ctx.guard,
        planned: delays,
      });
    if (next && "stage" in next && next.stage === "report") {
      const final = endStage(next.receipt, lease.generation);
      receipt = bounded({
        ...final,
        owner: ownerProjection(final, sources, action.id, true),
      });
      await options.checkpoint?.("stage-saved");
      return {
        output: buildReport(receipt, sources),
        receipt,
        usage,
        committed,
        message: summary(receipt),
      };
    }
    const delayMs =
      next && "waitMs" in next ? Math.max(1, Math.ceil(next.waitMs)) : 0;
    receipt = bounded({
      ...receipt,
      owner: ownerProjection(receipt, sources, action.id),
    });
    await options.checkpoint?.("stage-saved");
    return {
      output: { status: "working" },
      receipt,
      usage,
      committed,
      resume: true,
      ...(delayMs ? { delayMs } : {}),
      message: delayMs
        ? "Researchers are waiting before reading a page again"
        : message || "Researchers are working",
    };
  }

  /**
   * Any failure other than a lost lease ends the delegation as failed: a stage whose start was
   * stored is charged as a lost one, every open product is reported `stopped`, and the parent
   * continues alone with the pages already captured. `latest` and `sources` hold only what the
   * stage's commits stored (AX1), so the report never cites a capture that was rolled back, and a
   * stage whose start was never stored charges no share and counts no send (`unsent`). A record
   * past its bound is not written; the last one stays.
   */
  function failure(
    started: ResearchReceipt,
    latest: ResearchReceipt,
    sources: SourceCapture[],
    committed: NewCapture[],
    lease: Lease,
    action: RunAction,
  ): ToolOutcome {
    const lost = foldLostStage(started);
    const stopped = closeGaps(
      checkGaps(
        {
          ...lost,
          retryAt: latest.retryAt,
          sends: latest.sends,
          late: latest.late,
        },
        sources,
      ),
      { 1: "researcher-unavailable", 2: "researcher-unavailable" },
    );
    const final = endStage(stopped, lease.generation);
    const receipt = {
      ...final,
      owner: ownerProjection(final, sources, action.id, true),
    };
    const message = "The researchers could not finish. Continuing without them";
    return {
      output: buildReport(receipt, sources),
      ...(receiptBytes(receipt) <= RECEIPT_MAX_BYTES ? { receipt } : {}),
      failed: true,
      committed,
      message,
    };
  }
}

function refused(error: string): ToolOutcome {
  return {
    output: { error },
    failed: true,
    message: "The researchers were not available for this step",
  };
}
