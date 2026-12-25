import { createHash } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { z } from "zod";
import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
import type { ChatToolContext } from "@repo/chat-engine/chat";
import { SOURCE_CATALOG_FULL_MESSAGE } from "@repo/chat-engine/chat-source-catalog";
import { downloadPublicFile } from "@repo/chat-engine/http-fetch";
import { httpFetchConfig } from "@/lib/chat-engine-config";
import { turnDownloadsEnabled } from "@/lib/chat-runs/policy";
import { DOWNLOAD_CONTRACT } from "@/lib/chat-runs/runtime-fence";
import { runTransaction } from "@/lib/chat-runs/store";
import { completeOutbound } from "@/lib/chat-turns/approvals";
import type { DeferrableTool } from "@/lib/chat-turns/deferred";
import { lockHeldTurn } from "@/lib/chat-turns/lease";
import type { TurnLease } from "@/lib/chat-turns/types";
import { isRecord } from "@/lib/utils";
import { recordContracts, type WorkspaceContract } from "./contracts";
import { insertFiles, readWorkspaceFile, releaseSpace, reserveSpace, type NewFile } from "./files";
import { DOWNLOADS } from "./download-limits";
import { FILES } from "./limits";
import { DOWNLOAD_NOTE } from "./note";
import { clean } from "./receipt";
import { judge, sourceName, type Judged } from "./source-type";
import { digestOf, workspaceStore } from "./store";

// download_to_workspace: the server fetches one public file and puts it into the chat's workspace, which
// has no network itself. Whether the address may be asked at all was decided before this runs, like for
// every other request to the outside (turn-tools/egress.ts, or its owner's approval). The engine checks
// every address on the way and the size while it reads. The file is outside data from then on: read-only
// for code, never shared as it is, and shown to the model only inside a fence.

export const downloadInput = z.strictObject({ url: z.string().trim().min(1).max(2_048) });

export const DOWNLOADS_OFF = "Downloads are switched off now. Go on without this file.";
const NO_ROOM = "There is no room left for this file in the chat's workspace. Go on without it.";
const TOO_LARGE_UNSAVED = "Files over 64 KB cannot be kept here. Read what you need with http_get instead.";

export type DownloadTurn = {
  lease: TurnLease;
  /** Private material has reached this turn, so the address may say something about it. */
  isPrivate: () => boolean;
  /** Spends one download, or says why there is none left. */
  take: () => string | null;
  onContracts: (contracts: readonly WorkspaceContract[]) => void;
  /** The reply's numbered sources. Asked when the call runs. */
  sources: () => ChatToolContext["sources"];
};

class Refused extends Error {}

function digestOfAddress(url: string, runId = ""): string {
  const address = new URL(url);
  address.hash = "";
  return createHash("sha256").update(`download\0${runId}\0${address.href}`).digest("hex");
}

/** The same address in the same reply is the same file, whichever host asks and however often: a host
 * that takes over finds what the last one had saved. */
