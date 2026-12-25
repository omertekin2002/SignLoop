import { extname } from "node:path";
import { sql } from "@vercel/postgres";
import { z } from "zod";
import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
import { chatFileName } from "@/lib/chat-files-shared";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import { turnFilesEnabled } from "@/lib/chat-runs/policy";
import { runTransaction } from "@/lib/chat-runs/store";
import type { DeferrableTool } from "@/lib/chat-turns/deferred";
import { lockHeldTurn } from "@/lib/chat-turns/lease";
import { TurnFencedError, type TurnLease } from "@/lib/chat-turns/types";
import { recordForTurn, type WorkspaceContract } from "@/lib/python-workspace/contracts";
import { currentFiles, type WorkspaceFile } from "@/lib/python-workspace/files";
import { FILES, WORKSPACE } from "@/lib/python-workspace/limits";
import { modelPath } from "@/lib/python-workspace/paths";
import { clean } from "@/lib/python-workspace/receipt";
import { sanitizeFile } from "@/lib/python-workspace/sanitize";
import { bindBlob, storeInBlob, type BlobObject } from "./blob";
import { fetchWorkspaceFile } from "./fetch";
import { SHARING } from "./limits";
import { SHARE_NOTE } from "./note";
import { BaseError, filesOfRun, FULL, insertVersion, VersionError } from "./versions";

// share_files: a file of the workspace becomes one its owner can download. Its bytes are fetched whole,
// compared with their digest and checked again now, whatever was known before. Until the reply ends it
// is a draft.

const share = z.strictObject({
  path: z.string().min(1).max(1_024),
  name: z.string().trim().min(1).max(180).optional(),
  basedOn: z.uuid().toLowerCase().optional(),
});
export const shareInput = z.strictObject({ files: z.array(share).min(1).max(SHARING.perReply) });
type ShareRequest = z.output<typeof share>;

export type SharingTurn = {
  lease: TurnLease;
  /** The contracts the workspace may hold, recorded on the turn before a file of it is looked at. */
  onContracts: (contracts: WorkspaceContract[]) => void;
  onShared: (file: ChatFileInfo) => void;
  /** Files refused for the version they were made from. Any other refusal only tells the model what to do. */
  refusedContent?: () => readonly RefusedContent[];
  /** The names it was asked for by. A file that its owner has already is not among them. `noFile`: only
   * the path was wrong. */
  onRefused: (names: readonly string[], noFile: boolean) => void;
  onWrongBase: (content: RefusedContent) => void;
  /** Room in the chat's limit that calls of this step have taken and not used yet. */
  room?: { taken: number };
};
/** The bytes of a file that was refused, and the version it was made from. They stay refused until its
 * owner chooses that version. */
export type RefusedContent = { digest: string; base: string };

/** Types a chat's files may have (chat_files_media_type_check), less those only an upload has. */
const SHAREABLE = new Set([
  ".pdf", ".docx", ".xlsx", ".pptx", ".csv", ".txt", ".md", ".json", ".xml", ".png", ".jpg", ".jpeg",
  ".webp", ".html", ".svg", ".zip", ".py",
]);
const NO_TEXT = "This file's text was not extracted. Open it with Python to read it.";

const OFF = "Sharing files is switched off now. Tell the user that the file was made but cannot be attached.";

class Refused extends Error {}
/** Refused because its owner has it, so an answer that says so is right. */
class HasIt extends Refused {}
/** Nothing stands at that path, which says nothing of a file delivered from another. */
class NoFile extends Refused {}
const must: (condition: unknown, reason: string) => asserts condition = (condition, reason) => {
  if (!condition) throw new Refused(reason);
};

const find = async (threadId: string, id: string) =>
  (
    await sql.query<{ runId: string | null }>(
      `SELECT s.run_id AS "runId" FROM chat_shared_files s WHERE s.id=$1 AND s.thread_id=$2`,
      [id, threadId],
    )
  ).rows[0] ?? null;

