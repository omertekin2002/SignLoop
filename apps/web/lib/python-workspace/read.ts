import { sql } from "@vercel/postgres";
import type { CellDetail, CellStatus } from "@/lib/chat-cells";
import { ensureSchema } from "@/lib/server-db";
import type { StoredDisplay } from "./receipt";

/** One cell with its code and output, only through its owner's own chat. */
export async function cellForOwner(
  owner: { userId: string; threadId: string },
  id: string,
): Promise<CellDetail | null> {
  await ensureSchema();
  const { rows } = await sql.query<{
    id: string;
    cell: number;
    code: string;
    status: CellStatus;
    stdout: string | null;
    stderr: string | null;
    result: string | null;
    error: { detail?: string } | null;
    displays: StoredDisplay[] | null;
  }>(
    `SELECT c.id, c.seq AS cell, c.code, c.status, c.stdout, c.stderr, c.result_text AS result, c.error_json AS error,
       c.displays_json AS displays
     FROM chat_python_cells c JOIN chat_threads t ON t.id=c.thread_id WHERE c.id=$1 AND t.id=$2 AND t.user_id=$3`,
    [id, owner.threadId, owner.userId],
  );
  const row = rows[0];
  if (!row) return null;
  const { displays, error, stdout, stderr, ...cell } = row;
  return {
    ...cell,
    stdout: stdout ?? "",
    stderr: stderr ?? "",
    error: error?.detail ?? null,
    tables: (displays ?? []).flatMap(({ kind, id: table, preview }) =>
      kind === "table" && preview ? [{ id: table, ...preview }] : [],
    ),
  };
}