export function downloadId(runId: string, url: string): string {
  const hex = digestOfAddress(url, runId);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type Saved = { id: string; path: string; name: string; url: string; size: number; mediaType: string };

/** What the model gets of a file. Everything its server had a say in stands inside the fence. */
function describe(file: Saved, { text, whole, note }: Pick<Judged, "text" | "whole" | "note">, status?: number) {
  const about = [`Name: ${file.name}`, `Address: ${clean(file.url).slice(0, 500)}`];
  return {
    ref: `ws:${file.id}`,
    path: `/work/${file.path}`,
    size: file.size,
    mediaType: file.mediaType,
    ...(status ? { status } : {}),
    ...(note ? { note } : {}),
    preview: fenceUntrusted(
      [...about, ...(text === null ? [] : [whole ? "All of it:" : "Its first part:", clean(text)])].join("\n"),
    ),
  };
}
type Described = ReturnType<typeof describe>;

const titleOf = (url: string) => {
  const { hostname, pathname } = new URL(url);
  return `${hostname}${pathname === "/" ? "" : pathname}`.slice(0, 200);
};

type Older = { id: string; path: string; name: string; url: string; size: number; digest: string; createdAt: Date; private: boolean };
/** What the chat has from this address already. Its path says so, whatever that address redirected to. */
const fetchedBefore = async (db: Pick<VercelPoolClient, "query">, threadId: string, key: string): Promise<Older[]> =>
  (
    await db.query<Older>(
      `SELECT id, path, display_name AS name, source_revision AS url, size_bytes::float8 AS size, digest, created_at AS "createdAt", private
       FROM chat_workspace_files
       WHERE thread_id=$1 AND origin='download' AND path LIKE 'sources/%-'||$2||'.%' ORDER BY created_at DESC`,
      [threadId, key],
    )
  ).rows;

/** Under the turn's lock: what the turn depends on from now on, and the file if a host had saved it. */
async function begin(turn: DownloadTurn, id: string) {
  const { contracts, saved } = await runTransaction(async (db) => {
    const run = await lockHeldTurn(db, turn.lease);
    await db.query("UPDATE chat_runs SET required_contract=greatest(required_contract,$2::integer) WHERE id=$1", [run.id, DOWNLOAD_CONTRACT]);
    const { rows } = await db.query<Saved>(
      `SELECT id, path, display_name AS name, source_revision AS url, size_bytes::float8 AS size, media_type AS "mediaType"
       FROM chat_workspace_files WHERE id=$1 AND thread_id=$2 AND origin='download'`,
      [id, run.threadId],
    );
    return { contracts: await recordContracts(db, run), saved: rows[0] };
  });
  turn.onContracts(contracts);
  return saved;
}

/**
 * Keeps the file, in place of an earlier one from the same address: under its number, and under its path
 * while the type is the same, so a machine that has the old one gets the new one before its next cell. No
 * cell can be reading it: calls of a chat run one after another. Deleting the old row gives its object to
 * the clean-up (migration 046).
 */
async function save(
  turn: DownloadTurn,
  callId: string,
  id: string,
  address: string,
  got: Awaited<ReturnType<typeof downloadPublicFile>>,
  signal: AbortSignal,
): Promise<Described> {
  const { lease } = turn;
  const { data, status, url } = got;
  const judged = judge(data, got, DOWNLOADS.previewBytes);
  const isPrivate = turn.isPrivate();
  const key = digestOfAddress(address).slice(0, 12);
  const [older, { rows }] = await Promise.all([
    fetchedBefore(sql, lease.threadId, key),
    sql.query<{ n: number }>(
      "SELECT coalesce(max(substring(path from '^sources/([0-9]+)-')::integer),0)+1 AS n FROM chat_workspace_files WHERE thread_id=$1 AND origin='download'",
      [lease.threadId],
    ),
  ]);
  const n = older[0] ? /^sources\/(\d+)-/.exec(older[0].path)![1] : rows[0]!.n;
  const path = `sources/${n}-${key}${judged.ending}`;
  const freed = older.reduce((sum, { size }) => sum + size, 0);
  const { taken } = await reserveSpace(lease.threadId, [{ path, size: data.length }], undefined, freed);
  if (!taken[0]) throw new Refused(NO_ROOM);
  const { object } = taken[0];
  try {
    if (object) await workspaceStore()!.put(object.key, data, signal);
    signal.throwIfAborted();
    const file: NewFile & { source: string } = {
      id,
      path,
      name: sourceName(got),
      origin: "download",
      mediaType: judged.mediaType,
      size: data.length,
      digest: digestOf(data),
      displayOk: false,
      content: object ?? { inline: data },
      source: url,
    };
    const result = describe({ ...file, url }, judged, status);
    await runTransaction(async (db) => {
      const run = await lockHeldTurn(db, lease);
      // A contract may have reached the chat while the file was on its way.
      const contracts = await recordContracts(db, run);
      const replaced = await fetchedBefore(db, run.threadId, key);
      await insertFiles(db, run.threadId, [file], { private: isPrivate || contracts.length > 0 });
      await db.query("DELETE FROM chat_workspace_files WHERE id=ANY($1::uuid[])", [replaced.map((item) => item.id)]);
      // The same bytes again say nothing new, so the file is as old as it was: a contract that reached the
      // chat in between does not take it away. Its name and address are the old ones too: what stands
      // after a # in the new address never reached the server, and may come from that contract.
      const same = replaced.find(({ digest }) => digest === file.digest);
      if (same)
        await db.query("UPDATE chat_workspace_files SET created_at=$2, private=$3, display_name=$4, source_revision=$5 WHERE id=$1", [
          id,
          same.createdAt,
          same.private,
          same.name,
          same.url,
        ]);
      // An approved request and what it brought are saved together, so a host lost right after this
      // leaves the next one the result, and nothing is asked for or fetched again.
      await completeOutbound(db, run.id, callId, result);
      turn.onContracts(contracts);
    });
    return result;
  } finally {
    if (object) await releaseSpace([object.intent]).catch(() => console.error("Workspace download", { what: "release" }));
  }
}

export async function downloadFile(
  turn: DownloadTurn,
  input: z.output<typeof downloadInput>,
  { callId, signal, deadlineAt }: { callId: string; signal: AbortSignal; deadlineAt: number },
): Promise<Record<string, unknown>> {
  if (!URL.canParse(input.url)) return { error: "Only public http(s) web addresses can be downloaded." };
  const id = downloadId(turn.lease.id, input.url);
  const saved = await begin(turn, id);
  const sources = turn.sources();
  const cited = (result: Described, url: string) => {
    let source: number | undefined;
    try {
      source = sources?.add({ title: titleOf(url), url });
    } catch {
      // It was read for nothing if it could not be used, so only its number is missing.
    }
    return { ...result, ...(source ? { source } : {}) };
  };
  if (saved) {
    const data = await readWorkspaceFile(id, signal);
    const judged = data
      ? // The ending of its path is what was found the first time.
        judge(data, { url: saved.url, contentType: null, contentDisposition: `filename="${saved.path}"` }, DOWNLOADS.previewBytes)
      : { text: null, whole: false };
    return cited(describe(saved, { text: judged.text, whole: judged.whole, note: "This reply had already downloaded it." }), saved.url);
  }
  if (sources?.hasRoom(input.url) === false) return { error: SOURCE_CATALOG_FULL_MESSAGE };
  const timeoutMs = Math.min(DOWNLOADS.fetchMs, deadlineAt - Date.now() - DOWNLOADS.saveMs);
  if (timeoutMs < DOWNLOADS.leastMs)
    return { error: "There was not enough time left for this download, so nothing was requested. Call it again." };
  const none = turn.take();
  if (none) return { error: none };
  const store = workspaceStore();
  try {
    const got = await downloadPublicFile(input.url, {
      maxBytes: store ? DOWNLOADS.fileBytes : FILES.inlineBytes,
      timeoutMs,
      maxRedirects: DOWNLOADS.redirects,
      signal,
      config: httpFetchConfig(),
    });
    const inTime = AbortSignal.any([signal, AbortSignal.timeout(DOWNLOADS.saveMs)]);
    return cited(await save(turn, callId, id, input.url, got, inTime), got.url);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Refused) return { error: error.message };
    if (error instanceof Error && "publicMessage" in error) {
      const tooLarge = !store && /larger than/.test(String(error.publicMessage));
      return { error: tooLarge ? TOO_LARGE_UNSAVED : String(error.publicMessage) };
    }
    // A lost turn, or a fault of ours. A lost turn saves nothing more, whatever this answers.
    console.error("Workspace download", { what: "save", name: error instanceof Error ? error.name : "unknown" });
    return { error: "The file could not be saved just now. Go on without it, or try once more." };
  }
}

/** Beside python, in the order of the calls: a step can fetch a file and then read it. */
export const downloadTool = (turn: DownloadTurn): DeferrableTool => ({
  name: "download_to_workspace",
  description: DOWNLOAD_NOTE,
  inputSchema: downloadInput,
  serial: true,
  privateResults: "reported",
  describe: (input) => (isRecord(input) && typeof input.url === "string" ? input.url : ""),
  consent: async () => (turnDownloadsEnabled(turn.lease.userId) ? "run" : { error: DOWNLOADS_OFF }),
  needsMs: () => DOWNLOADS.fetchMs + DOWNLOADS.saveMs,
  run: async (input, context) => downloadFile(turn, downloadInput.parse(input), context),
});
