import { sql } from "@vercel/postgres";
import type { ReplyChecks } from "@/lib/chat-turn-events";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import { turnReviewEnabled } from "@/lib/chat-runs/policy";
import { getChatFileForUser } from "@/lib/server-db";
import { sanitizeFile } from "@/lib/python-workspace/sanitize";
import { currentFiles } from "@/lib/python-workspace/files";
import { workspaceStore } from "@/lib/python-workspace/store";
import type { StoredDisplay } from "@/lib/python-workspace/receipt";
import {
  deliverableLabel,
  mentions,
  provides,
  requestedOutputs,
  sentencesOf,
  type Deliverable,
} from "@/lib/turn-files/deliverables";
import { figuresInOutput } from "@/lib/turn-files/figures";
import { CHECKS } from "@/lib/turn-files/limits";
import { linkedPaths, rewriteLinks } from "@/lib/turn-files/links";
import { reviewReply } from "@/lib/turn-files/review";
import { shareFiles, type SharingTurn } from "@/lib/turn-files/share";
import { filesOfRun } from "@/lib/turn-files/versions";
import type { TurnSession } from "./segment";

// The check of a finished answer that came with files, should have, or states figures of its own
// programs (plan section 4.8). Tier 1 opens every file again and compares what was asked with what is
// there, without a model. Tier 2 adds a second reader for larger deliverables. A plain answer is tier 0:
// nothing is checked and nothing is shown.

/** Something the reply still owes: for the model that can still do it, and for its owner. */
export type Gap = {
  model: string;
  owner: string;
  /** The answer already says so, and sending it back would change nothing. */
  explained?: true;
};
export type CheckedReply = {
  gaps: Gap[];
  /** Files it asked for that are not there. The other gaps are about what is. */
  missing: boolean;
  /** Ids of the files that passed. */
  passed: string[];
  record: ReplyChecks;
  /** The answer with links that lead somewhere. */
  link: (text: string) => string;
};

