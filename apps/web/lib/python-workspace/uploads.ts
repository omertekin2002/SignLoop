import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { sql } from "@vercel/postgres";
import { savedChatFile, type ChatFileInfo } from "@/lib/chat-files-constants";
import { chatFileName, MAX_CHAT_FILE_TEXT } from "@/lib/chat-files-shared";
import { turnPythonEnabled } from "@/lib/chat-runs/policy";
import { lockThread, runTransaction } from "@/lib/chat-runs/store";
import { clip } from "@/lib/chat-runs/text";
import { openZip, readXml, RefusedFile } from "./archive";
import { reserveSpace } from "./files";
import { FILES } from "./limits";
import { mediaTypeOf, plainText, UNKNOWN_TYPE } from "./media";
import { officeText } from "./sanitize";
import { digestOf, workspaceStore } from "./store";
import { readWorkbook } from "./workbook";

// Attachments for the workspace, up to 32 MB: larger than one request may be, so the page sends them in
// parts through the server, which alone reaches the store. An upload belongs to one saved chat of its
// owner and can be finished once. Until then everything it stored is due for deletion within the hour.
//
// A request that was given up on may still write its part, minutes later. So an intent must outlive
// every write that may be on its way: an upload takes nothing more once its own is due within
// IN_FLIGHT, and its parts stay due for that long after it was finished. No request lives half
// as long.

export class UploadError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 413 | 422 | 507 = 400) {
    super(message);
    this.name = "UploadError";
  }
}
type Owner = { userId: string; threadId: string };
const GONE = "This upload is no longer open. Attach the file again.";

/** Types whose text a reply can also read without Python. */
const ENDINGS = new Set([".csv", ".xlsx", ".json", ".xml", ".pptx", ".zip", ".txt", ".md", ".pdf", ".docx", ".py"]);
const sizeOf = (key: string) => Number(key.split(".").at(-1));
/** The bytes of one part of a file of this size. */
const partSize = (size: number, part: number) => Math.min(FILES.uploadPartBytes, size - part * FILES.uploadPartBytes);
/** Ends with the size it was reserved for, as every object's key does, so it counts against the total. */
const partKey = (id: string, part: number, reserved: number) => `up/${id}/${part}.${partSize(reserved, part)}`;

function requireStore(userId: string) {
  // BLOB_KEY_PREFIX marks a hosted trial, whose objects must all sit in one folder of another store.
  const store = turnPythonEnabled(userId) && !process.env.BLOB_KEY_PREFIX ? workspaceStore() : null;
  if (!store) throw new UploadError("Files for Python cannot be attached here.", 404);
  return store;
}

const parts = (size: number) => Math.ceil(size / FILES.uploadPartBytes);

/** Reserves the space and returns what the page needs to send the parts. */
export async function beginUpload(owner: Owner, name: string, size: number) {
  requireStore(owner.userId);
  if (!ENDINGS.has(extname(name).toLowerCase()))
    throw new UploadError("Attach a CSV, XLSX, JSON, XML, PPTX, ZIP, TXT, Markdown, PDF, DOCX or Python file.");
  if (!Number.isSafeInteger(size) || size < 1 || size > FILES.uploadBytes)
    throw new UploadError("Attach a non-empty file up to 32 MB.", 413);
  const owned = await sql.query("SELECT 1 FROM chat_threads WHERE id=$1 AND user_id=$2", [owner.threadId, owner.userId]);
  if (!owned.rowCount) throw new UploadError("Chat thread not found.", 404);
  const { taken } = await reserveSpace(owner.threadId, [
    // Small ones are kept inline, but their upload is staged like any other.
    { path: `uploads/${randomUUID()}`, size: Math.max(size, FILES.inlineBytes + 1) },
  ], ({ intent }, reserved) => Array.from({ length: parts(reserved) }, (_, part) => partKey(intent, part, reserved)));
  const object = taken[0]?.object;
  if (!object) throw new UploadError("There is no room left for this file. Delete a chat with large files first.", 507);
  return { uploadId: object.intent, partBytes: FILES.uploadPartBytes, parts: parts(size) };
}

/** Longer than any request that may still be writing an object: Vercel ends one after 5 minutes. */
const IN_FLIGHT = "interval '10 minutes'";

/** The open upload, through its owner's own chat. */
async function openUpload({ userId, threadId }: Owner, id: string): Promise<{ key: string }> {
  const { rows } = await sql.query<{ key: string }>(
    `SELECT d.storage_key AS key FROM chat_thread_uploads u JOIN storage_deletions d ON d.id=u.storage_deletion_id
     JOIN chat_threads t ON t.id=u.thread_id
     WHERE u.storage_deletion_id=$1 AND t.id=$2 AND t.user_id=$3 AND d.backend='r2' AND d.lease_token IS NULL
       AND d.attempts=0 AND d.available_at>now()+${IN_FLIGHT}`,
    [id, threadId, userId],
  );
  if (!rows[0]) throw new UploadError(GONE, 409);
  return rows[0];
}

export async function putPart(owner: Owner, id: string, part: number, data: Buffer, signal?: AbortSignal) {
  const store = requireStore(owner.userId);
  const reserved = sizeOf((await openUpload(owner, id)).key);
  // Room for each part, and the intent that deletes it, was saved when the upload began.
  if (!Number.isSafeInteger(part) || part < 0 || part >= parts(reserved) || !data.length || data.length > partSize(reserved, part))
    throw new UploadError("This part of the file is not valid.");
  await store.put(partKey(id, part, reserved), data, signal);
}

