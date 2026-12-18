import { z } from "zod";
import { detectStall, taskTimePhase, type TaskUsage } from "./budget";
import { nodeDraw } from "./retry-draw";
import { decisionRetryDelay, RETRY, retryPhaseFits } from "./retry-policy";
import {
  blockItems,
  focusedFeedback,
  itemLabel,
  STALLED_FEEDBACK,
  strikeItems,
  unresolved,
  type BlockDetail,
  type UnresolvedItem,
} from "./records";
import { clip } from "./text";
import { canonicalDigest } from "./store";
import type { NewCapture } from "./artifacts";
import type { TaskContext } from "./context";
import type {
  Blocker,
  CheckRecord,
  RunAction,
  RunRow,
  RunWork,
} from "./types";
import type { StepResult } from "./operations";

const documentWindow = z.object({
  input: z.object({ fileId: z.uuid(), expectedVersion: z.uuid().optional() }),
  result: z.object({
    offset: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative().nullable(),
    characterCount: z.number().int().nonnegative(),
  }),
});

function readWindows(actions: RunAction[]) {
  return actions.flatMap((action) => {
    if (
      !["read_file", "read_file_range"].includes(action.tool) ||
      action.state !== "succeeded"
    )
      return [];
    const parsed = documentWindow.safeParse(action);
    if (!parsed.success) return [];
    const { input, result } = parsed.data;
    return [
      {
        id: input.expectedVersion ?? input.fileId,
        start: result.offset,
        end: result.nextOffset ?? result.characterCount,
      },
    ];
  });
}

/** Use the reader's actual boundaries. Reopening a subset of a previous
 * window, or two adjacent windows, adds no new document evidence. */
function addsDocumentEvidence(batch: RunAction[], previous: RunAction[]) {
  const windows = readWindows(batch);
  if (!windows.length) return false;
  const earlier = readWindows(previous).sort((a, b) => a.start - b.start);
  return windows.some(({ id, start, end }) => {
    let covered = start;
    for (const old of earlier) {
      if (old.start > covered) break;
      if (old.id === id) covered = Math.max(covered, old.end);
    }
    return covered < end;
  });
}

/** Score the entire batch, including the last result still awaiting commit.
 * Changing the action or version ID alone cannot turn a repeat into progress. */
export function batchProgress(
  batch: RunAction[],
  ctx: Pick<TaskContext, "actions" | "sources">,
  current: NewCapture[] = [],
) {
  const ids = new Set(batch.map((a) => a.id));
  const previous = ctx.actions.filter(
    (a) => !ids.has(a.id) && a.state === "succeeded",
  );
  const readable = (page: NewCapture) =>
    page.status >= 200 && page.status < 300;
  const pages = ctx.sources.filter(readable);
  const earlier = pages.filter((s) => !ids.has(s.actionId));
  const newSource = [
    ...pages.filter((s) => ids.has(s.actionId)),
    ...current.filter(readable),
  ].some(
    (s) =>
      !earlier.some(
        (old) =>
          old.url === s.url &&
          old.passage === s.passage &&
          old.browserState === s.browserState,
      ),
  );

  // Normalize a discard to the original name, format and content digest. A
  // create/discard cycle would otherwise get a new fingerprint on each pass.
  const versions = new Map<string, string>();
  for (const a of [...previous, ...batch]) {
    const result = a.result;
    if (
      ["create_file", "export_file", "edit_file"].includes(a.tool) &&
      a.state === "succeeded" &&
      result &&
      typeof result === "object" &&
      "id" in result &&
      typeof result.id === "string"
    )
      versions.set(result.id, a.digest);
  }
  const identity = (a: RunAction) => {
    const input = a.input;
    if (
      ["edit_file", "export_file"].includes(a.tool) &&
      a.result &&
      typeof a.result === "object" &&
      "digest" in a.result &&
      typeof a.result.digest === "string"
    )
      return a.result.digest;
    if (
      a.tool === "discard_draft" &&
      input &&
      typeof input === "object" &&
      "id" in input &&
      typeof input.id === "string"
    )
      return versions.get(input.id) ?? a.digest;
    return a.digest;
  };
  const changedFile = batch.some(
    (a) =>
      a.state === "succeeded" &&
      [
        "create_file",
        "discard_draft",
        "deliver_file",
        "edit_file",
        "export_file",
        "inspect_file",
        "run_code",
        "run_tests",
      ].includes(a.tool) &&
      !previous.some(
        (old) => old.tool === a.tool && identity(old) === identity(a),
      ),
  );
  const newEvidence = batch.some(
    (a) =>
      a.state === "succeeded" &&
      (((a.effect === "local" || a.effect === "external") && !!a.receipt) ||
        ([
          "calendar_free_busy",
          "draft_invitation",
          "read_contract",
          "get_notes",
          "get_analysis",
          "list_decisions",
          "check_quotes",
        ].includes(a.tool) &&
          !previous.some(
            (old) =>
              old.digest === a.digest &&
              canonicalDigest(old.result) === canonicalDigest(a.result),
          ))),
  );
  return {
    key: batch.map((a) => [a.tool, identity(a), a.state]).sort(),
    progress:
      newEvidence ||
      newSource ||
      changedFile ||
      addsDocumentEvidence(batch, previous),
  };
}

