import { randomInt } from "node:crypto";
import { z } from "zod";
import { detectStall, type TaskUsage } from "./budget";
import { clip } from "./text";
import { canonicalDigest } from "./store";
import type { NewCapture } from "./artifacts";
import type { TaskContext } from "./context";
import type { RunAction, RunRow, RunWork } from "./types";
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

/** Only durable evidence, a changed deliverable or new verdicts count toward progress.
 * Skip short-lived call IDs, server timestamps and prose when detecting repeated failures. */
export function recordProgress(
  run: RunRow,
  work: RunWork,
  key: unknown,
  progress: boolean,
): RunWork {
  const fingerprint = canonicalDigest(key);
  const goalVersion = run.goalVersion;
  const stall = progress
    ? "continue"
    : detectStall(work.progress, goalVersion, fingerprint);
  const next = {
    ...work,
    progress: [
      ...work.progress.slice(-15),
      { fingerprint, goalVersion, progress },
    ],
  };
  if (stall === "blocked")
    return {
      ...next,
      next: "finish",
      ending: {
        status: "blocked",
        reason: "A different approach still left required work unverified.",
      },
    };
  if (stall === "change_strategy")
    return {
      ...next,
      feedback: clip(
        [
          "This approach has stalled. Try one materially different source or method. Continue independent work first.",
          next.feedback,
        ]
          .filter(Boolean)
          .join("\n"),
        2600,
      ),
    };
  return next;
}

export function repair(
  run: RunRow,
  failures: string[],
  work: RunWork = run.work,
): StepResult {
  const feedback = clip([...new Set(failures)].slice(0, 12).join("\n"), 2400);
  const next = recordProgress(
    run,
    {
      ...work,
      next: "decide",
      feedback,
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
    },
    [
      "repair",
      failures.map((f) => f.replace(/\b[0-9a-f-]{30,}\b/gi, "<id>")).sort(),
    ],
    false,
  );
  return {
    work: next,
    failure: true,
    message:
      next.next === "finish"
        ? "Required work is still unverified"
        : "Found a gap. Checking a correction.",
  };
}

/** At most two new attempts after a failed operation. Each starts at a new,
 * charged checkpoint. Switching providers in one attempt is metered separately. */
export function retryDecision(
  run: RunRow,
  usage: Partial<TaskUsage>,
  permanent = false,
): StepResult {
  const retries = (run.work.retries ?? 0) + 1;
  const review = run.work.next === "review";
  if (permanent || retries > 2) {
    const reason = review
      ? "The independent reviewer could not verify every requirement."
      : "The model could not produce a usable next step.";
    return {
      work: {
        ...run.work,
        next: "finish",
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
    delayMs: 1000 * 2 ** retries + randomInt(1000),
    message: review
      ? "Retrying the independent check"
      : "Retrying the model request",
    failure: true,
    usage,
  };
}
