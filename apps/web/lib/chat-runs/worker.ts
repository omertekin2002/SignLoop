import { getChatFileForUser } from "@/lib/server-db";
import {
  getActions,
  latestDrafts,
  openDraft,
  readSources,
  savedVersions,
} from "./artifacts";
import { browserBarrier } from "./browser/messages";
import { browserRequested } from "./browser/pages";
import { prepareReadback } from "./calendar/delivery";
import { taskTimePhase } from "./budget";
import { taskContext } from "./context";
import { requestSignals } from "./coverage";
import { probeJob } from "./compute/collect";
import { isSubmittedJob, runningHandle } from "./compute/handle";
import {
  batchHead,
  prepareAction,
  prepareDecision,
  type ActionOptions,
  type ActionWait,
} from "./decide";
import { BROWSER_FALLBACK, composeEnding, type EndingKind } from "./endings";
import { countableFault, FAULT_LIMIT, recordFault } from "./faults";
import { RETRY_WAIT } from "./read-groups";
import { planTask, requestFor } from "./goal";
import { taskProviders, type TaskProviders } from "./model";
import {
  claimOperation,
  deferCapacity,
  deferForCapacity,
  isAttemptCurrent,
  OPERATION_MS,
  saveStep,
  surrenderAttempt,
  type Operation,
  type StepResult,
  type StepCommit,
} from "./operations";
import {
  canWork,
  taskComputeEnabled,
  taskPartialDeliveryEnabled,
} from "./policy";
import { TASK_POLICY_VERSION } from "./policy-version";
import { hostOf, parseComparisonRequest } from "./pricing-checks";
import { coverageDigest } from "./records";
import { currentIdentity, workerAllowed } from "./runtime-fence";
import { TASK_SLEEP_CAP_MS } from "./schedule-policy";
import { allChecked, isDelivering, settleRun, type Finish } from "./settlement";
import {
  RunError,
  loadWorkerRun,
  confirmDispatch,
  lockRun,
  milestone,
  runTransaction,
} from "./store";
import {
  isFinished,
  type ClaimIdentity,
  type Dispatch,
  type FileRef,
  type Lease,
  type RunRow,
  type WorkerIdentity,
} from "./types";
import { prepareReview, recheckCandidate, verifyCandidate } from "./verify";
import { ALLOWANCE_MESSAGE, allowanceResumeAt } from "./workflow-allowance";

const authorized = (run: RunRow) =>
  run.input.compute ? taskComputeEnabled(run.userId) : canWork(run.userId);

export type AdvanceResult =
  | { state: "advance" }
  | { state: "done"; nextId?: string }
  | { state: "sleep"; delayMs: number };
export type TaskServices = {
  providers?: TaskProviders;
  /** A test seam: awaited after a read group's last commit and after a delegation stage. */
  checkpoint?: (point: "group-saved" | "stage-saved") => Promise<void>;
  /** The worker identity every claim of this step uses; this build's own by default. Lets one
   * process stand in for several deployments. */
  identity?: ClaimIdentity;
};
const advance = { state: "advance" } as const;
const done = { state: "done" } as const;
const wait = (delayMs: number): AdvanceResult => ({
  state: "sleep",
  delayMs: Math.max(500, Math.ceil(delayMs)),
});

type PreparedOperation = {
  operation: Operation;
  execute: (lease: Lease) => Promise<StepResult | StepCommit>;
};

/** A read that is not yet due, or a submitted job still running: record one visible wait, with no
 * claim and no charge. */
async function waitForRead(
  run: RunRow,
  waitMs: number,
  identity: ClaimIdentity,
  message = RETRY_WAIT,
) {
  const delayMs = Math.min(90_000, Math.max(500, Math.ceil(waitMs)));
  await deferCapacity(run, delayMs, message, identity);
  return wait(delayMs);
}

/** Whether the checkpoint's policy or request interpretation no longer matches this build. */
export function policyStale(run: RunRow): boolean {
  return (
    run.work.policy !== TASK_POLICY_VERSION ||
    !run.work.coverage ||
    coverageDigest(run.work.coverage) !== coverageDigest(requestSignals(run))
  );
}

/** A candidate that passed every check under the current policy and is ready to publish. */
const isVerifiedReady = (run: RunRow) =>
  run.work.next === "publish" &&
  allChecked(run.work, run.goalVersion) &&
  !policyStale(run);