export type Stall = "continue" | "change_strategy" | "blocked";
const MAX_PROGRESS_HISTORY = 64;

/** Only durable evidence, a changed deliverable or new verdicts count toward progress.
 * Skip short-lived call IDs, server timestamps and prose when detecting repeated failures.
 * Appends the progress entry and reports the stall decision; it never finishes the run
 * (applyStall is the one policy for what a stall does). */
export function recordProgress(
  run: RunRow,
  work: RunWork,
  key: unknown,
  progress: boolean,
): { work: RunWork; stall: Stall } {
  const fingerprint = canonicalDigest(key);
  const goalVersion = run.goalVersion;
  const stall = progress
    ? "continue"
    : detectStall(work.progress, goalVersion, fingerprint);
  return {
    work: {
      ...work,
      progress: [
        ...work.progress.slice(-(MAX_PROGRESS_HISTORY - 1)),
        { fingerprint, goalVersion, progress },
      ],
    },
    stall,
  };
}

const STALL_REASON = "Repeated attempts made no further progress.";
const BLOCKED_ITEMS_REASON =
  "I finished the work I could do, but some items can't be completed.";
const ANSWER_REJECTED_REASON =
  "The answer kept failing SignLoop's checks of its links, citations or claims.";

const blockersAt = (work: RunWork, goalVersion: number) =>
  (work.blockers ?? []).filter((b) => b.goalVersion === goalVersion);

const finishWith = (
  work: RunWork,
  kind: "stall" | "blocked_items" | "answer_rejected",
  reason: string,
): RunWork => ({
  ...work,
  next: "finish",
  pending: undefined,
  pendingCalls: undefined,
  batch: undefined,
  ending: { status: "blocked", reason, kind },
});

/**
 * The single stall policy, for every caller of recordProgress (the invalid-proposal path,
 * settleBatch and repair). `change_strategy` asks for a materially different approach, naming
 * the focused item. `blocked` blocks the focused item when it belongs to a requirement and keeps
 * going while unresolved, unblocked items remain; with nothing failing it ends the run.
 */
