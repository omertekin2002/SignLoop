// What the workspace suites share: a live turn to run cells under, with the fake machine and a store in
// memory. Import after test-database.ts. Tests only.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, vi } from "vitest";
import type { CellEvent } from "../chat-cells";
import { db } from "../chat-runs/test-database";
import { acceptTurn } from "../chat-turns/accept";
import { stopTurn } from "../chat-turns/commands";
import { turnOwner } from "../chat-turns/test-host";
import type { TurnLease, TurnOwner } from "../chat-turns/types";
import { admissionLimits } from "../inference-policy";
import { runCell, type CellRequest } from "./cell";
import { fakeControl, resetFake } from "./fake";
import { fakeObjects } from "./store";

export { fakeControl, fakeObjects };

export const python = (code: string, more: Partial<CellRequest> = {}): CellRequest => ({
  code,
  timeoutSeconds: 5,
  attach: [],
  restart: false,
  ...more,
});

export type LiveTurn = { owner: TurnOwner; lease: TurnLease };

/** `real` leaves the stand-in out: the live suite starts machines of the service. */
export function workspaceSuite({ real = false } = {}) {
  const owners: TurnOwner[] = [];
  beforeEach(() => {
    vi.stubEnv("SIGNLOOP_SANDBOX_FAKE", real ? "" : "local");
    vi.stubEnv("SIGNLOOP_SANDBOX_FAKE_STORE", "");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("POSTGRES_URL", "postgresql://localhost/signloop_test");
    resetFake();
    fakeObjects.clear();
    if (real) return;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const { userId } of owners.splice(0)) await forget(userId);
    // Every machine this test asked for, whoever's it was: a later sweep takes only a few at a time.
    await db().query("DELETE FROM chat_sandbox_cleanup WHERE name=ANY($1::text[])", [
      [...new Set(fakeControl.log.map(({ name }) => name))],
    ]);
    await db().query("DELETE FROM chat_monthly_usage");
    vi.restoreAllMocks();
  });
  const owner = async () => {
    const created = await turnOwner();
    owners.push(created);
    return created;
  };
  return {
    owner,
    async turn(of?: TurnOwner): Promise<LiveTurn> {
      const who = of ?? (await owner());
      const accepted = await acceptTurn(who, randomUUID(), { text: "Question", fileIds: [], level: "auto" });
      if (accepted.kind !== "accepted") throw new Error(accepted.kind);
      return { owner: who, lease: accepted.lease };
    },
  };
}

async function forget(userId: string) {
  const { principal } = admissionLimits(userId);
  await db().query(
    "DELETE FROM chat_sandbox_cleanup WHERE thread_id IN (SELECT id FROM chat_threads WHERE user_id=$1)",
    [userId],
  );
  await db().query("DELETE FROM chat_threads WHERE user_id=$1", [userId]);
  await db().query("DELETE FROM contracts WHERE user_id=$1", [userId]);
  await db().query("DELETE FROM chat_admissions WHERE principal=$1", [principal]);
  await db().query("DELETE FROM chat_request_budgets WHERE bucket=ANY($1::text[])", [
    [principal, `cells:${principal}`, `workspaces:${principal}`],
  ]);
  await db().query("DELETE FROM storage_deletions WHERE backend='r2'");
}

/** Another reply of the same chat, once this one has ended. */
export const endTurn = ({ owner, lease }: LiveTurn) => stopTurn(owner.userId, lease.id, randomUUID());

/** One host's calls: it remembers which cells it was given. */
export function hostOf(turn: LiveTurn) {
  const claimed = new Set<string>();
  const events: CellEvent[] = [];
  return {
    events,
    async run(request: CellRequest | string, more: { step?: number; signal?: AbortSignal; isPrivate?: boolean; deadlineAt?: number; callId?: string; occurrence?: number } = {}) {
      const answer = await runCell(typeof request === "string" ? python(request) : request, {
        lease: turn.lease,
        callId: more.callId ?? "call_" + randomUUID(),
        step: more.step ?? 1,
        signal: more.signal ?? new AbortController().signal,
        deadlineAt: more.deadlineAt ?? Date.now() + 250_000,
        isPrivate: more.isPrivate ?? false,
        claimed,
        occurrence: more.occurrence,
        emit: (event) => events.push(event),
      });
      return { ...answer, result: answer.result as unknown as Record<string, never> & { [key: string]: unknown } };
    },
  };
}

/** The turn's next host, after its last one was lost without a word. */
export async function nextHost(turn: LiveTurn): Promise<LiveTurn> {
  const { rows } = await db().query<{ generation: number }>(
    `UPDATE chat_runs SET lease_generation=lease_generation+1,lease_until=clock_timestamp()+interval '2 minutes'
     WHERE id=$1 RETURNING lease_generation AS generation`,
    [turn.lease.id],
  );
  return { ...turn, lease: { ...turn.lease, generation: rows[0]!.generation } };
}

export const sessionsOf = async (threadId: string) =>
  (
    await db().query<{ id: string; name: string; state: string; generation: number; kernel_epoch: number; stop_reason: string | null; private: boolean }>(
      "SELECT * FROM chat_sandbox_sessions WHERE thread_id=$1 ORDER BY generation",
      [threadId],
    )
  ).rows;
export const cellsOf = async (threadId: string) =>
  (
    await db().query<{ id: string; seq: number; status: string; code: string; stdout: string | null; elapsed_ms: number }>(
      "SELECT * FROM chat_python_cells WHERE thread_id=$1 ORDER BY seq",
      [threadId],
    )
  ).rows;
export const filesOf = async (threadId: string) =>
  (
    await db().query<{ id: string; path: string; revision: number; origin: string; deleted: boolean; private: boolean; sync_state: string; inline_data: Buffer | null; object_id: string | null; display_ok: boolean; media_type: string; display_name: string }>(
      "SELECT * FROM chat_workspace_files WHERE thread_id=$1 ORDER BY path, revision",
      [threadId],
    )
  ).rows;
/** How often a machine ran a program, or was created or removed. */
export const ran = (command: string) => fakeControl.log.filter((item) => item.command === command).length;