function displayName(file: WorkspaceFile, asked: string | undefined): string {
  const ending = extname(file.path).toLowerCase();
  must(SHAREABLE.has(ending), `Files that end in ${ending || "nothing"} cannot be shared. Save it as ${ending === ".tsv" ? "CSV" : "another type"}.`);
  // Marks that reorder text could make a name look like another type.
  const name = clean(chatFileName(asked ?? file.path.split("/").at(-1)!)).replaceAll("\ufffd", "");
  return extname(name).toLowerCase() === ending ? name : `${name.slice(0, 180 - ending.length)}${ending}`;
}

/** Shares one file. Throws a `Refused` or a `VersionError` with the reason. */
async function shareOne(
  turn: SharingTurn,
  request: ShareRequest,
  signal: AbortSignal,
): Promise<{ file: ChatFileInfo; private: boolean }> {
  const { lease } = turn;
  const path = modelPath(request.path);
  const files = await currentFiles(lease.threadId);
  const file = path && files.find((item) => item.path === path);
  if (!file) throw new NoFile("There is no such file in the workspace. Call workspace_files to see what is.");
  // Also when code only copied it: attached by SignLoop, nothing would say where it comes from.
  must(!files.some(({ origin, digest }) => origin === "download" && digest === file.digest),
    "Files from the web are not attached to a reply, and neither are copies of them. Tell the user the address it came from: that is enough.");
  if (file.origin !== "sandbox" && file.origin !== "display") throw new HasIt("Only files made by code can be shared. The user already has their own.");
  const again = await find(lease.threadId, file.id);
  if (again) {
    // The same bytes, perhaps by a host that was lost before it could say so.
    const known = (await filesOfRun(lease.threadId, again.runId ?? lease.id)).find(({ id }) => id === file.id);
    if (!known || again.runId !== lease.id)
      throw new HasIt("This exact file was already shared in an earlier reply. Change it first, or tell the user it is there.");
    return { file: known, private: file.private };
  }
  const madeFrom = turn.refusedContent?.().find(({ digest }) => digest === file.digest)?.base;
  const name = displayName(file, request.name);
  must(file.size > 0, "The file is empty.");
  must(file.size <= FILES.fileBytes, "The file is larger than 64 MB.");
  const data = await fetchWorkspaceFile(file, signal);
  must(
    data,
    file.stored
      ? "The file could not be read just now. Try again."
      : "Files are not saved here, and the workspace no longer has a copy to fetch. Write the file again with Python and share it right after.",
  );
  const checked = await sanitizeFile(name, data);
  must(checked.ok, checked.ok ? "" : clean(checked.reason).slice(0, 400));
  signal.throwIfAborted();

  const inline = data.length <= FILES.inlineBytes;
  let blob: BlobObject | null = null;
  if (!inline && !file.stored) {
    blob = await storeInBlob(lease, { id: file.id, size: file.size, digest: file.digest }, data, checked.mediaType, signal);
    must(blob, "There is no room for another large file this month. Make it smaller than 64 KB, or give the content in the answer.");
  }
  const text = checked.text.replaceAll("\0", "").replace(/\p{Surrogate}/gu, "\ufffd");
  const { room = { taken: 0 } } = turn;
  room.taken += 1;
  const saved = await runTransaction(async (db) => {
    // The switch may have been turned off while the file was fetched.
    must(turnFilesEnabled(lease.userId), OFF);
    const run = await lockHeldTurn(db, lease);
    // Its contract may have been deleted meanwhile, and the file with it.
    const still = await db.query(
      `SELECT 1 FROM chat_workspace_files f WHERE f.id=$1 AND f.thread_id=$2 AND NOT f.deleted
         AND NOT EXISTS (SELECT 1 FROM chat_workspace_files n WHERE n.thread_id=$2 AND n.path=f.path AND n.revision>f.revision)`,
      [file.id, run.threadId],
    );
    must(still.rowCount, "The file changed or was removed while it was being shared. Share it again.");
    const { rows } = await db.query<{ reply: number; thread: number }>(
      `SELECT count(*) FILTER (WHERE run_id=$2 AND path IS NOT NULL)::integer AS reply, count(*)::integer AS thread
       FROM chat_shared_files WHERE thread_id=$1`,
      [run.threadId, run.id],
    );
    must(rows[0]!.reply < SHARING.perReply, `This reply has shared its ${SHARING.perReply} files.`);
    must(rows[0]!.thread + room.taken <= SHARING.perThread, FULL);
    if (blob)
      await bindBlob(db, { id: file.id, threadId: run.threadId, size: file.size, digest: file.digest }, blob);
    return insertVersion(
      db,
      run,
      {
        id: file.id,
        name,
        mediaType: checked.mediaType,
        text,
        ...(text.trim() || checked.mediaType.startsWith("image/") ? {} : { warning: NO_TEXT }),
        path: file.path,
        private: file.private,
        active: checked.active,
        ...(request.basedOn ? { basedOn: request.basedOn } : {}),
        ...(madeFrom ? { madeFrom } : {}),
        // In R2 the object is already saved under this id, with the workspace's version.
        content: inline ? { data } : { size: file.size, digest: file.digest },
      },
    );
  })
    .catch((error: unknown) => {
      const base = madeFrom ?? request.basedOn;
      if (error instanceof BaseError && base) turn.onWrongBase({ digest: file.digest, base });
      throw error;
    })
    .finally(() => {
      room.taken -= 1;
    });
  return { file: saved, private: file.private };
}

