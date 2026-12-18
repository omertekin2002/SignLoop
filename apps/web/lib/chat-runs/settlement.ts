import type { VercelPoolClient } from "@vercel/postgres";
import {
  appendChatTurnInTransaction,
  getChatTurnByTurnId,
  replaceEscalatedTurnInTransaction,
} from "@/lib/server-db";
import { savedChatFile } from "@/lib/chat-files-constants";
import { appendWebSourcesToMessage } from "@repo/chat-engine/web-citations";
import { parseWebSources } from "@repo/chat-engine/chat-history-shared";
import { clip } from "./text";
import { reserveUsage } from "./budget";
import { proofDigest, checkedJob, type JobRef } from "./compute/jobs";
import {
  canWork,
  taskComputeEnabled,
  taskFilesEnabled,
  taskBrowserEnabled,
  taskBrowserSessionsEnabled,
  taskPartialDeliveryEnabled,
} from "./policy";
import { TASK_POLICY_VERSION } from "./policy-version";
import { escapeMarkdown, replyNotes } from "./notes";
import { coverageSatisfied, itemLabel } from "./records";
import { effectDigest, effectSummary, readEffects } from "./approvals";
import { currentCalendar } from "./calendar/access";
import { readCalendarActions,calendarDigest } from "./calendar/evidence";
import { calendarAnswer } from "./calendar/result";
import { confirmContractResults } from "./contract-results";
import { contractTarget, verifiedFocus } from "./focus";
import { promoteFiles } from "./artifacts";
import { publicUrl } from "./research";
import { browserDestinations } from "./browser/pages";
import { coversRequest, requestFor } from "./goal";
import { assertSameRun, completeAttempt } from "./operations";
import {
  canonicalDigest,
  ELIGIBLE_TASK_FILE,
  lockRun,
  milestone,
  runTransaction,
  RunError,
} from "./store";
import {
  isFinished,
  type EndStatus,
  type Lease,
  type RunRow,
  type RunWork,
  type SourceCapture,
} from "./types";

export const CHECK_VERSION = "files-v2+review-v2";
type CheckedPage = Pick<
  SourceCapture,
  | "id"
  | "url"
  | "title"
  | "status"
  | "digest"
  | "browserState"
  | "screenshotDigest"
  | "browserSession"
  | "browserLocation"
  | "browserSteps"
>;
type CheckedDocument = { id: string; name: string; digest: string };
/** A different page, capture order or selected document invalidates both checks. A browser
 * session's capture also binds its session, the address it showed and the steps taken. */