const EXPLAINS = /\b(?:not|never|unable|cannot|could|declined|without)\b|n['’]t\b|\b(?:değil|yok|olmadı|yapamad|edemed)/iu;
const CLAIMS_RUN = /\bI (?:have |['’]ve )?(?:ran|run|executed|tested|calculated)\b[^.\n]{0,80}\b(?:python|code|script|cells?|program)\b/iu;
const ASKS_TO_CHECK = /\b(?:double[- ]?check|check (?:it|this|that|them|your|the)|verify|proof ?read|review (?:it|your|the (?:file|result|work)))\b|kontrol et|doğrula/iu;

type Shared = {
  file: ChatFileInfo;
  path: string | null;
  /** It could hold code, so it is never said to have passed. */
  active: boolean;
};

async function sourcesOf(runId: string) {
  const { rows } = await sql.query<{ id: string; path: string | null; active: boolean }>(
    "SELECT id, path, active FROM chat_shared_files WHERE run_id=$1",
    [runId],
  );
  return new Map(rows.map(({ id, ...source }) => [id, source]));
}
const knownFiles = async (threadId: string) =>
  new Set((await sql.query<{ id: string }>("SELECT id FROM chat_files WHERE thread_id=$1", [threadId])).rows.map(({ id }) => id));

/** What the reply's cells printed and showed, and how many ran. */
async function cellOutputs(runId: string): Promise<{ texts: string[]; ran: number }> {
  const { rows } = await sql.query<{ stdout: string | null; result: string | null; displays: StoredDisplay[] | null; status: string }>(
    `SELECT stdout, result_text AS result, displays_json AS displays, status FROM chat_python_cells WHERE run_id=$1 ORDER BY seq`,
    [runId],
  );
  return {
    texts: rows.flatMap(({ stdout, result, displays }) => [
      stdout ?? "",
      result ?? "",
      ...(displays ?? []).flatMap(({ preview }) => (preview ? preview.rows.map((row) => row.join(" ; ")) : [])),
    ]),
    ran: rows.filter(({ status }) => status !== "refused" && status !== "unavailable").length,
  };
}

/** Reads and checks a shared file once more, as its owner would receive it. Null when it is sound. */
async function problemOf(session: TurnSession, file: ChatFileInfo): Promise<string | null> {
  const done = (session.checkedFiles ??= new Map());
  // A version never changes, so a repaired answer does not open it again.
  const known = done.get(file.id);
  if (known !== undefined) return known;
  const { userId, threadId } = session.lease;
  const saved = await getChatFileForUser(userId, threadId, file.id);
  const checked = saved && (await sanitizeFile(saved.name, saved.data));
  const problem = !saved ? "its saved copy is damaged or missing" : checked!.ok ? null : checked!.reason;
  done.set(file.id, problem);
  return problem;
}

/** The answer links to a file of the workspace that nobody shared. With a store it is shared now. */
async function shareLinked(answer: string, shared: readonly Shared[], sharing: SharingTurn, signal: AbortSignal) {
  if (!workspaceStore()) return;
  const paths = linkedPaths(answer).filter(
    (path) => path.startsWith("outputs/") && !shared.some((item) => item.path === path),
  );
  if (!paths.length) return;
  const files = await currentFiles(sharing.lease.threadId);
  const there = paths.filter((path) => files.some((file) => file.path === path));
  if (there.length) await shareFiles(sharing, there.slice(0, 4).map((path) => ({ path })), signal);
}

/** The answer itself says why a file is not there, so the model need not be asked again. */
const explains = (answer: string, kind: Deliverable) =>
  sentencesOf(answer).some((part) => mentions(part, kind) && EXPLAINS.test(part));
const askedBack = (answer: string) => /\?\s*$/u.test(answer.trim());

export async function checkReply(input: {
  session: TurnSession;
  /** The question and every message the owner added, newest last. */
  requests: readonly string[];
  /** Absent without a workspace. */
  sharing: SharingTurn | undefined;
  signal: AbortSignal;
  /** Before the first thing that takes time. */
  onStart: () => void;
  /** Whether there is time for one more model call, and whether it may be made. */
  mayReview: () => boolean;
  /** Counts that call. */
  onReview: () => void;
}): Promise<CheckedReply | null> {
  const { session, requests, sharing, signal } = input;
  const { lease, work, turn } = session;
  const answer = turn.answerText;
  const wanted = requestedOutputs(requests);
  const cells = turn.cells?.length ? await cellOutputs(lease.id) : { texts: [], ran: 0 };
  const figures = figuresInOutput(answer, cells.texts);
  const owed = work.refusedShares ?? [];
  const links = linkedPaths(answer);
  const claimsRun = !cells.ran && CLAIMS_RUN.test(answer);
  if (!turn.files.length && !wanted.length && !figures.length && !owed.length && !links.length && !claimsRun) return null;
  input.onStart();

  const list = async (): Promise<Shared[]> => {
    const sources = await sourcesOf(lease.id);
    return (await filesOfRun(lease.threadId, lease.id)).map((file) => ({ file, path: null, active: true, ...sources.get(file.id) }));
  };
  if (sharing) await shareLinked(answer, await list(), sharing, signal);
  const shared = await list();
  const passed: string[] = [];
  const broken: Gap[] = [];
  for (const { file } of shared) {
    signal.throwIfAborted();
    const problem = await problemOf(session, file);
    if (!problem) passed.push(file.id);
    else
      broken.push({
        model: `The file ${JSON.stringify(file.name)} did not pass its check: ${problem} Make it again and share it.`,
        owner: `${file.name} did not pass its check`,
      });
  }

  const names = shared.filter(({ file }) => passed.includes(file.id)).map(({ file }) => file.name);
  const charts = (turn.cells ?? []).flatMap(({ displays }) => displays.filter(({ kind }) => kind === "image")).length +
    (/!\[Generated image\]\(/.test(answer) ? 1 : 0);
  const open = askedBack(answer) && !shared.length ? [] : wanted.filter((kind) => !provides(kind, names, charts));
  const missing = open.map((kind): Gap => ({
    model: `The user asked for ${deliverableLabel(kind)}, and this reply has none that passed its check.`,
    owner: `${deliverableLabel(kind)} was not made`,
    ...(explains(answer, kind) ? { explained: true as const } : {}),
  }));
  // A refused file the owner did not name by its kind is owed as well.
  const refused = (session.work.refusedShares ?? [])
    .filter(({ name }) => !open.some((kind) => provides(kind, [name], 0)))
    .map(({ name, reason }): Gap => ({
      model: `The file ${JSON.stringify(name)} could not be shared: ${reason} Correct it and share it, or make another.`,
      owner: `${name} could not be shared`,
    }));
  const gaps = [
    ...missing,
    ...refused,
    ...broken,
    ...(claimsRun
      ? [{ model: "The answer says that code was run, but none ran in this reply.", owner: "it mentions code that did not run" }]
      : []),
  ];

  const record: ReplyChecks = {
    files: shared.filter(({ file, active }) => !active && passed.includes(file.id)).length,
    ...(figures.length ? { figures: figures.slice(0, CHECKS.figures) } : {}),
    ...(figures.length > CHECKS.figures ? { moreFigures: figures.length - CHECKS.figures } : {}),
  };
  const large = (turn.plan?.items.length ?? 0) >= CHECKS.reviewPlanItems;
  const toCheck = requests.some((text) => sentencesOf(text).some((part) => ASKS_TO_CHECK.test(part)));
  if (!gaps.length && (large || toCheck)) {
    if (!turnReviewEnabled(lease.userId) || !input.mayReview()) {
      if (toCheck) record.review = "not_run";
    } else {
      input.onReview();
      const { rows } = await sql.query<{ name: string; text: string }>(
        `SELECT f.filename AS name, left(f.text_content,$2::integer) AS text FROM chat_files f JOIN chat_shared_files s ON s.id=f.id
         WHERE s.run_id=$1 ORDER BY f.created_at, f.id`,
        [lease.id, CHECKS.reviewFileCharacters + 1],
      );
      const problems = await reviewReply(
        { requests, answer, files: rows },
        { primaryModel: work.setup?.primaryModel ?? null, signal },
      );
      record.review = problems ? (problems.length ? "failed" : "passed") : "not_run";
      for (const problem of problems ?? [])
        gaps.push({ model: `A second reader found: ${problem}`, owner: problem.replace(/[.\s]+$/, "") });
    }
  }
  const known = links.length || /\/api\/chat\/threads\//.test(answer) ? await knownFiles(lease.threadId) : new Set<string>();
  return { gaps, missing: open.length > 0, passed, record, link: (text) => rewriteLinks(text, shared, known) };
}

/** Whether the answer only replied to a question its owner asked while their request was still open. */
export function isInterim(session: TurnSession, added: readonly { seq: number; text: string }[]): boolean {
  const { work } = session;
  const last = added.filter(({ seq }) => seq <= work.consumedInbox).at(-1);
  return Boolean(
    last &&
      work.checkpoint &&
      work.steerSteps[last.seq] === work.checkpoint.step - 1 &&
      /\?\s*$|\b(?:status|progress|how (?:is it|are you|far|long))\b|nasıl gidiyor|ne durumda/iu.test(last.text.trim()),
  );
}

export const openNote = (gaps: readonly Gap[]): string =>
  `*SignLoop checked this reply. Not finished: ${gaps.map(({ owner }) => owner).join("; ")}.*`;