export function applyStall(
  run: Pick<RunRow, "goalVersion">,
  work: RunWork,
  stall: Stall,
  records: readonly CheckRecord[] = [],
): { work: RunWork; message?: string } {
  void records;
  const goalVersion = run.goalVersion;
  if (stall === "continue") return { work };
  if (stall === "change_strategy") {
    const focus = work.focus;
    const label = focus
      ? itemLabel(work, focus.requirementId, focus.subject)
      : null;
    const line = label
      ? `${STALLED_FEEDBACK} The stalled item: ${label}.`
      : STALLED_FEEDBACK;
    // Focused feedback already holds the line when the item failed twice the same way.
    if (work.feedback?.includes(STALLED_FEEDBACK)) return { work };
    return {
      work: {
        ...work,
        feedback: clip([line, work.feedback].filter(Boolean).join("\n"), 2600),
      },
    };
  }
  const open = unresolved(work, goalVersion);
  const focus = work.focus;
  const item =
    focus?.requirementId != null
      ? open.find(
          (i) =>
            i.requirementId === focus.requirementId &&
            i.subject === focus.subject,
        )
      : undefined;
  if (!item)
    return {
      work: finishWith(work, "stall", STALL_REASON),
      message: STALL_REASON,
    };
  const blocked = blockItems(
    work,
    [{ ...item, detail: { kind: "stalled" } }],
    goalVersion,
  );
  const rest = unresolved(blocked.work, goalVersion);
  if (rest.length)
    return {
      work: {
        ...blocked.work,
        next: "decide",
        feedback: focusedFeedback(blocked.work, goalVersion),
        focus: {
          requirementId: rest[0]!.requirementId,
          subject: rest[0]!.subject,
        },
      },
      message: blocked.message,
    };
  return {
    work: finishWith(blocked.work, "blocked_items", BLOCKED_ITEMS_REASON),
    message: blocked.message,
  };
}

export type RepairOptions = {
  /** The failure texts of this verification, for the repair fingerprint (today's key). */
  failures?: readonly string[];
  /** App-derived values for a blocked item's catalogue text (host, HTTP status, permission). */
  detail?: (item: UnresolvedItem) => BlockDetail | undefined;
  /** A reply-level item that fails only because of blocked items (the reply cites their pages
   * that could not be read): it never ends the run as answer_rejected and never keeps it open,
   * so the blocked items decide the ending (blocked_items, or P1's gaps). */
  symptom?: (item: UnresolvedItem, blockers: readonly Blocker[]) => boolean;
  /** Phase 2 (CHAT_TASK_PARTIAL_DELIVERY): deliver the verified part with the blocked items
   * reported as not done, once, instead of finishing report-only. */
  partialDelivery?: boolean;
};

const GAP_FEEDBACK = (labels: string) =>
  `These items stay unmet: ${labels}. Submit your answer now. Keep every verified part, mark each unmet item as not done (write Unknown for a price and say why), and do not claim any of them.`;

/**
 * A failed verification or review. `work` already holds this check's records; `records` are the
 * records it wrote, which take strikes: the second equivalent failure of an item asks for a
 * different approach (focused feedback), the third blocks it (or, for a reply-level item, ends
 * the run). Batch-level stall detection keeps today's repair fingerprint. The run ends when only
 * blocked items remain; otherwise the next decision gets the smallest unresolved item first.
 */
