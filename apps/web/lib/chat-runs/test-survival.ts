import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import type { ModelMessage } from "ai";
import {
  getChatFileForUser,
  getChatTurnByTurnId,
  getInferenceQuota,
  getRecentChatMessagesForThreadForUser,
} from "../server-db";
import { TASK_LIMITS, type TaskDimension, type TaskUsage } from "./budget";
import { TASK_POLICY_VERSION } from "./policy-version";
import { CHECK_LIMITS } from "./records";
import { CHECK_VERSION, allChecked } from "./settlement";
import { acceptRun, getRunEvents, getRunSnapshot } from "./store";
import { db, taskOwner } from "./test-database";
import {
  isFinished,
  type EndStatus,
  type Invalidation,
  type Requirement,
  type RunInput,
  type RunStatus,
  type RunWork,
} from "./types";

const USAGE_DIMENSIONS = Object.keys(TASK_LIMITS) as readonly TaskDimension[];

export type SurvivalAction = {
  id: string;
  tool: string;
  state: "failed" | "denied";
  approved: boolean | null;
  result: unknown;
};

export type SurvivalSource = {
  id: string;
  sourceUrl: string;
  digest: string;
  status: number;
};

export type SurvivalFile = {
  id: string;
  fileId: string;
  revision: number;
  digest: string;
};

export type SurvivalSnapshot = Pick<
  RunWork,
  "records" | "invalidations" | "blockers" | "coverage" | "policy" | "summary"
> & {
  goalVersion: number;
  requirements: Requirement[];
  amendments: string[];
  actions: SurvivalAction[];
  usage: TaskUsage;
  sources: SurvivalSource[];
  files: SurvivalFile[];
};

export type ReductionRecord = {
  index: number;
  dropped: string[];
  beforeMessages: number;
  afterMessages: number;
  beforeChars: number;
  afterChars: number;
  retainedCallIds: string[];
};

export type FoldMeasurement = {
  fold: number;
  reduced: boolean;
  dropped: number;
  messages: number;
  chars: number;
};

export type ReleaseRunTarget = {
  id: string;
  userId: string;
  threadId: string;
  turnId: string;
  input: RunInput;
};

export type ReleaseInvariantsExpected = {
  status: EndStatus;
  /** Account inference charges expected for this isolated owner (default 1). */
  charges?: number;
  /** Messages expected in this scenario's fresh thread (default 2). */
  threadMessages?: number;
  /** Expected published files attached to the final assistant message. */
  publishedFiles?: number;
  /** Expected total file revision rows stored in `chat_run_files` for this run. */
  draftRevisions?: number;
  /** Expected `contract_notes` row count for a focused contract run. */
  contractNotes?: { contractId: string; count: number };
  /** External provider inserts counted by the synthetic calendar harness. */
  calendarInserts?: number;
  /** Expected number of frozen web pages served (checked against charged read attempts). */
  servedReads?: number;
  /** Set true only when a scenario intentionally retried a read action and stored >1 capture per action. */
  allowMultipleCapturesPerAction?: boolean;
};

/**
 * Parks every open run in the shared disposable database so sweeps and recovery checks only see
 * runs that the current scenario explicitly makes due (WP5 §2.0).
 */
export async function parkOpenRuns(): Promise<void> {
  await db().query(
    "UPDATE chat_runs SET recover_at=greatest(recover_at, now()+interval '1 day') WHERE completed_at IS NULL",
  );
}

/** Tool-call ids currently retained in a run's compacted replay history. */
export function replayCallIds(history: readonly ModelMessage[]): string[] {
  return history.flatMap((message) =>
    message.role === "assistant" && Array.isArray(message.content)
      ? message.content.flatMap((part) =>
          part.type === "tool-call" ? [part.toolCallId] : [],
        )
      : [],
  );
}

/**
 * Counts context reductions across advances by inspecting the stored replay before and after each
 * batch fold (`next`: `act` → `decide`). Records every fold's measured replay size so a shortfall
 * fails with exact measurements.
 */