const namesFor = ({ path, name }: ShareRequest) => [...new Set([path.split("/").at(-1)!, ...(name ? [name] : [])])].map((item) => clean(item).slice(0, 180));

/** Shares files one after another. What was refused says why. */
export async function shareFiles(
  turn: SharingTurn,
  requests: readonly ShareRequest[],
  signal: AbortSignal,
  timeMs: number = SHARING.callMs,
) {
  const inTime = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, timeMs))]);
  const shared: { id: string; path: string; name: string; version: number; basedOn?: number; size: number }[] = [];
  const refused: { path: string; reason: string }[] = [];
  let isPrivate = false;
  // Whoever shares, the model or the check of its answer.
  if (!turnFilesEnabled(turn.lease.userId)) {
    for (const request of requests) turn.onRefused(namesFor(request), false);
    return { shared, refused: requests.map(({ path }) => ({ path, reason: OFF })) };
  }
  turn.onContracts(await recordForTurn(turn.lease));
  for (const request of requests) {
    signal.throwIfAborted();
    try {
      const { file, private: own } = await shareOne(turn, request, inTime);
      isPrivate ||= own;
      shared.push({
        id: file.id,
        path: request.path,
        name: file.name,
        version: file.version ?? 1,
        ...(file.basedOn ? { basedOn: file.basedOn } : {}),
        size: file.size,
      });
      turn.onShared(file);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TurnFencedError) throw error;
      const known = error instanceof Refused || error instanceof VersionError;
      if (!known) console.error("Sharing a file failed", { name: error instanceof Error ? error.name : "unknown" });
      const reason = known
        ? error.message
        : inTime.aborted
          ? "There was not enough time left to share this file. Share it in another call."
          : "The file could not be shared just now. Try again.";
      refused.push({ path: request.path, reason });
      if (!(error instanceof HasIt)) turn.onRefused(namesFor(request), error instanceof NoFile);
    }
  }
  return { ...(isPrivate ? { private: true as const } : {}), shared, refused };
}

/** Beside python, and after its earlier calls: a step often writes a file and shares it at once. */
export const shareTool = (turn: SharingTurn): DeferrableTool => ({
  name: "share_files",
  description: SHARE_NOTE,
  inputSchema: shareInput,
  serial: true,
  privateResults: "reported",
  describe: (input) => {
    const parsed = shareInput.safeParse(input);
    return parsed.success
      ? parsed.data.files.map(({ path, name }) => clean(name ?? path.split("/").at(-1)!)).join(", ").slice(0, 300)
      : "";
  },
  consent: async () =>
    turnFilesEnabled(turn.lease.userId)
      ? "run"
      : { error: OFF },
  needsMs: () => SHARING.callMs + WORKSPACE.finishMs,
  run: async (input, { signal, deadlineAt }) => {
    const { refused, ...result } = await shareFiles(turn, shareInput.parse(input).files, signal, Math.min(SHARING.callMs, deadlineAt - Date.now()));
    // A reason can quote the file, or the name of another.
    return { ...result, refused: refused.map(({ path, reason }) => ({ path, reason: fenceUntrusted(reason) })) };
  },
});
