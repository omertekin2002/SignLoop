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
  /** `writtenAt` is when code last wrote it. Absent for one this reply had shared before. */
  onShared: (file: ChatFileInfo, path: string, writtenAt?: Date) => void;
  /** Digests of files refused for the version they were made from. */
  refusedContent?: () => readonly RefusedContent[];
  /** A refused file stays on the list of what this reply still owes. */
  onRefused: (file: RefusedShare, content?: RefusedContent) => void;
  /** Room in the chat's limit that calls of this step have taken and not used yet. */
  room?: { taken: number };
};
/** The bytes of a file refused for its base. Where its owner had chosen another version they stay
 * refused, whatever is said of them afterwards. Otherwise they need a base that is named. */
export type RefusedContent = { digest: string; chosen: boolean };
export type RefusedShare = {
  path: string;
  name: string;
  reason: string;
  /** When code had last written anything then. Only a file written later can be its replacement. */
  at?: string;
};

/** Types a chat's files may have (chat_files_media_type_check), less those only an upload has. */
const SHAREABLE = new Set([
  ".pdf", ".docx", ".xlsx", ".pptx", ".csv", ".txt", ".md", ".json", ".xml", ".png", ".jpg", ".jpeg",
  ".webp", ".html", ".svg", ".zip", ".py",
]);
const NO_TEXT = "This file's text was not extracted. Open it with Python to read it.";

const OFF = "Sharing files is switched off now. Tell the user that the file was made but cannot be attached.";

class Refused extends Error {}
class RefusedForBase extends Refused {
  constructor(
    reason: string,
    readonly content: RefusedContent,
  ) {
    super(reason);
  }
}
const SAME_CONTENT =
  "This is the content that was refused, because it was made from another version than it should be. Make the file again from the right version. Another name or basedOn does not change what it was made from.";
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
): Promise<{ file: ChatFileInfo; private: boolean; writtenAt?: Date }> {
  const { lease } = turn;
  const path = modelPath(request.path);
  const files = await currentFiles(lease.threadId);
  const file = path && files.find((item) => item.path === path);
  must(file, "There is no such file in the workspace. Call workspace_files to see what is.");
  // Also when code only copied it: attached by SignLoop, nothing would say where it comes from.
  must(!files.some(({ origin, digest }) => origin === "download" && digest === file.digest),
    "This is a file from the web, unchanged. Give the user its address instead, or share what you make from it.");
  must(file.origin === "sandbox" || file.origin === "display", "Only files made by code can be shared. The user already has their own.");
  const again = await find(lease.threadId, file.id);
  if (again) {
    // The same bytes, perhaps by a host that was lost before it could say so.
    const known = (await filesOfRun(lease.threadId, again.runId ?? lease.id)).find(({ id }) => id === file.id);
    must(known && again.runId === lease.id, "This exact file was already shared in an earlier reply. Change it first, or tell the user it is there.");
    return { file: known, private: file.private };
  }
  // By whichever road it comes back: another call, another name or base, or a link in the answer.
  const before = turn.refusedContent?.().find(({ digest }) => digest === file.digest);
  if (before && (before.chosen || !request.basedOn)) throw new RefusedForBase(SAME_CONTENT, before);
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
        // In R2 the object is already saved under this id, with the workspace's version.
        content: inline ? { data } : { size: file.size, digest: file.digest },
      },
    );
  })
    .catch((error: unknown) => {
      throw error instanceof BaseError ? new RefusedForBase(error.message, { digest: file.digest, chosen: error.chosen }) : error;
    })
    .finally(() => {
      room.taken -= 1;
    });
  return { file: saved, private: file.private, writtenAt: file.createdAt };
}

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
  if (!turnFilesEnabled(turn.lease.userId))
    return { shared, refused: requests.map(({ path }) => ({ path, reason: OFF })) };
  turn.onContracts(await recordForTurn(turn.lease));
  for (const request of requests) {
    signal.throwIfAborted();
    try {
      const { file, private: own, writtenAt } = await shareOne(turn, request, inTime);
      isPrivate ||= own;
      shared.push({
        id: file.id,
        path: request.path,
        name: file.name,
        version: file.version ?? 1,
        ...(file.basedOn ? { basedOn: file.basedOn } : {}),
        size: file.size,
      });
      turn.onShared(file, request.path, writtenAt);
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
      const newest = Math.max(0, ...(await currentFiles(turn.lease.threadId)).map(({ createdAt }) => createdAt.getTime()));
      turn.onRefused(
        {
          path: request.path.slice(0, 300),
          name: clean(request.name ?? request.path.split("/").at(-1)!).slice(0, 180),
          reason,
          at: new Date(newest).toISOString(),
        },
        error instanceof RefusedForBase ? error.content : undefined,
      );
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
