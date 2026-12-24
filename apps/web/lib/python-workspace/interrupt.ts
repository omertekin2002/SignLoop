import { sql } from "@vercel/postgres";
import { cellIdOf, GUEST } from "./guest-protocol";
import { workspaceMachines } from "./machine";

/**
 * Stops one running cell at its owner's word. Only root's program can reach the interpreter, so this
 * asks the machine itself and changes no row: the host that waits for the cell gets its receipt a
 * moment later and goes on with the reply. The number of the interpreter's process keeps a late press
 * from stopping the next one. False when no such cell runs any more.
 */
export async function interruptCell(
  owner: { userId: string; threadId: string },
  runId: string,
  callId: string,
): Promise<boolean> {
  const { rows } = await sql.query<{ name: string; epoch: number; seq: number }>(
    `SELECT s.name, s.kernel_epoch AS epoch, c.seq FROM chat_python_cells c JOIN chat_sandbox_sessions s ON s.id=c.session_id
     JOIN chat_threads t ON t.id=c.thread_id
     WHERE t.id=$1 AND t.user_id=$2 AND c.run_id=$3 AND c.tool_call_id=$4 AND c.status='running' AND s.state='busy'`,
    [owner.threadId, owner.userId, runId, callId],
  );
  const cell = rows[0];
  const machines = cell ? await workspaceMachines() : null;
  if (!cell || !machines) return false;
  const signal = AbortSignal.timeout(8_000);
  const machine = await machines.attach(cell.name, signal).catch(() => "unknown" as const);
  if (typeof machine === "string") return false;
  await machine.run(GUEST.interrupt, [cellIdOf(cell.seq), String(cell.epoch)], { timeoutMs: 5_000, signal });
  return true;
}