export function evidenceDigest(
  pages: readonly CheckedPage[],
  documents: readonly CheckedDocument[],
) {
  return canonicalDigest({
    pages: pages.map(
      ({
        id,
        url,
        title,
        status,
        digest,
        browserState,
        screenshotDigest,
        browserSession,
        browserLocation,
        browserSteps,
      }) => ({
        ...(browserSession
          ? { browserSession, browserLocation, browserSteps }
          : {}),
        ...(browserState || screenshotDigest
          ? { browserState, screenshotDigest }
          : {}),
        id,
        url,
        title,
        status,
        digest,
      }),
    ),
    documents: documents
      .map(({ id, name, digest }) => ({ id, name, digest }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  });
}

export function candidateDigest(work: RunWork) {
  return canonicalDigest({
    policy: TASK_POLICY_VERSION,
    candidate: work.candidate,
    requirements: work.requirements,
    amendments: work.amendments,
    evidenceDigest: work.evidenceDigest,
    ...(work.effectDigest ? { effectDigest: work.effectDigest } : {}),
    ...(work.calendarDigest ? { calendarDigest: work.calendarDigest } : {}),
    ...(work.quoteChecks ? { quoteChecks: work.quoteChecks } : {}),
    ...(work.computeProof ? { computeProof: work.computeProof } : {}),
    exceptions: work.exceptions ?? [],
    assumptions: work.assumptions ?? [],
    improvements: work.improvements ?? [],
    reviewPoints: work.reviewPoints ?? [],
    ...(work.gaps?.length ? { gaps: work.gaps } : {}),
  });
}

/** This predicate reads the stored checkpoint, never a caller's proposed verdicts.
 * Check provenance and the independent review are part of the same versioned decision. */
export function allChecked(work: RunWork, goalVersion: number) {
  const candidate = work.candidate;
  if (
    !candidate?.text.trim() ||
    candidate.goalVersion !== goalVersion ||
    work.next !== "publish" ||
    !work.requirements.length ||
    work.pending?.length ||
    !work.evidenceDigest ||
    Boolean(work.exceptions?.length) !==
      work.checks.some((c) => c.status === "exception") ||
    work.checks.length !== work.requirements.length
  )
    return false;
  const hash = candidateDigest(work);
  if (
    work.verifiedDigest !== hash ||
    work.reviewedDigest !== hash ||
    work.pendingCalls?.length
  )
    return false;
  const seen = new Set<string>();
  for (const item of work.requirements) {
    if (
      !item.id ||
      !item.criterion.trim() ||
      seen.has(item.id) ||
      item.instruction < 0 ||
      item.instruction > work.amendments.length ||
      item.dependsOn.some((id) => !seen.has(id))
    )
      return false;
    const check = work.checks.find((c) => c.requirementId === item.id);
    if (
      !check ||
      check.verifier !== CHECK_VERSION ||
      !check.feedback.trim() ||
      check.goalVersion !== goalVersion ||
      check.candidateDigest !== hash ||
      !(
        check.status === "passed" ||
        (check.status === "exception" && item.exception && check.feedback)
      )
    )
      return false;
    seen.add(item.id);
  }
  return true;
}

async function authorizeComputation(
  db: VercelPoolClient,
  row: RunRow,
  originals: readonly { id: string; byteDigest: string }[],
) {
  if (!taskComputeEnabled(row.userId)) throw new RunError("unverified");
  const { rows: actions } = await db.query<JobRef>(
    `SELECT id, state, tool, goal_version AS "goalVersion", receipt_json AS receipt FROM chat_run_actions
       WHERE run_id=$1 AND tool IN ('run_code','run_tests') ORDER BY batch,ordinal FOR SHARE`,
    [row.id],
  );
  const checked = row.work.computeProof;
  if (!checked || proofDigest(actions) !== checked.digest)
    throw new RunError("unverified");
  let proof: ReturnType<typeof checkedJob>;
  try {
    proof = checkedJob(actions, row.goalVersion, row.work.candidate!.files);
  } catch {
    throw new RunError("unverified");
  }
  // Private scripts are normally omitted from the delivery list, so the
  // promotion checks alone cannot establish that the tested version remains
  // available. Lock its head under the same thread and run transaction.
  const { script, inputs } = proof.build.record;
  if (
    checked.script.id !== script.id ||
    checked.script.digest !== script.digest
  )
    throw new RunError("unverified");
  const {
    rows: [draft],
  } = await db.query<{ id: string; digest: string }>(
    `SELECT id, digest FROM chat_run_files WHERE run_id=$1 AND file_id=$2
       ORDER BY revision DESC LIMIT 1 FOR SHARE`,
    [row.id, script.fileId],
  );
  if (draft && (draft.id !== script.id || draft.digest !== script.digest))
    throw new RunError("unverified");
  for (const ref of draft ? inputs : [script, ...inputs]) {
    if (!originals.some((f) => f.id === ref.id && f.byteDigest === ref.digest))
      throw new RunError("unverified");
  }
}

async function authorizePublication(
  db: VercelPoolClient,
  row: RunRow,
  pages: CheckedPage[],
  effects: Awaited<ReturnType<typeof readEffects>>,
  options: { partial?: boolean; late?: boolean } = {},
) {
  const hasGaps = Boolean(row.work.gaps?.length);
  if (
    !canWork(row.userId) ||
    (!options.late && row.remainingMs <= 0) ||
    row.status === "stopping" ||
    row.expiresAt ||
    row.work.policy !== TASK_POLICY_VERSION ||
    !coversRequest(row) ||
    !allChecked(row.work, row.goalVersion) ||
    !coverageSatisfied(row.work, row.goalVersion) ||
    (options.partial
      ? !taskPartialDeliveryEnabled(row.userId) || (!options.late && !hasGaps)
      : hasGaps)
  )
    throw new RunError("unverified");
  const focus = await verifiedFocus(row, db);
  if (
    row.work.effectDigest !== effectDigest(effects) ||
    (row.work.quoteChecks &&
      (!focus ||
        row.work.quoteChecks.contractId !== focus.id ||
        row.work.quoteChecks.revision !== row.focus?.revision ||
        row.work.quoteChecks.checks.some((q) => q.status !== "found")))
  )
    throw new RunError("unverified");
  await confirmContractResults(db, row, effects);
  if (row.input.calendar || row.runtimeVersion===3) {
    await currentCalendar(row,db);
    const actions = await readCalendarActions(db,row);
    if (row.work.calendarDigest!==calendarDigest(actions) ||
        row.work.candidate?.text!==calendarAnswer(row,actions) ||
        row.work.candidate?.files.length || pages.length)
      throw new RunError("unverified");
  }
  if (!taskFilesEnabled(row.userId)) {
    const workspace = await db.query(
      `SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND state='succeeded'
       AND tool IN ('edit_file','export_file','inspect_file','deliver_file','read_file_range') LIMIT 1`,
      [row.id],
    );
    if (workspace.rowCount) throw new RunError("unverified");
  }
  const documents = row.input.files.length
    ? (
        await db.query<CheckedDocument & { byteDigest: string }>(
          `SELECT id,filename AS name,digest AS "byteDigest",encode(sha256(convert_to(text_content,'UTF8')),'hex') AS digest
     FROM chat_files a WHERE thread_id=$1 AND id=ANY($2::uuid[]) AND ${ELIGIBLE_TASK_FILE} FOR SHARE`,
          [row.threadId, row.input.files.map((f) => f.id)],
        )
      ).rows
    : [];
  if (
    documents.length !== row.input.files.length ||
    evidenceDigest(pages, documents) !== row.work.evidenceDigest
  )
    throw new RunError("unverified");

  const captures = pages.filter((p) => p.browserState || p.screenshotDigest);
  if (captures.length) {
    const permitted = new Set(
      browserDestinations(requestFor(row)).map((p) => p.url),
    );
    // A session capture needs the sessions switch and a public address and location; a Phase D
    // capture needs its listed destination.
    if (
      !taskBrowserEnabled(row.userId) ||
      captures.some((p) =>
        p.browserSession
          ? !taskBrowserSessionsEnabled(row.userId) ||
            !publicUrl(p.url) ||
            !p.browserLocation ||
            !publicUrl(p.browserLocation)
          : !permitted.has(p.url),
      )
    )
      throw new RunError("unverified");
  }
  if (row.input.compute) await authorizeComputation(db, row, documents);

  const { rows } = await db.query<{ missing: boolean }>(
    `SELECT
      EXISTS (SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND (
        state IN ('pending','proposed','executing','unknown') OR
        (effect IN ('local','external') AND state='succeeded' AND
          (receipt_json IS NULL OR jsonb_typeof(receipt_json)<>'object' OR receipt_json='{}'::jsonb)))) OR
      EXISTS (SELECT 1 FROM unnest($2::uuid[]) needed(id) WHERE NOT EXISTS
        (SELECT 1 FROM chat_run_sources WHERE run_id=$1 AND id=needed.id)) AS missing`,
    [row.id, [...new Set(row.work.checks.flatMap((check) => check.sourceIds))]],
  );
  if (rows[0]?.missing !== false) throw new RunError("unverified");
}

const labels: Record<EndStatus, string> = {
  completed: "Completed",
  partial: "Partial",
  blocked: "Blocked",
  cancelled: "Cancelled",
  failed: "Failed",
};
export type Finish =
  | { status: "completed" }
  | { status: "partial"; deliver: true; late?: true }
  | { status: Exclude<EndStatus, "completed">; reason: string };

export function isDelivering(
  finish: Finish,
): finish is
  | { status: "completed" }
  | { status: "partial"; deliver: true; late?: true } {
  return (
    finish.status === "completed" || ("deliver" in finish && finish.deliver)
  );
}

/** Retries read the already committed turn. No new file or model-supplied answer may
 * be substituted between the last review and this final fenced publication. */
export async function settleRun(lease: Lease, finish: Finish) {
  if (lease.operation !== "finish") throw new RunError("invalid");
  const transaction = await runTransaction(async (db) => {
    const row = await lockRun(db, lease);
    if (isFinished(row.status)) return { turnId: row.turnId, nextId: null };
    assertSameRun(row, lease);
    if (!row.leaseLive || row.generation !== lease.generation || !row.slot)
      throw new RunError("stale");
    if ((row.status === "stopping") !== (finish.status === "cancelled"))
      throw new RunError("stale");
    const effects = await readEffects(db, row);
    const deliver = isDelivering(finish);
    const status =
      finish.status === "blocked" &&
      effects.some((a) => a.state === "succeeded" && a.receipt)
        ? "partial"
        : finish.status;
    const work = row.work;
    const reason = deliver ? null : clip(finish.reason.trim(), 4000);
    if (!deliver && !reason) throw new RunError("invalid");
    // A rejected candidate is not even included as a partial answer.
    const pages = (
      await db.query<CheckedPage>(
        `SELECT id,source_url AS url,title,status,digest,browser_state AS "browserState",screenshot_digest AS "screenshotDigest",
          browser_session AS "browserSession",browser_location AS "browserLocation",browser_steps AS "browserSteps"
       FROM chat_run_sources WHERE run_id=$1 ORDER BY captured_at,id FOR SHARE`,
        [row.id],
      )
    ).rows;
    if (deliver)
      await authorizePublication(db, row, pages, effects, {
        partial: finish.status === "partial",
        late: finish.status === "partial" && Boolean(finish.late),
      });
    const sources = pages
      .map((p, i) => ({ ...p, number: i + 1 }))
      .filter((p) => p.status >= 200 && p.status < 300)
      .map(({ title, url, number, browserState }) => ({
        title: browserState ? title + " · " + browserState : title,
        url,
        number,
      }));
    const notes = deliver
      ? replyNotes(work, row.goalVersion, Boolean(row.input.calendar))
      : [];
    const gaps =
      deliver && finish.status === "partial"
        ? (work.gaps ?? []).filter((b) => b.goalVersion === row.goalVersion)
        : [];
    const notDone = gaps.length
      ? [
          "**Not done**\n" +
            gaps
              .map(
                (b) =>
                  `- ${itemLabel(work, b.requirementId, b.subject, escapeMarkdown)}: ${escapeMarkdown(b.reason)} ${escapeMarkdown(b.unblock)}`,
              )
              .join("\n"),
        ]
      : [];
    const obsoleteEffects = effects
      .filter((a) => a.state === "obsolete" && a.approved)
      .map(effectSummary)
      .filter(Boolean);
    const answer = deliver
      ? finish.status === "completed"
        ? [
            // A calendar answer is published exactly as verified: it has no web
            // sources, and citation normalization would rewrite the owner's own
            // title or description inside its fence.
            row.input.calendar
              ? work.candidate!.text
              : appendWebSourcesToMessage(
                  [work.candidate!.text, ...notes].join("\n\n"),
                  sources,
                  {
                    readThisTurn: sources.map((s) => s.number),
                  },
                ),
            ...obsoleteEffects,
          ].join("\n\n")
        : (() => {
            const header = finish.late
              ? "**Partial.** Time ran out during final delivery. Every requirement below was checked before the limit."
              : "**Partial.** Some items aren't done. Everything else below passed its checks.";
            const body = [
              header,
              work.candidate!.text,
              ...notDone,
              ...obsoleteEffects,
              ...notes,
            ].join("\n\n");
            return row.input.calendar
              ? body
              : appendWebSourcesToMessage(body, sources, {
                  readThisTurn: sources.map((s) => s.number),
                });
          })()
      : [
          `**${labels[status]}.** ${reason}`,
          ...effects.map(effectSummary).filter(Boolean),
        ].join("\n\n");
    const files = deliver ? work.candidate!.files : [];
    const publishedBytes = files.reduce((sum, file) => sum + file.size, 0);
    // The archive keeps the draft too. Account for the additional download
    // bytes in the same transaction that copies them into the chat.
    if (
      publishedBytes &&
      !reserveUsage(row.usage, { storedBytes: publishedBytes })
    )
      throw new RunError("capacity");
    await promoteFiles(db, row, files);
    const question = [
      row.input.text,
      ...work.amendments.map(
        (instruction) => "Updated instructions\n" + instruction,
      ),
    ].join("\n\n");
    const reply = {
      runId: row.id,
      ...(row.input.compute ? { computation: true } : {}),
      ...(pages.some((p) => p.browserState)
        ? { taskDetails: "browser" }
        : {}),
      taskStatus: status,
      model: work.model,
      provider: work.provider,
      webSources: deliver ? parseWebSources(sources) : undefined,
      contractEvidence: row.focus
        ? [{ id: row.focus.contractId, revision: row.focus.revision }]
        : [],
      ...(deliver && work.quoteChecks
        ? { quoteChecks: work.quoteChecks }
        : {}),
      // Compute transcripts include script bodies, test data and job
      // output. Keep them on the owner-scoped run, out of later turns.
      agentMessages:
        status === "completed" &&
        !row.input.compute &&
        !row.input.calendar &&
        !row.focus &&
        !effects.length
          ? work.history
          : [],
      files: files.map((f) => savedChatFile(f, row.threadId)),
    };
    // A run continued from a paused reply settles into that reply's turn: a delivered answer
    // replaces the pair in place, and any other ending leaves the reply paused again with the
    // ending added, so Continue still works. Its turn ID is already saved, so an append would
    // store nothing.
    const stored = row.input.escalation
      ? await replaceEscalatedTurnInTransaction(db, {
          userId: row.userId,
          threadId: row.threadId,
          turnId: row.turnId,
          runId: row.id,
          status,
          outcome: deliver
            ? { answer: { question, content: answer, metadata: reply } }
            : { notice: `**Background task: ${labels[status]}.** ${reason}` },
        })
      : await appendChatTurnInTransaction(db, {
          userId: row.userId,
          threadId: row.threadId,
          turnId: row.turnId,
          generatedTitle: clip(row.input.text.split(/\r?\n/)[0] ?? "", 80),
          messages: [
            {
              role: "user",
              content: question,
              metadata: {
                runId: row.id,
                files: row.input.files,
                focusContractId: row.input.focusContractId,
              },
            },
            { role: "assistant", content: answer, metadata: reply },
          ],
        });
    if (!stored) throw new RunError("conflict");
    const user = stored.find((m) => m.role === "user"),
      assistant = stored.find((m) => m.role === "assistant");
    if (!user || !assistant || user.position + 1 !== assistant.position)
      throw new RunError("conflict");
    if (work.plan?.length) {
      const items = work.plan.map((item) => ({ ...item, status: "done" }));
      await db.query(
        `UPDATE chat_threads SET plan_json=$3,plan_updated_at=CASE WHEN $3::jsonb IS NULL THEN NULL ELSE greatest(date_trunc('milliseconds',clock_timestamp()),
        coalesce(plan_updated_at,'-infinity'::timestamptz)+interval '1 millisecond') END WHERE id=$1 AND user_id=$2`,
        [
          row.threadId,
          row.userId,
          status === "completed" ? JSON.stringify({ items }) : null,
        ],
      );
    }
    if (status !== "completed") {
      await db.query(
        `UPDATE chat_run_actions SET state='obsolete' WHERE run_id=$1
        AND (state IN ('pending','proposed') OR (state='executing' AND effect IN ('read','draft')))`,
        [row.id],
      );
    }
    const usage = await completeAttempt(
      db,
      row,
      publishedBytes ? { storedBytes: publishedBytes } : {},
    );
    const { rowCount } = await db.query(
      `UPDATE chat_runs SET status=$2,completed_at=clock_timestamp(),usage_json=$9,
       state_version=state_version+1,last_message=$3,user_message_id=$4,assistant_message_id=$5,
       slot_token=NULL,lease_until=NULL,delivery_until=NULL,frozen_at=NULL
       WHERE id=$1 AND lease_generation=$6 AND state_version=$7 AND goal_version=$8
       AND lease_until>clock_timestamp() AND ($2<>'completed' OR deadline_at>clock_timestamp())`,
      [
        row.id,
        status,
        labels[status],
        user.id,
        assistant.id,
        lease.generation,
        lease.version,
        lease.goalVersion,
        JSON.stringify(usage),
      ],
    );
    if (!rowCount) throw new RunError("stale");
    await milestone(db, row.id);
    const next = await db.query<{ id: string }>(
      `UPDATE chat_runs SET status='starting',started_at=clock_timestamp(),
        deadline_at=clock_timestamp()+budget_minutes*interval '1 minute',last_message='Starting your task',
        state_version=state_version+1,next_wake_at=clock_timestamp(),recover_at=clock_timestamp()
        WHERE thread_id=$1 AND status='queued' RETURNING id`,
      [row.threadId],
    );
    const nextId = next.rows[0]?.id ?? null;
    if (nextId) {
      // This is a new turn with no approved actions. Bind it to the current
      // contract before its first read, without refreshing any older proposal.
      if (row.focus) {
        const current = await contractTarget(
          row.userId,
          row.focus.contractId,
          db,
        );
        if (current)
          await db.query(
            `UPDATE chat_runs SET focus_json=$2::jsonb WHERE id=$1 AND runtime_version=2
           AND input_json->>'focusContractId'=$3`,
            [nextId, JSON.stringify(current.target), row.focus.contractId],
          );
      }
      await milestone(db, nextId);
    }
    return { turnId: row.turnId, nextId, stored };
  });
  const stored =
    transaction.stored ??
    (await getChatTurnByTurnId(
      lease.userId,
      lease.threadId,
      transaction.turnId,
    ));
  if (!stored) throw new RunError("gone");
  return { stored, nextId: transaction.nextId };
}