export function repair(
  run: RunRow,
  records: readonly CheckRecord[],
  work: RunWork = run.work,
  options: RepairOptions = {},
): StepResult {
  const goalVersion = run.goalVersion;
  const failures =
    options.failures ??
    records.filter((r) => r.result === "failed").map((r) => r.feedback);
  const deliverable =
    (work.candidate?.files.length ?? 0) > 0 ||
    (work.coverage ?? []).some((s) => s.kind === "format");
  let next: RunWork = {
    ...work,
    next: "decide",
    reviewedDigest: undefined,
    verifiedDigest: undefined,
    retries: 0,
    candidate: undefined,
    exceptions: undefined,
    reviewBytes: undefined,
    evidenceDigest: undefined,
    effectDigest: undefined,
    calendarDigest: undefined,
    quoteChecks: undefined,
    computeProof: undefined,
  };
  const struck = strikeItems(next, records);
  next = struck.work;
  let message = "";
  const blockable = struck.reached.filter((i) => i.requirementId !== null);
  if (blockable.length) {
    const blocked = blockItems(
      next,
      blockable.map((item) => ({ ...item, detail: options.detail?.(item) })),
      goalVersion,
    );
    next = blocked.work;
    message = blocked.message;
  }
  const blockers = blockersAt(next, goalVersion);
  const symptom = (item: UnresolvedItem) =>
    item.requirementId === null &&
    blockers.length > 0 &&
    !!options.symptom?.(item, blockers);
  const open = unresolved(next, goalVersion).filter((item) => !symptom(item));
  next = {
    ...next,
    feedback:
      focusedFeedback(next, goalVersion) ||
      clip([...new Set(failures)].slice(0, 12).join("\n"), 2400),
    ...(open.length
      ? {
          focus: {
            requirementId: open[0]!.requirementId,
            subject: open[0]!.subject,
          },
        }
      : {}),
  };
  const recorded = recordProgress(
    run,
    next,
    [
      "repair",
      failures.map((f) => f.replace(/\b[0-9a-f-]{30,}\b/gi, "<id>")).sort(),
    ],
    false,
  );
  next = recorded.work;
  // A reply-level item is never blocked: its third equivalent failure ends the run, unless it
  // only repeats a blocked item's unreadable page.
  if (struck.reached.some((i) => i.requirementId === null && !symptom(i)))
    return {
      work: finishWith(next, "answer_rejected", ANSWER_REJECTED_REASON),
      failure: true,
      message: ANSWER_REJECTED_REASON,
    };
  const stalled = applyStall(run, next, recorded.stall, records);
  next = stalled.work;
  message = stalled.message ?? message;
  if (
    next.next !== "finish" &&
    !open.length &&
    blockersAt(next, goalVersion).length
  ) {
    if (options.partialDelivery && deliverable && !next.gaps?.length) {
      const gaps = blockersAt(next, goalVersion);
      next = {
        ...next,
        gaps,
        feedback: GAP_FEEDBACK(
          gaps
            .map((g) => itemLabel(next, g.requirementId, g.subject))
            .join("; "),
        ),
      };
    } else next = finishWith(next, "blocked_items", BLOCKED_ITEMS_REASON);
  }
  return {
    work: next,
    failure: true,
    message:
      message ||
      (next.next === "finish"
        ? "Required work is still unverified"
        : "Found a gap. Checking a correction."),
  };
}

/** At most two new attempts after a failed operation. Each starts at a new,
 * charged checkpoint. Switching providers in one attempt is metered separately.
 * `hintMs` is the delay the retry's own provider asked for (retry-policy.ts
 * decisionHint). It is honoured only while the retry still starts in the phase
 * it needs: work time for a decision, before expiry for a review, which may run
 * in the delivery phase. Otherwise the wait is the hint-free one. `elapsedMs` is
 * the time this step has used since it was prepared (the failed call included),
 * which the wait starts after: `run.remainingMs` was read before it. It only
 * moves that phase check, so a delay without a hint never depends on it. */
export function retryDecision(
  run: RunRow,
  usage: Partial<TaskUsage>,
  permanent = false,
  hintMs?: number,
  elapsedMs = 0,
): StepResult {
  const retries = (run.work.retries ?? 0) + 1;
  const review = run.work.next === "review";
  const spent = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  if (permanent || retries > RETRY.decision.retries) {
    const reason = review
      ? "The independent reviewer could not verify every requirement."
      : "The model could not produce a usable next step.";
    return {
      work: {
        ...run.work,
        next: "finish",
        // The kind ("model" or "review") is recovered from this unchanged reason
        // (endings.ts kindOfReason), so the stored ending keeps its pinned shape.
        ending: { status: "blocked", reason },
      },
      message: reason,
      failure: true,
      usage,
    };
  }
  return {
    work: { ...run.work, retries },
    status: "waiting",
    delayMs: decisionRetryDelay(retries, nodeDraw, hintMs, (delayMs) =>
      retryPhaseFits(
        taskTimePhase(
          run.remainingMs - spent - delayMs,
          run.input.budgetMinutes,
        ),
        review,
      ),
    ),
    message: review
      ? "Retrying the independent check"
      : "Retrying the model request",
    failure: true,
    usage,
  };
}