/** What a reply can read of the file without Python, and a word about what it cannot. */
export function uploadText(name: string, data: Buffer): { text: string; warning?: string } {
  const ending = extname(name).toLowerCase();
  const PART = "Only the first part of this file is shown as text. Python reads all of it.";
  const limited = (text: string, whole = true) => {
    const clean = text.replaceAll("\0", "").replace(/\p{Surrogate}/gu, "\ufffd");
    return clean.length > MAX_CHAT_FILE_TEXT
      ? { text: clip(clean, MAX_CHAT_FILE_TEXT), warning: PART }
      : { text: clean, ...(whole ? {} : { warning: PART }) };
  };
  switch (ending) {
    case ".xlsx": {
      const sheets = readWorkbook(data);
      return limited(
        sheets
          .map(({ name: sheet, rows, truncated }) =>
            [
              sheet,
              // First, so that it stays when the text itself is cut.
              ...(truncated ? ["[This sheet has more than is shown here: at most its first 2,000 rows and 256 columns.]"] : []),
              ...rows.map((row) => row.join("\t")),
            ].join("\n"),
          )
          .join("\n\n"),
        !sheets.some(({ truncated }) => truncated),
      );
    }
    case ".docx":
    case ".pptx":
      return limited(officeText(data, ending));
    case ".zip":
      return limited(openZip(data).names.join("\n"));
    case ".pdf":
      return { text: "", warning: "This PDF is too large to be shown as text. Python can read it." };
    case ".xml":
      readXml(data);
      break;
  }
  const text = plainText(data);
  if (text === null) throw new RefusedFile("Use a readable UTF-8 file.");
  return limited(text);
}

/** Puts the parts together, checks the file, and makes it one of the chat's. Works once. */
export async function finishUpload(
  owner: Owner,
  id: string,
  about: { name: string; size: number },
  signal?: AbortSignal,
): Promise<ChatFileInfo> {
  const store = requireStore(owner.userId);
  const { key } = await openUpload(owner, id);
  const { size } = about;
  const name = chatFileName(about.name);
  if (!Number.isSafeInteger(size) || size < 1 || size > FILES.uploadBytes) throw new UploadError("Attach a non-empty file up to 32 MB.", 413);
  const reserved = sizeOf(key);
  if (size > reserved) throw new UploadError(GONE, 409);
  const pieces: Buffer[] = [];
  for (let part = 0; part < parts(size); part += 1) {
    const piece = await store.get(partKey(id, part, reserved), signal);
    if (!piece) throw new UploadError("A part of the file is missing. Attach it again.", 409);
    pieces.push(piece);
  }
  const data = Buffer.concat(pieces);
  const mediaType = mediaTypeOf(name, data);
  if (data.length !== size || mediaType === UNKNOWN_TYPE || !ENDINGS.has(extname(name).toLowerCase()))
    throw new UploadError("The file does not match its type, or did not arrive whole.", 422);
  let read: ReturnType<typeof uploadText>;
  try {
    read = uploadText(name, data);
  } catch (error) {
    throw new UploadError(error instanceof RefusedFile ? error.message : "This file cannot be opened.", 422);
  }
  const inline = size <= FILES.inlineBytes;
  // From here on nobody else can finish it. Another request would write the same object, perhaps after
  // the file was saved with these bytes, or was deleted again.
  const claim = randomUUID();
  if (!inline) {
    const claimed = await sql.query(
      `UPDATE storage_deletions SET lease_token=$2,lease_until=available_at
       WHERE id=$1 AND lease_token IS NULL AND attempts=0 AND available_at>now()+${IN_FLIGHT}`,
      [id, claim],
    );
    if (!claimed.rowCount) throw new UploadError(GONE, 409);
    await store.put(key, data, signal);
  }
  const fileId = randomUUID();
  const digest = digestOf(data);
  await runTransaction(async (db) => {
    await lockThread(db, owner);
    const { rows } = await db.query<{ count: number }>(
      // Files that replies made have a limit of their own (lib/turn-files/limits.ts).
      "SELECT count(*)::integer AS count FROM chat_files f WHERE thread_id=$1 AND NOT EXISTS (SELECT 1 FROM chat_shared_files s WHERE s.id=f.id)",
      [owner.threadId],
    );
    if (rows[0]!.count >= 100) throw new UploadError("This chat has reached its 100-file limit. Start a new chat.", 409);
    // The binding goes with its intent, so the same upload cannot be finished twice.
    const consumed = await db.query(
      inline
        ? "DELETE FROM chat_thread_uploads WHERE storage_deletion_id=$1 RETURNING storage_deletion_id"
        : "DELETE FROM storage_deletions WHERE id=$1 AND lease_token=$2 RETURNING id",
      inline ? [id] : [id, claim],
    );
    if (!consumed.rowCount) throw new UploadError(GONE, 409);
    if (!inline)
      await db.query(
        "INSERT INTO chat_file_objects(version_id,thread_id,storage_key,size_bytes,digest,backend) VALUES ($1,$2,$3,$4,$5,'r2')",
        [fileId, owner.threadId, key, size, digest],
      );
    // Text of a document may not be empty when its bytes are inline.
    await db.query(
      `INSERT INTO chat_files(id,thread_id,filename,media_type,file_data,text_content,warning,object_size,object_digest)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [fileId, owner.threadId, name, mediaType, inline ? data : null, read.text || (inline ? " " : ""), read.warning ?? null, inline ? null : size, inline ? null : digest],
    );
    await db.query(`UPDATE storage_deletions SET available_at=now()+${IN_FLIGHT} WHERE backend='r2' AND storage_key LIKE $1 AND lease_token IS NULL`, [`up/${id}/%`]);
  });
  return savedChatFile({ id: fileId, name, mediaType, size, ...(read.warning ? { warning: read.warning } : {}) }, owner.threadId);
}
