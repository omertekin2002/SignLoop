import { loadSteps } from "./bodies";
import { loadTurnContext, type TurnSettings } from "./context";
import { turnFromCheckpoint } from "./fold";
import { CLAIM_EVENTS } from "./lease";
import type { LiveTurn } from "@/lib/chat-turn-events";
import type { TurnLease, TurnRow, TurnWork } from "./types";

/** A turn a new host has just taken over, with the row as it was before. */
export type ClaimedTurn = { lease: TurnLease; row: TurnRow; work: TurnWork };

/** What a viewer sees of it from here on. */
export function claimedTurnView({ lease, row, work }: ClaimedTurn): LiveTurn {
  return {
    ...turnFromCheckpoint({
      ...row,
      status: "working",
      leaseLive: true,
      segment: lease.segment,
      checkpoint: work.checkpoint,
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
      turn: claimedTurnView(claimed),
      saved: await loadSteps(row.id, work.checkpoint?.steps ?? []),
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