export function createReductionCounter() {
  const reductions: ReductionRecord[] = [];
  const folds: FoldMeasurement[] = [];
  const droppedIds = new Set<string>();

  function observe(
    before: Pick<RunWork, "next" | "history" | "pendingCalls">,
    after: Pick<RunWork, "next" | "history">,
  ): ReductionRecord | null {
    if (before.next !== "act" || after.next !== "decide") return null;
    const expected = [
      ...replayCallIds(before.history),
      ...(before.pendingCalls ?? []).map((proposal) => proposal.toolCallId),
    ];
    const retained = replayCallIds(after.history);
    const kept = new Set(retained);
    const dropped = expected.filter((id) => !kept.has(id));
    const beforeChars = JSON.stringify(before.history).length;
    const afterChars = JSON.stringify(after.history).length;
    folds.push({
      fold: folds.length + 1,
      reduced: dropped.length > 0,
      dropped: dropped.length,
      messages: after.history.length,
      chars: afterChars,
    });
    if (!dropped.length) return null;
    for (const id of dropped) droppedIds.add(id);
    const record: ReductionRecord = {
      index: reductions.length + 1,
      dropped,
      beforeMessages: before.history.length,
      afterMessages: after.history.length,
      beforeChars,
      afterChars,
      retainedCallIds: retained,
    };
    reductions.push(record);
    return record;
  }

  function expectAtLeast(minimum: number, label = "context reductions"): void {
    const summary = folds
      .map(
        (fold) =>
          `fold#${fold.fold}(msgs=${fold.messages},chars=${fold.chars},dropped=${fold.dropped})`,
      )
      .join(", ");
    expect(
      reductions.length,
      `${label}: expected at least ${minimum} reductions, got ${reductions.length}; measured replay sizes: [${summary}]`,
    ).toBeGreaterThanOrEqual(minimum);
  }

  return {
    observe,
    reductions,
    folds,
    droppedIds,
    get count() {
      return reductions.length;
    },
    expectAtLeast,
  };
}

/** Asserts that no metered usage dimension ever decreases. */
export function expectUsageMonotonic(
  before: Readonly<TaskUsage>,
  after: Readonly<TaskUsage>,
): void {
  for (const dimension of USAGE_DIMENSIONS) {
    expect(
      after[dimension],
      `usage.${dimension} decreased from ${before[dimension]} to ${after[dimension]}`,
    ).toBeGreaterThanOrEqual(before[dimension]);
  }
}

/** Captures the durable state that must survive context reductions, restarts and fallbacks. */
export async function survivalOf(runId: string): Promise<SurvivalSnapshot> {
  const [runResult, actionsResult, sourcesResult, filesResult] =
    await Promise.all([
      db().query<{
        goalVersion: number;
        work: RunWork;
        usage: TaskUsage;
      }>(
        `SELECT goal_version AS "goalVersion", work_json AS work, usage_json AS usage
         FROM chat_runs WHERE id=$1`,
        [runId],
      ),
      db().query<SurvivalAction>(
        `SELECT id, tool, state, approved, result_json AS result
         FROM chat_run_actions
         WHERE run_id=$1 AND state IN ('failed', 'denied')
         ORDER BY batch, ordinal`,
        [runId],
      ),
      db().query<SurvivalSource>(
        `SELECT id, source_url AS "sourceUrl", digest, status
         FROM chat_run_sources
         WHERE run_id=$1
         ORDER BY captured_at, id`,
        [runId],
      ),
      db().query<SurvivalFile>(
        `SELECT id, file_id AS "fileId", revision, digest
         FROM chat_run_files
         WHERE run_id=$1
         ORDER BY file_id, revision`,
        [runId],
      ),
    ]);
  const run = runResult.rows[0];
  if (!run) throw new Error(`Run ${runId} not found for survival snapshot`);
  return {
    goalVersion: run.goalVersion,
    requirements: run.work.requirements,
    amendments: run.work.amendments,
    records: run.work.records,
    invalidations: run.work.invalidations,
    blockers: run.work.blockers,
    coverage: run.work.coverage,
    policy: run.work.policy,
    summary: run.work.summary,
    actions: actionsResult.rows,
    usage: run.usage,
    sources: sourcesResult.rows,
    files: filesResult.rows,
  };
}

/**
 * Compares two survival snapshots and asserts that requirements, amendments, refused/denied
 * actions, usage, sources and draft/file versions all survived intact (WP5 §2.0).
 */
