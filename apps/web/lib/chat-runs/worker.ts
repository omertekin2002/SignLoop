import { randomInt } from "node:crypto";
import { getChatFileForUser } from "@/lib/server-db";
import { getActions, openDraft, readSources, savedVersions } from "./artifacts";
import { browserBarrier } from "./browser/messages";
import { browserRequested } from "./browser/pages";
import { prepareReadback } from "./calendar/delivery";
import { taskTimePhase } from "./budget";
import { taskContext } from "./context";
import { prepareAction, prepareDecision, type ActionWait } from "./decide";
import { RETRY_WAIT } from "./read-groups";
import { clip } from "./text";
import { compileGoal, instructionsFor, planTask, requestFor } from "./goal";
import { taskProviders, type TaskProviders } from "./model";
import {
  claimOperation,
  deferCapacity,
  isAttemptCurrent,
  OPERATION_MS,
  saveStep,
  surrenderAttempt,
  type Operation,
  type StepResult,
  type StepCommit,
} from "./operations";
import { canWork, taskComputeEnabled } from "./policy";
import { settleRun, type Finish } from "./settlement";
import { RunError, loadWorkerRun, confirmDispatch } from "./store";
import type { Dispatch, FileRef, Lease, RunRow, WorkerIdentity } from "./types";
import { prepareReview, verifyCandidate } from "./verify";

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

/** A read that is not yet due: record one visible wait, with no claim and no charge. */
async function waitForRead(run: RunRow, waitMs: number) {
  const delayMs = Math.min(90_000, Math.max(500, Math.ceil(waitMs)));
  await deferCapacity(run, delayMs, RETRY_WAIT);
  return wait(delayMs);
}

