import {
  foldTurnEvent,
  type LiveTurn,
  type TurnEvent,
  type TurnEventBody,
} from "@/lib/chat-turn-events";
import type { TurnCheckpoint, TurnRow } from "./types";

// A live turn is its checkpoint plus the events saved after it. The host keeps the same LiveTurn
// while it works and takes each checkpoint from it, so what is saved and what was shown agree.

type FoldedRow = Pick<
  TurnRow,
  | "id"
  | "turnId"
  | "userMessageId"
  | "status"
  | "level"
  | "segment"
  | "startedAt"
  | "activeMs"
  | "leaseLive"
> & { checkpoint: Omit<TurnCheckpoint, "steps" | "state"> | null };

export function turnFromCheckpoint(row: FoldedRow): LiveTurn {
  const saved = row.checkpoint;
  // A turn that should be running but whose host is gone waits for its owner to continue it.
  const abandoned = row.status === "working" && !row.leaseLive;
  return {
    runId: row.id,
    turnId: row.turnId,
    userMessageId: row.userMessageId,
    status: abandoned ? "waiting" : row.status,
    ...(abandoned
      ? { waitReason: "interrupted" as const }
      : row.status === "waiting"
        ? { waitReason: "handoff_off" as const }
        : {}),
    lastSeq: saved?.throughSeq ?? 0,
    segment: row.segment,
    startedAt: new Date(row.startedAt).toISOString(),
    activeMs: row.activeMs,
    level: row.level,
    model: saved?.model ?? "",
    answerText: saved?.answerText ?? "",
    commentary: saved?.commentary ?? [],
    toolActivity: saved?.toolActivity ?? [],
    effortTrail: saved?.effortTrail ?? [],
    plan: saved?.plan ?? null,
    files: saved?.files ?? [],
  };
}

/** `events` are every saved event after the checkpoint, in order, read in the same snapshot. */
export function foldLiveTurn(
  row: FoldedRow,
  events: readonly TurnEvent[],
): LiveTurn {
  const start = turnFromCheckpoint(row);
  const folded = events.reduce(
    (turn, event) => ({ ...foldTurnEvent(turn, event), lastSeq: event.seq }),
    start,
  );
  // The row says how the turn stands now; its status events say how it got there.
  const { waitReason: _folded, ...rest } = folded;
  return {
    ...rest,
    status: start.status,
    ...(start.waitReason ? { waitReason: start.waitReason } : {}),
  };
}

/** Takes a turn back to its checkpoint, or to its start. Followers apply it like any event. */
export function rewindTo(
  checkpoint: Pick<TurnCheckpoint, "step" | "answerText" | "toolActivity"> | null,
): Extract<TurnEventBody, { type: "rewind" }> {
  return {
    type: "rewind",
    step: checkpoint?.step ?? 0,
    answerText: checkpoint?.answerText ?? "",
    activityIds: checkpoint?.toolActivity.map(({ id }) => id) ?? [],
  };
}