/** The delivering finish for a run at `publish`: Completed, or Phase 2 Partial with disclosed gaps. */
export function publishFinish(run: RunRow): Finish {
  return run.work.gaps?.length
    ? { status: "partial", deliver: true }
    : { status: "completed" };
}

async function prepareOperation(
  run: RunRow,
  signal: AbortSignal,
  services: TaskServices,
  endsAt: number,
  recheck: boolean,
  width?: number,
): Promise<PreparedOperation | ActionWait> {
  if (!recheck && run.work.next === "plan") {
    return {
      operation: { kind: "plan" },
      async execute() {
        const work = planTask(run);
        return {
          work,
          message: `Identified ${work.requirements.length} ${work.requirements.length === 1 ? "requirement" : "requirements"} to check`,
        };
      },
    };
  }
  const ctx = await taskContext(run);
  if (recheck) {
    return {
      operation: { kind: "verify" },
      execute: () => recheckCandidate(run, ctx),
    };
  }
  switch (run.work.next) {
    case "decide":
      return prepareDecision(
        run,
        ctx,
        signal,
        await taskProviders(run, services.providers),
      );
    case "act": {
      // Only a delegation's child decisions call a model during act, so only its wake
      // resolves the owner's providers.
      const head = batchHead(run, ctx);
      // A submitted long job is probed here, before planning, with no claim or model call.
      const handle =
        head && isSubmittedJob(head, run) ? runningHandle(head.receipt) : undefined;
      const job: ActionOptions["job"] =
        head && handle
          ? { id: head.id, probe: await probeJob(handle, signal, run) }
          : undefined;
      return prepareAction(run, ctx, signal, {
        providers:
          head?.tool === "delegate_research"
            ? await taskProviders(run, services.providers)
            : services.providers,
        checkpoint: services.checkpoint,
        endsAt,
        width,
        ...(job ? { job } : {}),
      });
    }
    case "verify":
      return {
        operation: { kind: "verify" },
        execute: () => verifyCandidate(run, ctx),
      };
    case "review":
      return prepareReview(
        run,
        ctx,
        signal,
        await taskProviders(run, services.providers),
      );
    default:
      throw new RunError("invalid");
  }
}

/** Compose a non-delivering ending from the run's check records, captures, actions and drafts. */
export async function endingFor(
  run: RunRow,
  kind?: EndingKind,
  reason?: string,
): Promise<Finish> {
  const [captures, actions, drafts] = await Promise.all([
    readSources(run),
    getActions(run),
    latestDrafts(run),
  ]);
  const discarded = new Set(run.work.discardedDrafts ?? []);
  const withheld = drafts.filter((d) => !discarded.has(d.id)).length;
  const spec = run.input.calendar
    ? null
    : parseComparisonRequest(requestFor(run));
  const products = spec?.items
    .map((item) => item.name ?? hostOf(item.url ?? "") ?? item.url ?? "")
    .filter(Boolean);
  const effects = actions.some(
    (a) =>
      (a.effect === "local" || a.effect === "external") &&
      a.state === "succeeded" &&
      Boolean(a.receipt),
  );
  const barrier = !run.input.calendar
    ? (browserBarrier(actions, run.goalVersion) ??
      (browserRequested(requestFor(run)) &&
      !captures.some((s) => s.browserState)
        ? BROWSER_FALLBACK
        : undefined))
    : undefined;
  return composeEnding({
    kind,
    reason,
    input: run.input,
    work: run.work,
    goalVersion: run.goalVersion,
    status: run.status,
    captures,
    products: products?.length ? products : undefined,
    withheld,
    barrier,
    effects,
  });
}

/** Reconcile any unsettled external delivery once, then settle the run with this ending: Failed,
 * or the daily Workflow allowance's. */
export async function failRun(
  run: RunRow,
  kind: "failed" | "faults" | "allowance",
  identity: ClaimIdentity = currentIdentity(),
): Promise<AdvanceResult> {
  if (run.status === "stopping") return wait(1000);
  if (!run.expiresAt) {
    let maybeClaimed = false;
    try {
      const reconciled = await reconcileDelivery(run, identity);
      if (reconciled === "stale") return wait(1000);
      maybeClaimed = reconciled !== "none";
    } catch (error) {
      if (error instanceof RunError && error.code === "stale")
        return wait(1000);
      if (error instanceof RunError && error.code === "fenced") throw error;
      maybeClaimed = true;
    }
    if (maybeClaimed) {
      const current = await loadWorkerRun({
        ...run,
        workflowId: run.workflowId!,
      });
      if (!current) return done;
      if (current.status === "stopping") return wait(1000);
      run = current;
    }
  }
  return finishRun(run, await endingFor(run, kind), identity);
}

