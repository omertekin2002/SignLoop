import { sql } from "@vercel/postgres";
import type { FilePreview } from "@/lib/chat-previews";
import { loadChatBytes, type FileBytes } from "@/lib/chat-file-storage";
import { ensureSchema } from "@/lib/server-db";
import { RefusedFile } from "@/lib/python-workspace/archive";
import { sanitizeFile } from "@/lib/python-workspace/sanitize";
import { workspaceImage } from "@/lib/python-workspace/image";
import { PREVIEWS } from "./limits";
import { readerFor } from "./read-preview";
import { drawPdf, type RenderRefusal } from "./render";

// Previews of one version of a file, for the owner of its chat only: ownership is checked before the
// cache is read, so the same bytes in two accounts are two files with a preview each. A version never
// changes, so its preview is kept (chat_artifact_previews) until the file or its chat is deleted, or 30
// days have passed.

type Owner = { userId: string; threadId: string };
type Version = FileBytes & { id: string; name: string };

/** A version of a file that a reply made or changed, its owner's own first version included. Any other
 * upload has no preview here, whatever the switches say. */
async function ownedVersion({ userId, threadId }: Owner, id: string): Promise<Version | null> {
  await ensureSchema();
  const { rows } = await sql.query<Version>(
    `SELECT f.id, f.filename AS name, f.file_data AS data, f.size_bytes AS size, f.digest,
       o.storage_key AS "storageKey", o.backend
     FROM chat_files f JOIN chat_threads t ON t.id=f.thread_id
     LEFT JOIN chat_file_objects o ON o.version_id=f.id AND o.thread_id=t.id
     WHERE f.id=$1 AND t.id=$2 AND t.user_id=$3 AND EXISTS (SELECT 1 FROM chat_files v JOIN chat_shared_files s ON s.id=v.id
       WHERE v.thread_id=t.id AND v.file_id=f.file_id)`,
    [id, threadId, userId],
  );
  return rows[0] ?? null;
}

async function cached(version: Version, renderer: string, kind: string): Promise<Buffer | null> {
  const { rows } = await sql.query<{ payload: Buffer }>(
    `SELECT payload FROM chat_artifact_previews WHERE version_id=$1 AND renderer_version=$2 AND kind=$3`,
    [version.id, renderer, kind],
  );
  return rows[0]?.payload ?? null;
}

/** False when the file was deleted while it was being read: then nothing is kept, and nothing shown. */
async function keep({ id }: Version, renderer: string, parts: Record<string, Buffer>): Promise<boolean> {
  try {
    await sql.query(
      `INSERT INTO chat_artifact_previews(version_id,renderer_version,kind,payload)
       SELECT $1,$2,k.key,decode(k.value,'base64') FROM jsonb_each_text($3::jsonb) AS k
       ON CONFLICT DO NOTHING`,
      [id, renderer, JSON.stringify(Object.fromEntries(Object.entries(parts).map(([kind, data]) => [kind, data.toString("base64")])))],
    );
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "23503") return false;
    throw error;
  }
}

const pdfRenderer = () => `pdf-1-${workspaceImage().manifestSha256.slice(0, 16)}`;
const none = (reason: string): FilePreview => ({ kind: "none", reason });
const REFUSALS: Record<RenderRefusal, string> = {
  resting: "PDF previews are resting until next month. Download the file to read it.",
  busy: "Other previews are being made. Try again in a minute, or download the file.",
  daily: "Today's PDF previews are used up. Download the file to read it.",
  failed: "The pages could not be drawn. Download the file to read it.",
};

/** Null when there is no such file for this owner. */
export async function previewOf(owner: Owner, id: string, signal: AbortSignal): Promise<FilePreview | null> {
  const version = await ownedVersion(owner, id);
  if (!version) return null;
  const reader = readerFor(version.name);
  if (!reader) return none("This type of file has no preview, because it could hold code. Download it only if you trust it.");
  const renderer = reader === "pdf" ? pdfRenderer() : reader === "image" ? "" : reader.renderer;
  if (renderer) {
    const saved = await cached(version, renderer, "preview");
    if (saved) return JSON.parse(saved.toString("utf8")) as FilePreview;
  }
  const data = await loadChatBytes(version, signal);
  if (!data) return none("The saved file is damaged or missing.");
  const checked = await sanitizeFile(version.name, data);
  if (!checked.ok) return none("This file did not pass its check, so it is not opened here.");
  if (reader === "image") return { kind: "image" };
  if (reader === "pdf") {
    const drawn = await drawPdf(owner, data, signal);
    if ("refused" in drawn) return none(REFUSALS[drawn.refused]);
    const preview: FilePreview = { kind: "pages", shown: drawn.pages.length, total: drawn.total };
    const parts = Object.fromEntries(drawn.pages.map((page, n) => [`page-${n + 1}`, page]));
    return (await keep(version, renderer, { ...parts, preview: Buffer.from(JSON.stringify(preview)) })) ? preview : null;
  }
  let preview: FilePreview;
  try {
    preview = reader.read(data, version.name);
  } catch (error) {
    if (!(error instanceof RefusedFile)) throw error;
    return none("This file cannot be shown here. Download it to read it.");
  }
  const payload = Buffer.from(JSON.stringify(preview));
  if (payload.length > PREVIEWS.bytes) return none("This file is too large to show here. Download it to read it.");
  return (await keep(version, renderer, { preview: payload })) ? preview : null;
}

/** One drawn page, or the picture itself. */
export async function previewPage(owner: Owner, id: string, page: number, signal: AbortSignal): Promise<{ data: Buffer; mediaType: string } | null> {
  const version = await ownedVersion(owner, id);
  const reader = version && readerFor(version.name);
  if (reader === "pdf") {
    const data = await cached(version!, pdfRenderer(), `page-${page}`);
    return data && { data, mediaType: data[0] === 0xff ? "image/jpeg" : "image/png" };
  }
  if (reader !== "image" || page !== 1) return null;
  const data = await loadChatBytes(version!, signal);
  const checked = data && (await sanitizeFile(version!.name, data));
  return checked && checked.ok && checked.mediaType.startsWith("image/") ? { data: data!, mediaType: checked.mediaType } : null;
}

/** With every sweep. */
export async function prunePreviews(): Promise<void> {
  await sql.query("DELETE FROM chat_artifact_previews WHERE created_at<clock_timestamp()-$1::integer*interval '1 day'", [PREVIEWS.keepDays]);
}