export function expectSurvived(
  before: SurvivalSnapshot,
  after: SurvivalSnapshot,
  options: { amended?: boolean } = {},
): void {
  expect(after.goalVersion).toBeGreaterThanOrEqual(before.goalVersion);
  if (options.amended) {
    expect(after.amendments.slice(0, before.amendments.length)).toEqual(
      before.amendments,
    );
    expect(after.amendments.length).toBeGreaterThanOrEqual(
      before.amendments.length,
    );
    expect(after.requirements.length).toBeGreaterThanOrEqual(
      before.requirements.length,
    );
    for (const [index, requirement] of before.requirements.entries()) {
      expect(
        after.requirements[index],
        `earlier requirement ${requirement.id} must survive amendment`,
      ).toMatchObject({
        id: requirement.id,
        instruction: requirement.instruction,
        criterion: requirement.criterion,
      });
    }
    if (after.amendments.length > before.amendments.length) {
      expect(after.requirements.length).toBeGreaterThan(
        before.requirements.length,
      );
    }
  } else {
    expect(after.goalVersion).toBe(before.goalVersion);
    expect(after.requirements).toEqual(before.requirements);
    expect(after.amendments).toEqual(before.amendments);
  }

  const actionsById = new Map(
    after.actions.map((action) => [action.id, action]),
  );
  for (const action of before.actions) {
    expect(
      actionsById.get(action.id),
      `refused/denied action ${action.id} (${action.tool}) must stay unchanged`,
    ).toEqual(action);
  }

  expectUsageMonotonic(before.usage, after.usage);

  const sourcesById = new Map(
    after.sources.map((source) => [source.id, source]),
  );
  for (const source of before.sources) {
    expect(
      sourcesById.get(source.id),
      `source ${source.id} (${source.sourceUrl}) must stay byte-identical`,
    ).toEqual(source);
  }

  const filesById = new Map(after.files.map((file) => [file.id, file]));
  for (const file of before.files) {
    expect(
      filesById.get(file.id),
      `file version ${file.id} (rev ${file.revision}) must stay byte-identical`,
    ).toEqual(file);
  }

  expectCheckStateSurvived(before, after);
}

/**
 * WP2's check state (WP5 §2.0, U9): every save stamps the current policy; every record survives
 * with an equal or later sequence number unless an invalidation names it; invalidations only
 * grow, losing their oldest entries only at their cap; blockers stay within a goal version and
 * are named when an update sets them aside; coverage is unchanged within a goal version; and the
 * working summary keeps its earlier lines until it reaches its cap.
 */
function expectCheckStateSurvived(
  before: SurvivalSnapshot,
  after: SurvivalSnapshot,
): void {
  expect(before.policy, "policy of the earlier save").toBe(TASK_POLICY_VERSION);
  expect(after.policy, "policy of the later save").toBe(TASK_POLICY_VERSION);

  const earlierLog = (before.invalidations ?? []).map((entry) =>
    JSON.stringify(entry),
  );
  const log = after.invalidations ?? [];
  const laterLog = log.map((entry) => JSON.stringify(entry));
  expect(log.length).toBeLessThanOrEqual(CHECK_LIMITS.invalidations);
  let dropped = 0;
  while (
    dropped < earlierLog.length &&
    !earlierLog
      .slice(dropped)
      .every((entry, index) => laterLog[index] === entry)
  )
    dropped += 1;
  expect(
    dropped === 0 || log.length === CHECK_LIMITS.invalidations,
    `invalidations lost ${dropped} earlier entries below their cap of ${CHECK_LIMITS.invalidations}`,
  ).toBe(true);

  const named = (
    item: Pick<
      Invalidation,
      "goalVersion" | "requirementId" | "subject" | "verifier"
    >,
    since: number,
  ) =>
    log.some(
      (entry) =>
        entry.goalVersion === item.goalVersion &&
        entry.requirementId === item.requirementId &&
        entry.subject === item.subject &&
        entry.verifier === item.verifier &&
        entry.seq >= since &&
        !!entry.reason &&
        !!entry.detail.trim(),
    );
  for (const record of before.records ?? []) {
    const kept = (after.records ?? []).some(
      (later) =>
        later.family === record.family &&
        later.requirementId === record.requirementId &&
        later.subject === record.subject &&
        later.goalVersion >= record.goalVersion &&
        later.seq >= record.seq,
    );
    expect(
      kept || named(record, record.seq),
      `${record.family} record ${record.subject} (${record.requirementId ?? "reply"}, goal ${record.goalVersion}, seq ${record.seq}) vanished with no invalidation`,
    ).toBe(true);
  }

  for (const blocker of before.blockers ?? []) {
    const kept = (after.blockers ?? []).some((later) =>
      isDeepStrictEqual(later, blocker),
    );
    expect(
      kept ||
        (after.goalVersion > blocker.goalVersion &&
          named({ ...blocker, verifier: "blocker" }, blocker.seq)),
      `blocker ${blocker.subject} (${blocker.requirementId}, goal ${blocker.goalVersion}) vanished`,
    ).toBe(true);
  }

  if (after.goalVersion === before.goalVersion) {
    expect(after.coverage, "coverage within one goal version").toEqual(
      before.coverage,
    );
  }

  if (before.summary) {
    const lines = after.summary?.earlier ?? [];
    expect(lines.length).toBeLessThanOrEqual(CHECK_LIMITS.summaryLines);
    if (lines.length < CHECK_LIMITS.summaryLines) {
      for (const line of before.summary.earlier) {
        expect(lines, "working summary line").toContain(line);
      }
    }
  }
}