async function finishRun(
  run: RunRow,
  finish: Finish,
  identity: ClaimIdentity,
): Promise<AdvanceResult> {
  const lease = await claimOperation(run, { kind: "finish" }, identity);
  let committed = false;
  try {
    if (isDelivering(finish)) {
      // Re-open immutable dependencies just before publication, outside the SQL
      // locks. A removed object cannot turn a passing review into a broken download.
      const inputs = await savedVersions(
        run.userId,
        run.threadId,
        run.input.files.map((f) => f.id),
      );
      if (inputs.length !== run.input.files.length)
        throw new RunError("unverified");
      await Promise.all(
        inputs
          .filter((f) => f.external)
          .map(async (f) => {
            if (!(await getChatFileForUser(run.userId, run.threadId, f.id)))
              throw new RunError("unverified");
          }),
      );
      const required: Pick<FileRef, "id" | "digest">[] = [
        ...(run.work.candidate?.files ?? []),
      ];
      // A tested script can be an undelivered edited draft. Its database
      // reference alone does not prove that its private object still exists.
      const script = run.work.computeProof?.script;
      if (
        script &&
        !inputs.some((file) => file.id === script.id) &&
        !required.some((file) => file.id === script.id)
      )
        required.push(script);
      await Promise.all(
        required.map(async (f) => {
          if ((await openDraft(run, f.id))?.digest !== f.digest)
            throw new RunError("unverified");
        }),
      );
    }
    const { nextId } = await settleRun(lease, finish);
    committed = true;
    return nextId ? { state: "done", nextId } : done;
  } catch (error) {
    if (
      isDelivering(finish) &&
      error instanceof RunError &&
      (error.code === "unverified" ||
        error.code === "capacity" ||
        error.code === "calendar")
    ) {
      // Rejected publication rolls the entire message pair and attachments back.
      // The lease still belongs to this generation until settlement commits.
      const fallbackKind: EndingKind =
        finish.status === "partial"
          ? finish.late
            ? "verified_late"
            : "blocked_items"
          : "publication";
      const { nextId } = await settleRun(
        lease,
        await endingFor(run, fallbackKind),
      );
      committed = true;
      return nextId ? { state: "done", nextId } : done;
    }
    throw error;
  } finally {
    // A lost COMMIT acknowledgement is safe. Completed rows have no live slot.
    if (!committed) await surrenderAttempt(lease).catch(() => {});
  }
}

const abandoned = (run: RunRow) =>
  run.status === "stopping" ||
  (run.expiresAt
    ? new Date(run.expiresAt) <= new Date(run.asOf)
    : run.remainingMs <= 0);

/** Settle a stopped or expired run in this process, with no model call: read back an unsettled
 * calendar send once, then finish. Undefined when the run moved or a lease is live. */
async function settleAbandoned(
  worker: WorkerIdentity,
  run: RunRow,
  identity: ClaimIdentity,
): Promise<AdvanceResult | undefined> {
  if (!run.expiresAt) {
    const reconciled = await reconcileDelivery(run, identity);
    if (reconciled === "stale") return;
    if (reconciled === "checked") {
      const current = await loadWorkerRun(worker);
      if (!current || current.leaseLive) return;
      run = current;
    }
  }
  const finish: Finish =
    run.status === "stopping"
      ? await endingFor(run, "cancelled")
      : run.expiresAt
        ? await endingFor(run, "wait")
        : isVerifiedReady(run)
          ? authorized(run) && taskPartialDeliveryEnabled(run.userId)
            ? { status: "partial", deliver: true, late: true }
            : await endingFor(run, "verified_late")
          : await endingFor(run, "time");
  return finishRun(run, finish, identity);
}

/** Only the recovery dispatcher calls this, after claiming an overdue terminal
 * intent. It cannot enter the model or action path, even if the claim is stale. */
export async function settleAbandonedTask({ id, dispatchKey }: Dispatch) {
  const identity = currentIdentity();
  const worker = { id, dispatchKey, workflowId: "recovery:" + dispatchKey };
  if (!(await confirmDispatch(worker, identity))) return;
  const run = await loadWorkerRun(worker);
  if (!run || run.leaseLive || !abandoned(run)) return;
  const result = await settleAbandoned(worker, run, identity);
  if (result?.state === "done") return result;
}

