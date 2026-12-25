import { sql } from "@vercel/postgres";
import { loadSteps } from "./bodies";
import { loadTurnContext, type TurnSettings } from "./context";
import { turnFromCheckpoint } from "./fold";
import { CLAIM_EVENTS } from "./lease";
import { loadOwnerItems } from "./owner-items";
import type { LiveTurn } from "@/lib/chat-turn-events";
import type { WorkspaceContract } from "@/lib/python-workspace/contracts";
import type { TurnLease, TurnRow, TurnWork } from "./types";

/** A turn a new host has just taken over, with the row as it was before. */
export type ClaimedTurn = { lease: TurnLease; row: TurnRow; work: TurnWork };

/** What a host keeps for itself, before it has learned anything. */
export const newSession = (inbox: number) => ({
  inbox,
  heard: 0,
  notes: [] as string[],
  sending: [],
  inFlight: null,
  declined: new Set<string>(),
  redirected: new Set<string>(),
  protected: new Map<string, WorkspaceContract>(),
});

async function declinedOperations(runId: string): Promise<Set<string>> {
  const { rows } = await sql.query<{ digest: string }>(
    "SELECT digest FROM chat_run_actions WHERE run_id=$1 AND state='denied'",
    [runId],
  );
  return new Set(rows.map(({ digest }) => digest));
}

/** What a viewer sees of it from here on. */
export async function claimedTurnView({
  lease,
  row,
  work,
}: ClaimedTurn): Promise<LiveTurn> {
  return {
    ...turnFromCheckpoint({
      ...row,
      status: "working",
      leaseLive: true,
      segment: lease.segment,
      checkpoint: work.checkpoint,
      owner: await loadOwnerItems(row.id),
    }),
    lastSeq: row.lastSeq + CLAIM_EVENTS,
  };
}

/** What runTurnHost needs to go on with it. */
export async function claimedTurnWork(
  claimed: ClaimedTurn,
  readSettings: () => Promise<TurnSettings>,
) {
  const { lease, row, work } = claimed;
  return {
    session: {
      lease,
      work,
      turn: await claimedTurnView(claimed),
      saved: await loadSteps(row.id, work.checkpoint?.steps ?? []),
      ...newSession(row.inboxSeq),
      declined: await declinedOperations(row.id),
    },
    request: row.input,
    loadContext: async () =>
      loadTurnContext(
        lease,
        row,
        work.setup ? { setup: work.setup } : { settings: await readSettings() },
      ),
  };
}