async function prepareOperation(
  run: RunRow,
  signal: AbortSignal,
  services: TaskServices,
  endsAt: number,
  width?: number,
): Promise<PreparedOperation | ActionWait> {
  if (run.work.next === "plan") {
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
      const head = ctx.actions.find(
        (a) =>
          a.batch === run.work.batch &&
          a.goalVersion === run.goalVersion &&
          (a.state === "pending" || a.state === "executing"),
      );
      return prepareAction(run, ctx, signal, {
        providers:
          head?.tool === "delegate_research"
            ? await taskProviders(run, services.providers)
            : services.providers,
        checkpoint: services.checkpoint,
        endsAt,
        width,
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

async function gaps(run: RunRow, reason: string): Promise<Finish> {
  // Report only independently observed work. A rejected candidate, old file or
  // unsanitized provider failure must never masquerade as a partial deliverable.
  const sources = await readSources(run);
  const checked = new Set(
    sources.filter((s) => s.status >= 200 && s.status < 300).map((s) => s.url),
  );
  const unavailable = new Set(
    sources.filter((s) => !checked.has(s.url)).map((s) => s.url),
  );
  // A candidate that failed a different check is still withheld in full.
  // Never emit its text or raw tool/provider error messages as follow-up advice.
  const items = compileGoal(instructionsFor(run));
  const gaps = items
    .slice(0, 4)
    .map((r) => "- `" + clip(r.criterion.replace(/[\s`]+/g, " "), 160) + "`");
  if (items.length > gaps.length)
    gaps.push(
      `- ${items.length - gaps.length} more items in the saved request`,
    );
  const hosts = [
    ...new Set(
      [...unavailable]
        .map((value) => {
          try {
            return new URL(value).hostname;
          } catch {
            return "";
          }
        })
        .filter(Boolean),
    ),
  ].slice(0, 4);
  const portions = [
    reason,
    !run.input.calendar && browserRequested(requestFor(run))
      ? (browserBarrier(await getActions(run), run.goalVersion) ??
        (!sources.some((s) => s.browserState)
          ? "No permitted browser view could be verified. Check the exact public page address and browser access."
          : ""))
      : "",
    checked.size
      ? `I retrieved ${checked.size} ${checked.size === 1 ? "page" : "pages"}. The final result is unverified.`
      : "",
    unavailable.size
      ? `I could not read ${unavailable.size} requested ${unavailable.size === 1 ? "page" : "pages"}${hosts.length ? " (" + hosts.join(", ") + ")" : ""}. An accessible source could resolve that gap.`
      : "",
    gaps.length ? "Still to verify\n\n" + gaps.join("\n") : "",
    ...[...checked]
      .filter((url) => url.length <= 320)
      .slice(0, 5)
      .map((url) => `- <${url}>`),
  ];
  return {
    status: checked.size ? "partial" : "blocked",
    reason: portions.filter(Boolean).join("\n\n"),
  };
}

async function finishRun(run: RunRow, finish: Finish): Promise<AdvanceResult> {
  const lease = await claimOperation(run, { kind: "finish" });
  let committed = false;
  try {
    if (finish.status === "completed") {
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
      finish.status === "completed" &&
      error instanceof RunError &&
      (error.code === "unverified" || error.code === "capacity" || error.code === "calendar")
    ) {
      // Rejected publication rolls the entire message pair and attachments back.
      // The lease still belongs to this generation until settlement commits.
      const { nextId } = await settleRun(lease, {
        status: "blocked",
        reason: "The final result or its files could no longer be verified.",
      });
      committed = true;
      return nextId ? { state: "done", nextId } : done;
    }
    throw error;
  } finally {
    // A lost COMMIT acknowledgement is safe. Completed rows have no live slot.
    if (!committed) await surrenderAttempt(lease).catch(() => {});
  }
}

/** Only the recovery dispatcher calls this, after claiming an overdue terminal
 * intent. It cannot enter the model or action path, even if the claim is stale. */
export async function settleAbandonedTask({ id, dispatchKey }: Dispatch) {
  const worker = { id, dispatchKey, workflowId: "recovery:" + dispatchKey };
  if (!(await confirmDispatch(worker))) return;
  let run = await loadWorkerRun(worker);
  if (!run || run.leaseLive) return;
  const expired = run.expiresAt
    ? new Date(run.expiresAt) <= new Date(run.asOf)
    : run.remainingMs <= 0;
  if (!expired && run.status !== "stopping") return;
  if (!run.expiresAt) {
    const reconciled = await reconcileDelivery(run);
    if (reconciled === "stale") return;
    if (reconciled === "checked") {
      run = await loadWorkerRun(worker);
      if (!run || run.leaseLive) return;
    }
  }
  const result = await finishRun(
    run,
    run.status === "stopping"
      ? { status: "cancelled", reason: "You stopped this task." }
      : await gaps(
          run,
          run.expiresAt
            ? "The 24-hour wait for your response ended."
            : "Time ran out before I could verify every requirement.",
        ),
  );
  if (result.state === "done") return result;
}

/** What happened to a calendar send that may already have reached Google.
 * "none": nothing to check. "checked": the read-back ran and its result is saved.
 * "capacity" and "stale": try again later. "unavailable": no further read-back
 * can run (its allowance is used up, or the action is no longer checkable). */
type Reconciled = "none" | "checked" | "capacity" | "stale" | "unavailable";

/** A reclaimed write is never returned to the model as a pending tool.
 * Check the original calendar operation by id, even after its goal changed.
 * Stopped or expired tasks get a single best-effort read before settlement. */
async function reconcileDelivery(run:RunRow): Promise<Reconciled> {
  if (!run.input.calendar || run.runtimeVersion!==3) return "none";
  const actions = await getActions(run);
  const action = actions.find(a=>a.effect==="external" && (a.state==="unknown" || a.state==="executing"));
  if (!action) return "none";
  const step=prepareReadback(run,actions,action,AbortSignal.timeout(45_000));
  let lease: Lease | undefined;
  try {
    lease=await claimOperation(run,step.operation);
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
): Promise<AdvanceResult> {
  if (run.leaseLive) return wait(3000);
  if (!run.expiresAt) {
    const reconciled = await reconcileDelivery(run);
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
      const delayMs = randomInt(8_000, 15_001);
      await deferCapacity(run, delayMs);
      return wait(delayMs);
    } else if (reconciled === "unavailable" && !settling) {
      // Never let the model or the action path take over an unresolved send.
      return finishRun(
        run,
        await gaps(
          run,
          "Google Calendar couldn't be checked again, so the invitation's outcome is unknown. Check Google Calendar before trying again.",
        ),
      );
    }
  }
  if (run.status === "stopping")
    return finishRun(run, {
      status: "cancelled",
      reason: "You stopped this task.",
    });
  if (run.expiresAt) {
    const remaining =
      new Date(run.expiresAt).getTime() - new Date(run.asOf).getTime();
    if (remaining > 0) return wait(Math.min(15 * 60_000, remaining));
    return finishRun(
      run,
      await gaps(run, "The 24-hour wait for your response ended."),
    );
  }
  if (!authorized(run))
    return finishRun(run, {
      status: "blocked",
      reason: "Background work is no longer enabled for this account.",
    });
  const phase = taskTimePhase(run.remainingMs, run.input.budgetMinutes);
  if (
    phase === "expired" ||
    (phase === "delivery" &&
      !["verify", "review", "publish", "finish"].includes(run.work.next))
  )
    return finishRun(
      run,
      await gaps(run, "Time ran out before I could verify every requirement."),
    );
  if (run.work.next === "publish")
    return finishRun(run, { status: "completed" });
  if (run.work.next === "finish") {
    const ending = run.work.ending;
    return finishRun(
      run,
      ending && ending.status !== "blocked"
        ? ending
        : await gaps(run, ending?.reason ?? "I could not verify this task."),
    );
  }
  if (run.wakeInMs > 0) return wait(Math.min(run.wakeInMs, run.remainingMs));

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
    let step = await prepareOperation(run, signal, services, endsAt);
    if ("waitMs" in step) return await waitForRead(run, step.waitMs);
    signal.throwIfAborted();
    try {
      lease = await claimOperation(run, step.operation);
    } catch (error) {
      // The day's operations had no room for every read of a group. The claim rolled back,
      // so prepare the same step again at width one, where today's mapping applies.
      if (!(error instanceof RunError) || error.code !== "narrow") throw error;
      step = await prepareOperation(run, signal, services, endsAt, 1);
      if ("waitMs" in step) return await waitForRead(run, step.waitMs);
      signal.throwIfAborted();
      lease = await claimOperation(run, step.operation);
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
        // Only a claim wider than one read is narrowed, and that is retried above.
        case "narrow":
        case "capacity": {
          const delayMs = randomInt(8_000, 15_001);
          await deferCapacity(run, delayMs);
          return wait(delayMs);
        }
        case "calendar":
          return finishRun(run,{status:"blocked",reason:"Google Calendar access changed or could not be verified. Check the connection in Settings."});
        case "budget":
          return finishRun(
            run,
            await gaps(run, "This task reached its usage limit."),
          );
        case "unverified":
        case "invalid":
          return finishRun(
            run,
            await gaps(
              run,
              "I could not safely verify the saved evidence or continue from this checkpoint.",
            ),
          );
      }
    }
    if (signal.aborted)
      return finishRun(
        run,
        await gaps(
          run,
          "A step timed out before its result could be verified.",
        ),
      );
    throw error;
  } finally {
    if (watcher) clearInterval(watcher);
    cancelled.abort();
    if (lease && !committed) await surrenderAttempt(lease).catch(() => {});
  }
}

/** One wake, one lease. A read group charges one attempt and one daily operation per read.
 * There is no request or browser signal. A scheduler sees only opaque control data and
 * never receives an error object. */
export async function advanceTask(
  worker: WorkerIdentity,
  services: TaskServices = {},
): Promise<AdvanceResult> {
  try {
    const run = await loadWorkerRun(worker);
    return run ? await runStep(run, services) : done;
  } catch (error) {
    if (error instanceof RunError && error.code === "gone") return done;
    if (error instanceof RunError && error.code === "stale") return wait(1000);
    // The scheduler retries state acquisition after a database outage. Lost writes
    // are fenced by generation, and unsuccessful calls never reset reservations.
    throw new Error("Task checkpoint unavailable.");
  }
}