/** Release this generation until the allowance resets: the run waits with no scheduler, and the
 * recovery sweep starts it again after `resumeAt`. An owner wait keeps its status, and recovery
 * still settles it when its 24 hours end. */
async function parkForAllowance(
  run: RunRow,
  resumeAt: Date,
  identity: ClaimIdentity,
) {
  await runTransaction(async (db) => {
    const row = await lockRun(db, run);
    if (
      row.dispatchKey !== run.dispatchKey ||
      row.workflowId !== run.workflowId ||
      row.leaseLive ||
      row.status === "stopping" ||
      isFinished(row.status)
    )
      throw new RunError("stale");
    if (!(await workerAllowed(db, identity, row.id)))
      throw new RunError("fenced");
    const changed =
      !row.expiresAt &&
      (row.status !== "waiting" || row.message !== ALLOWANCE_MESSAGE);
    await db.query(
      `UPDATE chat_runs SET dispatch_key=gen_random_uuid(), workflow_id=NULL, delivery_until=NULL,
         status=CASE WHEN $3::boolean THEN 'waiting' ELSE status END,
         last_message=CASE WHEN $3::boolean THEN $4 ELSE last_message END,
         state_version=state_version+CASE WHEN $3::boolean THEN 1 ELSE 0 END,
         recover_at=least($2::timestamptz, coalesce(frozen_at+interval '24 hours', $2::timestamptz))
       WHERE id=$1`,
      [row.id, resumeAt.toISOString(), changed, ALLOWANCE_MESSAGE],
    );
    if (changed) await milestone(db, row.id);
  });
}

/**
 * Today's Workflow allowance is used up (workflow-allowance.ts), so this step must not advance
 * the run. Work that needs no model call finishes now: Stop, an expired run, and a run whose time
 * ends before the allowance resets, which publishes a verified result or ends with the
 * allowance ending. Any other run is parked until 00:00 UTC. The caller's Workflow run ends
 * either way; a run that moved meanwhile is left to recovery.
 */
export async function exhaustTask(
  worker: WorkerIdentity,
  identity: ClaimIdentity = currentIdentity(),
): Promise<{ state: "done"; nextId?: string }> {
  try {
    const run = await loadWorkerRun(worker);
    if (!run || run.leaseLive) return done;
    let result: AdvanceResult | undefined;
    if (abandoned(run)) {
      result = await settleAbandoned(worker, run, identity);
    } else {
      const now = new Date(run.asOf);
      const resumeAt = allowanceResumeAt(now);
      if (!run.expiresAt && now.getTime() + run.remainingMs <= resumeAt.getTime())
        result =
          authorized(run) && isVerifiedReady(run)
            ? await finishRun(run, publishFinish(run), identity)
            : await failRun(run, "allowance", identity);
      else await parkForAllowance(run, resumeAt, identity);
    }
    return result?.state === "done" ? result : done;
  } catch (error) {
    if (
      error instanceof RunError &&
      (error.code === "gone" || error.code === "stale" || error.code === "fenced")
    )
      return done;
    throw new Error("Task checkpoint unavailable.");
  }
}

/** The dispatcher claimed a run but today's allowance has no unit to start it: bind the claim
 * here, as settleAbandonedTask does, and settle or park the run with no Workflow run. */
export async function exhaustClaim({ id, dispatchKey }: Dispatch) {
  const identity = currentIdentity();
  const worker = { id, dispatchKey, workflowId: "recovery:" + dispatchKey };
  if (!(await confirmDispatch(worker, identity))) return;
  return exhaustTask(worker, identity);
}

/** What happened to a calendar send that may already have reached Google.
 * "none": nothing to check. "checked": the read-back ran and its result is saved.
 * "capacity" and "stale": try again later. "unavailable": no further read-back
 * can run (its allowance is used up, or the action is no longer checkable). */
type Reconciled = "none" | "checked" | "capacity" | "stale" | "unavailable";

/** A reclaimed write is never returned to the model as a pending tool.
 * Check the original calendar operation by id, even after its goal changed.
 * Stopped or expired tasks get a single best-effort read before settlement. */