/**
 * Verifies that a newly connected device recovers the latest run snapshot and contiguous tail of
 * events, and rejects an expired stream cursor (`after = 0`) once `lastSeq > 128` (WP5 §2.0, F8).
 */
export async function newDevice(
  userId: string,
  runId: string,
  options: { terminal?: boolean } = {},
) {
  const snap = await getRunSnapshot(userId, runId);
  expect(snap, "new device snapshot").not.toBeNull();
  const row = (
    await db().query<{
      stateVersion: number;
      eventSeq: number;
      status: RunStatus;
    }>(
      `SELECT state_version AS "stateVersion", event_seq AS "eventSeq", status
       FROM chat_runs WHERE id=$1`,
      [runId],
    )
  ).rows[0]!;
  expect(snap!.version).toBe(row.stateVersion);
  expect(snap!.lastSeq).toBe(row.eventSeq);
  expect(snap!.status).toBe(row.status);
  if (options.terminal) {
    expect(isFinished(snap!.status)).toBe(true);
  }

  const after = snap!.lastSeq - Math.min(snap!.lastSeq, 16);
  const page = await getRunEvents(userId, runId, after);
  expect(page, "new device event page").not.toBeNull();
  expect(page!.lastSeq).toBe(snap!.lastSeq);
  expect(page!.finished).toBe(isFinished(snap!.status));
  expect(page!.events.map((event) => event.seq)).toEqual(
    Array.from({ length: snap!.lastSeq - after }, (_, i) => after + i + 1),
  );
  if (page!.events.length > 0) {
    expect(page!.events.at(-1)!.status).toBe(snap!.status);
  }
  if (snap!.lastSeq > 128) {
    await expect(getRunEvents(userId, runId, 0)).rejects.toMatchObject({
      code: "stale",
    });
  }
  return { snapshot: snap!, events: page!.events };
}

/**
 * Verifies the shared release invariants for every R, D and C scenario (WP5 §2.0):
 * one logical turn, one request charge, one final answer with duplicate replay refused,
 * no repeated committed action, and full recovery plus owner isolation on a new device.
 */
