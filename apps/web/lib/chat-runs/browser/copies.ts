import { randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { ensureSchema } from "@/lib/server-db";
import { reserveDailySandbox } from "../admission";
import { OWNED_RUN, ownedRunArgs } from "../artifacts";
import { DailySandboxLimit } from "../compute/cleanup";
import { lockedAttempt } from "../operations";
import { taskBrowserSessionsEnabled } from "../policy";
import { milestone, runTransaction, RunError } from "../store";
import type { Lease, RunRow } from "../types";
import {
  SESSION_LIMITS,
  SESSION_TOOLS,
  SessionUnavailable,
  type CopiesFor,
  type CopyAttachment,
  type CopyMediaType,
  type FrozenCopy,
  type FrozenDocument,
  type FrozenResource,
  type ReserveSessionLaunch,
  type ResourceKind,
} from "./session-types";

// A run's frozen copies (`chat_browser_copies`, migration 043): every public document and file a
// session fetched, stored once per run and URL so offline replays never fetch it again. Copies
// are an operational replay cache, not evidence: they are written only under the owner's lock,
// read only through the owner's run, deleted by a trigger when the run finishes (and with the
// run, thread or account), and never exported.

type Scope = Pick<RunRow, "userId" | "threadId" | "id">;

type CopyRow = {
  url: string;
  kind: "document" | ResourceKind;
  mediaType: CopyMediaType;
  body: Buffer;
  digest: string;
  resources: string[] | null;
  redirects: string[] | null;
  fetchedAt: number;
};

const COPY_COLUMNS = `a.url,a.kind,a.media_type AS "mediaType",a.body,a.digest,a.resources,a.redirects,
  floor(extract(epoch FROM a.fetched_at)*1000)::float8 AS "fetchedAt"`;

function resourceOf(row: CopyRow): FrozenResource {
  return {
    url: row.url,
    kind: row.kind as ResourceKind,
    mediaType: row.mediaType,
    body: row.body,
    digest: row.digest,
  };
}

/** Frozen file copies of this run by address, whichever document they were frozen for, in the
 * order asked. A fill attaches one of these to another document without a new request. */
export async function knownResources(
  run: Scope,
  urls: readonly string[],
): Promise<FrozenResource[]> {
  if (!urls.length) return [];
  await ensureSchema();
  const { rows } = await sql.query<CopyRow>(
    `SELECT ${COPY_COLUMNS} FROM chat_browser_copies a ${OWNED_RUN}
      AND a.kind<>'document' AND a.url=ANY($4::text[])`,
    [...ownedRunArgs(run), [...new Set(urls)]],
  );
  const byUrl = new Map(rows.map((row) => [row.url, resourceOf(row)]));
  return [...new Set(urls)].flatMap((url) => byUrl.get(url) ?? []);
}

/**
 * The run's frozen copies of `documentUrls`, owner-scoped. A document matches by its final URL
 * or any address of its redirect chain, so a later request for any URL in the chain reuses it.
 * Documents come in the order first matched, each once; `resources` holds every file their lists
 * name, in list order, once each. A document or file that is not frozen is simply absent: the
 * caller decides whether that is `expired`.
 */
export const copiesFor: CopiesFor = async (run, documentUrls) => {
  const wanted = [...new Set(documentUrls)];
  if (!wanted.length) return { documents: [], resources: [] };
  await ensureSchema();
  const found = await sql.query<CopyRow>(
    `SELECT ${COPY_COLUMNS} FROM chat_browser_copies a ${OWNED_RUN}
      AND a.kind='document' AND (a.url=ANY($4::text[]) OR a.redirects && $4::text[])`,
    [...ownedRunArgs(run), wanted],
  );
  const documents: FrozenDocument[] = [];
  for (const url of wanted) {
    const row = found.rows.find(
      (r) => r.url === url || r.redirects?.includes(url),
    );
    if (!row || documents.some((d) => d.url === row.url)) continue;
    documents.push({
      url: row.url,
      kind: "document",
      mediaType: "text/html",
      body: row.body,
      redirects: row.redirects ?? [],
      resources: row.resources ?? [],
      digest: row.digest,
      fetchedAt: row.fetchedAt,
    });
  }
  const listed = [...new Set(documents.flatMap((d) => d.resources))];
  return { documents, resources: await knownResources(run, listed) };
};

/**
 * Locks the attempt and confirms that it may still use the browser: its action is the executing
 * `browser_open` or `browser_act` read of the current goal version, the run is neither stopping
 * nor expired, it is no compute, contract or calendar task, and sessions are still on for the
 * owner. Anything else is `stale`, as for `browse_page`.
 */
async function sessionAttempt(db: VercelPoolClient, lease: Lease) {
  const run = await lockedAttempt(db, lease);
  if (
    !lease.actionId ||
    run.input.compute ||
    run.input.focusContractId ||
    run.input.calendar ||
    !taskBrowserSessionsEnabled(run.userId) ||
    run.expiresAt ||
    run.remainingMs <= 0 ||
    run.status === "stopping" ||
    !(
      await db.query(
        `SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND id=$2 AND goal_version=$3
          AND state='executing' AND effect='read' AND tool=ANY($4::text[])`,
        [run.id, lease.actionId, run.goalVersion, [...SESSION_TOOLS]],
      )
    ).rowCount
  )
    throw new RunError("stale");
  return run;
}

function checkCopy(copy: FrozenCopy) {
  const size = copy.body.byteLength;
  if (!size) throw new SessionUnavailable("unavailable");
  if (size > SESSION_LIMITS.bytes[copy.kind])
    throw new SessionUnavailable("large");
  if (
    copy.kind === "document" &&
    (copy.redirects.length > SESSION_LIMITS.documentHops ||
      copy.resources.length > SESSION_LIMITS.resourcesPerDocument)
  )
    throw new SessionUnavailable("large");
}

/**
 * Freezes `copies` for the lease's run and appends `attach` to document resource lists, in one
 * transaction under the attempt's locks (the owner row is share-locked first). A copy whose URL
 * the run already froze is kept as it was. A frozen document's own `resources` are attached like
 * `attach`, before it. An attachment keeps the list's existing entries and order and appends the
 * run's frozen files it names that the list lacks; a name that is no file of this run is not
 * attached. Resolves with every document it touched (the copies' documents first, then
 * `attach`'s, each once) and its whole resulting list, so a fill knows what the VM may now be
 * served. Over 64 entries in a list, or over 24 MiB of copies in the run, it throws
 * `SessionUnavailable("large")` and saves nothing; a document address the run froze as a file
 * gives `unavailable`. Throws `RunError("stale")` when the attempt may no longer use the browser.
 *
 * `session-types.ts` declares `FreezeCopies` as resolving with nothing; the session tool reads
 * these lists, so this is typed by its own signature until that seam is widened to match.
 */
export async function freezeCopies(
  lease: Lease,
  copies: readonly FrozenCopy[],
  attach: readonly CopyAttachment[],
  signal: AbortSignal,
): Promise<CopyAttachment[]> {
  for (const copy of copies) checkCopy(copy);
  return runTransaction(async (db) => {
    const run = await sessionAttempt(db, lease);
    if (copies.length) {
      await db.query(
        `INSERT INTO chat_browser_copies(run_id,url,kind,media_type,body,resources,redirects)
          SELECT $1,c.url,c.kind,c.media_type,decode(c.body,'base64'),c.resources,c.redirects
          FROM jsonb_to_recordset($2::jsonb)
            AS c(url text,kind text,media_type text,body text,resources text[],redirects text[])
          ON CONFLICT (run_id,url) DO NOTHING`,
        [
          run.id,
          JSON.stringify(
            copies.map((copy) => ({
              url: copy.url,
              kind: copy.kind,
              media_type: copy.mediaType,
              body: copy.body.toString("base64"),
              // A document's list starts empty; its named files are attached below.
              resources: copy.kind === "document" ? [] : null,
              redirects: copy.kind === "document" ? copy.redirects : null,
            })),
          ),
        ],
      );
      const { rows } = await db.query<{ bytes: number }>(
        "SELECT coalesce(sum(octet_length(body)),0)::float8 AS bytes FROM chat_browser_copies WHERE run_id=$1",
        [run.id],
      );
      if (rows[0]!.bytes > SESSION_LIMITS.runCopyBytes)
        throw new SessionUnavailable("large");
    }
    const attachments: CopyAttachment[] = [
      ...copies.flatMap((copy) =>
        copy.kind === "document"
          ? [{ document: copy.url, resources: copy.resources }]
          : [],
      ),
      ...attach,
    ];
    const documents = [...new Set(attachments.map((a) => a.document))];
    if (!documents.length) return [];
    const lists = new Map(
      (
        await db.query<{ url: string; resources: string[] }>(
          `SELECT url,resources FROM chat_browser_copies
            WHERE run_id=$1 AND kind='document' AND url=ANY($2::text[])`,
          [run.id, documents],
        )
      ).rows.map((row) => [row.url, row.resources]),
    );
    if (lists.size !== documents.length)
      throw new SessionUnavailable("unavailable");
    const named = [...new Set(attachments.flatMap((a) => a.resources))];
    const files = new Set(
      named.length
        ? (
            await db.query<{ url: string }>(
              `SELECT url FROM chat_browser_copies
                WHERE run_id=$1 AND kind<>'document' AND url=ANY($2::text[])`,
              [run.id, named],
            )
          ).rows.map((row) => row.url)
        : [],
    );
    const changed = new Set<string>();
    for (const { document, resources } of attachments) {
      const list = lists.get(document)!;
      for (const url of resources)
        if (files.has(url) && !list.includes(url)) {
          list.push(url);
          changed.add(document);
        }
      if (list.length > SESSION_LIMITS.resourcesPerDocument)
        throw new SessionUnavailable("large");
    }
    for (const document of changed)
      await db.query(
        "UPDATE chat_browser_copies SET resources=$3::text[] WHERE run_id=$1 AND url=$2 AND kind='document'",
        [run.id, document, lists.get(document)],
      );
    return documents.map((document) => ({
      document,
      resources: lists.get(document)!,
    }));
  }, signal);
}

/**
 * Records a session VM's launch in a transaction of its own, after the copies are frozen: the
 * cleanup intent, the progress message and its milestone, and last the daily sandbox
 * reservation, so a refusal (`DailySandboxLimit`) rolls back only the intent and keeps the
 * copies. Resolves with the sandbox name. The attempt is rechecked as for `freezeCopies`.
 */
export const reserveSessionLaunch: ReserveSessionLaunch = (
  lease,
  message,
  signal,
) => {
  if (!message.trim() || message.length > 500)
    return Promise.reject(new RunError("invalid"));
  return runTransaction(async (db) => {
    const run = await sessionAttempt(db, lease);
    const name = "sl-c-" + randomUUID();
    await db.query(
      "INSERT INTO chat_sandbox_cleanup(name,run_id) VALUES($1,$2)",
      [name, run.id],
    );
    await db.query("UPDATE chat_runs SET last_message=$2 WHERE id=$1", [
      run.id,
      message,
    ]);
    await milestone(db, run.id);
    if (!(await reserveDailySandbox(db, run.userId)))
      throw new DailySandboxLimit();
    return name;
  }, signal);
};

/**
 * The rollback drain (WP4 §4): unfinished runs with a browser session action. After redeploying
 * with `CHAT_TASK_BROWSER_SESSIONS=0` and waiting out a lease, the earlier code may be deployed
 * once this returns no rows (or after those runs are stopped).
 */
export const SESSIONS_IN_FLIGHT = `SELECT r.id FROM chat_runs r WHERE r.completed_at IS NULL AND EXISTS (
  SELECT 1 FROM chat_run_actions a WHERE a.run_id = r.id AND a.tool IN ('browser_open','browser_act'))`;
