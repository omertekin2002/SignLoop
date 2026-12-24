import { sql } from "@vercel/postgres";
import { setTimeout as sleep } from "node:timers/promises";
import { cellIdOf, GUEST, interruptLineSchema } from "./guest-protocol";
import { lastLine, workspaceMachines, type WorkspaceMachine } from "./machine";

/**
 * Asks root's program to stop a cell. The cell may not have begun yet, because its files are still
 * being put in place, so this asks again until `signal` ends it. False when nothing was stopped.
 */
export async function askToStop(
  machine: WorkspaceMachine,
  cell: { seq: number; epoch: number },
  signal: AbortSignal,
): Promise<boolean> {
  while (!signal.aborted) {
    try {
      const { tail } = await machine.run(GUEST.interrupt, [cellIdOf(cell.seq), String(cell.epoch)], {
        timeoutMs: 8_000,
        signal,
      });
      const line = interruptLineSchema.safeParse(lastLine(tail));
      if (line.success && (line.data.ok || line.data.reason === "no_receipt")) return line.data.ok;
      await sleep(300, undefined, { signal });
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Stops one running cell at its owner's word. Only root's program can reach the interpreter, so this
 * asks the machine itself and changes no row: the host that waits for the cell gets its receipt a
 * moment later and goes on with the reply. False when no such cell could be stopped.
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
  if (!cell) return false;
  const signal = AbortSignal.timeout(10_000);
  const machine = await (await workspaceMachines()).attach(cell.name, signal).catch(() => "unknown" as const);
  return typeof machine === "string" ? false : askToStop(machine, cell, signal);
}