async function reconcileDelivery(run:RunRow, identity:ClaimIdentity): Promise<Reconciled> {
  if (!run.input.calendar || run.runtimeVersion!==3) return "none";
  const actions = await getActions(run);
  const action = actions.find(a=>a.effect==="external" && (a.state==="unknown" || a.state==="executing"));
  if (!action) return "none";
  const step=prepareReadback(run,actions,action,AbortSignal.timeout(45_000));
  let lease: Lease | undefined;
  try {
    lease=await claimOperation(run,step.operation,identity);
    const result=await step.execute(lease);
    await saveStep(lease,result);
    return "checked";
  } catch (error) {
    if (lease) await surrenderAttempt(lease).catch(()=>{});
    if (error instanceof RunError) {
      if (error.code === "capacity" || error.code === "stale") return error.code;
      if (["budget", "unverified", "invalid"].includes(error.code)) return "unavailable";
    }
    throw error;
  }
}

async function runStep(
  run: RunRow,
  services: TaskServices,
  identity: ClaimIdentity,
): Promise<AdvanceResult> {
  if (run.leaseLive) return wait(3000);
  if (!run.expiresAt) {
    const reconciled = await reconcileDelivery(run, identity);
    // A stopped or expired task settles below whatever the read-back did,
    // reporting the send's outcome as it stands.
    const settling = run.status === "stopping" || run.remainingMs <= 0;
    if (reconciled === "stale") return wait(1000);
    if (reconciled === "checked") {
      if (!settling) return advance;
      const current = await loadWorkerRun({...run,workflowId:run.workflowId!});
      if (!current) return done;
      run = current;
    } else if (reconciled === "capacity" && !settling) {
      const delayMs = await deferForCapacity(run, identity);
      return wait(delayMs);
    } else if (reconciled === "unavailable" && !settling) {
      // Never let the model or the action path take over an unresolved send.
      return finishRun(run, await endingFor(run, "calendar_unknown"), identity);
    }
  }
  if (run.status === "stopping")
    return finishRun(run, await endingFor(run, "cancelled"), identity);
  if (run.expiresAt) {
    const remaining =
      new Date(run.expiresAt).getTime() - new Date(run.asOf).getTime();
    if (remaining > 0) return wait(Math.min(TASK_SLEEP_CAP_MS, remaining));
    return finishRun(run, await endingFor(run, "wait"), identity);
  }
  if (!authorized(run))
    return finishRun(run, await endingFor(run, "auth"), identity);
  const phase = taskTimePhase(run.remainingMs, run.input.budgetMinutes);
  if (
    phase === "expired" ||
    (phase === "delivery" &&
      !["verify", "review", "publish", "finish"].includes(run.work.next))
  ) {
    if (isVerifiedReady(run))
      return finishRun(
        run,
        taskPartialDeliveryEnabled(run.userId)
          ? { status: "partial", deliver: true, late: true }
          : await endingFor(run, "verified_late"),
        identity,
      );
    return finishRun(run, await endingFor(run, "time"), identity);
  }
  const recheck =
    (run.work.next === "review" || run.work.next === "publish") &&
    policyStale(run);
  if (run.work.next === "publish" && !recheck)
    return finishRun(run, publishFinish(run), identity);
  if (run.work.next === "finish") {
    const ending = run.work.ending;
    const kind =
      ending?.kind ??
      (ending?.status === "cancelled"
        ? "cancelled"
        : ending?.status === "failed"
          ? "failed"
          : undefined);
    return finishRun(
      run,
      await endingFor(run, kind, ending?.reason),
      identity,
    );
  }
  if (run.wakeInMs > 0) return wait(Math.min(run.wakeInMs, run.remainingMs));

  const worker: WorkerIdentity = {
    id: run.id,
    dispatchKey: run.dispatchKey,
    workflowId: run.workflowId!,
  };
  const startVersion = run.version;
  const startGoalVersion = run.goalVersion;
  const cancelled = new AbortController();
  const timeoutMs = Math.max(1, Math.min(run.remainingMs, OPERATION_MS));
  const endsAt = Date.now() + timeoutMs;
  const signal = AbortSignal.any([
    cancelled.signal,
    AbortSignal.timeout(timeoutMs),
  ]);
  let lease: Lease | undefined;
  let watcher: ReturnType<typeof setInterval> | undefined;
  let committed = false;
  try {
    let step = await prepareOperation(run, signal, services, endsAt, recheck);
    if ("waitMs" in step)
      return await waitForRead(run, step.waitMs, identity, step.message);
    signal.throwIfAborted();
    try {
      lease = await claimOperation(run, step.operation, identity);
    } catch (error) {
      // The day's operations had no room for every read of a group. The claim rolled back,
      // so prepare the same step again at width one, where today's mapping applies.
      if (!(error instanceof RunError) || error.code !== "narrow") throw error;
      step = await prepareOperation(run, signal, services, endsAt, recheck, 1);
      if ("waitMs" in step)
        return await waitForRead(run, step.waitMs, identity, step.message);
      signal.throwIfAborted();
      lease = await claimOperation(run, step.operation, identity);
    }
    const current = lease;
    let checking = false;
    const revalidate = async () => {
      if (checking || signal.aborted) return;
      checking = true;
      try {
        if (!authorized(run) || !(await isAttemptCurrent(current)))
          cancelled.abort();
      } catch {
        cancelled.abort();
      } finally {
        checking = false;
      }
    };
    await revalidate();
    signal.throwIfAborted();
    watcher = setInterval(() => void revalidate(), 2000);
    const result = await step.execute(current);
    signal.throwIfAborted();
    if (!authorized(run)) return advance;
    const delay = await saveStep(lease, result);
    committed = true;
    return delay ? wait(delay) : advance;
  } catch (error) {
    const operation = lease?.operation;
    if (lease) {
      await surrenderAttempt(lease);
      run = { ...run, generation: lease.generation };
      lease = undefined;
    }
    if (cancelled.signal.aborted) return advance;
    // A calendar send may already have reached Google. Surrender turned a
    // claimed send into "unknown", and the next wake reads it back by id first.
    // Never settle on a timeout with that outcome unchecked.
    if (
      signal.aborted &&
      run.input.calendar &&
      (operation === "effect" || operation === "reconcile")
    )
      return advance;
    if (error instanceof RunError) {
      switch (error.code) {
        case "stale":
          return wait(1000);
        case "gone":
          return done;
        // The operator's controls refuse this worker. Nothing changed: the Workflow run ends,
        // and recovery by an allowed deployment takes over. Never counted as a fault.
        case "fenced":
          return done;
        // Only a claim wider than one read is narrowed, and that is retried above.
        case "narrow":
        case "capacity": {
          const delayMs = await deferForCapacity(run, identity);
          return wait(delayMs);
        }
        case "calendar":
          return finishRun(
            run,
            await endingFor(run, "calendar_access"),
            identity,
          );
        case "budget":
          return finishRun(run, await endingFor(run, "budget"), identity);
        case "unverified":
          return finishRun(run, await endingFor(run, "unverified"), identity);
        case "invalid": {
          const current = await loadWorkerRun(worker);
          if (!current) return done;
          if (
            current.version !== startVersion ||
            current.goalVersion !== startGoalVersion
          )
            return wait(1000);
          return failRun(current, "failed", identity);
        }
      }
    }
    if (signal.aborted)
      return finishRun(run, await endingFor(run, "timeout"), identity);
    if (countableFault(error)) {
      const count = await recordFault(worker).catch(() => null);
      if (count !== null && count >= FAULT_LIMIT) {
        const current = await loadWorkerRun(worker);
        if (!current) return done;
        return failRun(current, "faults", identity);
      }
    }
    throw error;
  } finally {
    if (watcher) clearInterval(watcher);
    cancelled.abort();
    if (lease && !committed) await surrenderAttempt(lease).catch(() => {});
  }
}

/** One wake, one lease. A read group charges one attempt and one daily operation per read.
 * There is no request or browser signal. A scheduler sees only opaque control data and
 * never receives an error object. The worker identity is resolved once, here, for every
 * claim of the step. */
export async function advanceTask(
  worker: WorkerIdentity,
  services: TaskServices = {},
): Promise<AdvanceResult> {
  const identity = services.identity ?? currentIdentity();
  try {
    const run = await loadWorkerRun(worker);
    return run ? await runStep(run, services, identity) : done;
  } catch (error) {
    if (error instanceof RunError && error.code === "gone") return done;
    if (error instanceof RunError && error.code === "stale") return wait(1000);
    if (error instanceof RunError && error.code === "fenced") return done;
    // The scheduler retries state acquisition after a database outage. Lost writes
    // are fenced by generation, and unsuccessful calls never reset reservations.
    throw new Error("Task checkpoint unavailable.");
  }
}
