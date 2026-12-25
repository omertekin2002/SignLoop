import { sql } from "@vercel/postgres";
import { cellIdOf, GUEST, RECEIPT_MAX_BYTES } from "@/lib/python-workspace/guest-protocol";
import { readWorkspaceFile, type WorkspaceFile } from "@/lib/python-workspace/files";
import { workspaceMachines } from "@/lib/python-workspace/machine";
import { parseReceipt } from "@/lib/python-workspace/receipt";
import { digestOf } from "@/lib/python-workspace/store";

/**
 * A workspace file's bytes, whole and equal to what its cell's receipt said. Without R2 nothing was
 * kept, so they are read from the machine while it still has the copy it made for that receipt: that of
 * its last two cells. Null when they cannot be had.
 */
export async function fetchWorkspaceFile(file: WorkspaceFile, signal: AbortSignal): Promise<Buffer | null> {
  if (file.stored) return readWorkspaceFile(file.id, signal);
  const { rows } = await sql.query<{ seq: number; machine: string }>(
    `SELECT c.seq, s.name AS machine FROM chat_workspace_files f JOIN chat_python_cells c ON c.id=f.cell_id
     JOIN chat_sandbox_sessions s ON s.id=c.session_id WHERE f.id=$1 AND s.state IN ('ready','busy')`,
    [file.id],
  );
  if (!rows[0]) return null;
  const { seq, machine: name } = rows[0];
  try {
    const machine = await (await workspaceMachines()).attach(name, signal);
    if (typeof machine === "string") return null;
    const cellId = cellIdOf(seq);
    const receipt = await machine.readFile(`${GUEST.receipts}/${cellId}.json`, RECEIPT_MAX_BYTES, signal);
    const copy = (receipt && parseReceipt(receipt, cellId))?.observed.files.find(
      ({ path, sha256 }) => path === file.path && sha256 === file.digest,
    );
    const data = copy ? await machine.readFile(copy.outbox, file.size, signal) : null;
    return data && data.length === file.size && digestOf(data) === file.digest ? data : null;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}