export async function expectReleaseInvariants(
  t: ReleaseRunTarget,
  expected: ReleaseInvariantsExpected,
): Promise<void> {
  const charges = expected.charges ?? 1;
  const expectedThreadMessages = expected.threadMessages ?? 2;

  // 1. One logical turn.
  const turn = await getChatTurnByTurnId(t.userId, t.threadId, t.turnId);
  expect(turn, "saved logical turn").not.toBeNull();
  expect(turn!.map((message) => message.role)).toEqual(["user", "assistant"]);
  const threadMessages = await getRecentChatMessagesForThreadForUser(
    t.userId,
    t.threadId,
    100,
  );
  expect(threadMessages?.length).toBe(expectedThreadMessages);

  // 2. One request charge (plus one per queued follow-up).
  const quota = await getInferenceQuota(t.userId);
  expect(quota.account.used).toBe(charges);

  // 3. One final answer and duplicate submission replay.
  const runRow = (
    await db().query<{
      status: RunStatus;
      completedAt: string | null;
      userMessageId: string | null;
      assistantMessageId: string | null;
      goalVersion: number;
      work: RunWork;
      usage: TaskUsage;
    }>(
      `SELECT status, completed_at AS "completedAt",
         user_message_id AS "userMessageId",
         assistant_message_id AS "assistantMessageId",
         goal_version AS "goalVersion", work_json AS work, usage_json AS usage
       FROM chat_runs WHERE id=$1`,
      [t.id],
    )
  ).rows[0]!;
  expect(runRow.status).toBe(expected.status);
  if (runRow.status === "completed") {
    // Published only on checks of the current policy (WP5 §2.1, U9).
    expect(runRow.work.policy).toBe(TASK_POLICY_VERSION);
    expect(runRow.work.checks.length).toBeGreaterThan(0);
    for (const check of runRow.work.checks) {
      expect(check.verifier).toBe(CHECK_VERSION);
    }
    expect(allChecked(runRow.work, runRow.goalVersion)).toBe(true);
  }
  expect(runRow.completedAt).not.toBeNull();
  expect(runRow.userMessageId).toBe(turn![0]!.id);
  expect(runRow.assistantMessageId).toBe(turn![1]!.id);
  const duplicate = await acceptRun(
    { userId: t.userId, threadId: t.threadId },
    t.turnId,
    t.input,
  );
  expect(duplicate).toMatchObject({ id: t.id, duplicate: true });

  // 4. No repeated committed action.
  const duplicateSucceeded = await db().query<{ id: string }>(
    `SELECT id FROM chat_run_actions
     WHERE run_id=$1 AND state='succeeded'
     GROUP BY id HAVING count(*) > 1`,
    [t.id],
  );
  expect(duplicateSucceeded.rows).toEqual([]);

  const duplicateSavedEffects = await db().query<{
    actionId: string;
    n: number;
  }>(
    `SELECT t.action_id AS "actionId", count(*)::integer AS n
     FROM chat_run_attempts t
     JOIN chat_run_actions a ON a.run_id=t.run_id AND a.id=t.action_id
     WHERE t.run_id=$1 AND t.outcome='saved' AND a.effect IN ('local', 'external', 'draft')
     GROUP BY t.action_id HAVING count(*) > 1`,
    [t.id],
  );
  expect(duplicateSavedEffects.rows).toEqual([]);

  const missingReceipts = await db().query<{ id: string }>(
    `SELECT id FROM chat_run_actions
     WHERE run_id=$1 AND effect IN ('local', 'external') AND state='succeeded'
       AND (receipt_json IS NULL OR jsonb_typeof(receipt_json)<>'object' OR receipt_json='{}'::jsonb)`,
    [t.id],
  );
  expect(missingReceipts.rows).toEqual([]);

  const fileRows = (
    await db().query<{ fileId: string; revision: number }>(
      `SELECT file_id AS "fileId", revision
       FROM chat_run_files WHERE run_id=$1 ORDER BY file_id, revision`,
      [t.id],
    )
  ).rows;
  if (expected.draftRevisions !== undefined) {
    expect(fileRows.length).toBe(expected.draftRevisions);
  }
  const revisionsByFile = new Map<string, number[]>();
  for (const row of fileRows) {
    const list = revisionsByFile.get(row.fileId) ?? [];
    list.push(row.revision);
    revisionsByFile.set(row.fileId, list);
  }
  for (const revisions of revisionsByFile.values()) {
    expect(revisions).toEqual(revisions.map((_, index) => index + 1));
  }

  const published = turn![1]!.files ?? [];
  if (expected.publishedFiles !== undefined) {
    expect(published.length).toBe(expected.publishedFiles);
  }
  if (expected.status === "completed") {
    expect(published.map((file) => file.id)).toEqual(
      (runRow.work.candidate?.files ?? []).map((file) => file.id),
    );
  }

  if (expected.contractNotes) {
    const notes = (
      await db().query<{ n: number }>(
        "SELECT count(*)::integer AS n FROM contract_notes WHERE contract_id=$1",
        [expected.contractNotes.contractId],
      )
    ).rows[0]!;
    expect(notes.n).toBe(expected.contractNotes.count);
  }

  if (expected.calendarInserts !== undefined) {
    expect(expected.calendarInserts).toBe(1);
  }

  if (expected.servedReads !== undefined) {
    expect(expected.servedReads).toBeLessThanOrEqual(runRow.usage.pageReads);
  }

  if (!expected.allowMultipleCapturesPerAction) {
    const capturesPerAction = (
      await db().query<{ actionId: string; n: number }>(
        `SELECT action_id AS "actionId", count(*)::integer AS n
         FROM chat_run_sources WHERE run_id=$1 GROUP BY action_id`,
        [t.id],
      )
    ).rows;
    for (const row of capturesPerAction) {
      expect(
        row.n,
        `action ${row.actionId} stored ${row.n} captures`,
      ).toBe(1);
    }
  }

  // 5. A new device recovers the latest state, and a second owner sees nothing.
  await newDevice(t.userId, t.id, { terminal: true });
  const intruder = await taskOwner();
  expect(await getRunSnapshot(intruder.userId, t.id)).toBeNull();
  expect(await getRunEvents(intruder.userId, t.id, 0)).toBeNull();
  expect(
    await getChatTurnByTurnId(intruder.userId, t.threadId, t.turnId),
  ).toBeNull();
  for (const file of published) {
    expect(
      await getChatFileForUser(t.userId, t.threadId, file.id),
      `owner download ${file.name}`,
    ).not.toBeNull();
    expect(
      await getChatFileForUser(intruder.userId, t.threadId, file.id),
      `intruder download ${file.name}`,
    ).toBeNull();
  }
}
