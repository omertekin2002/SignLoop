import {
  foldTurnEvent,
  type LiveTurn,
  type TurnEvent,
  type TurnEventBody,
} from "@/lib/chat-turn-events";
import type { OwnerItems } from "./owner-items";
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
> & {
  waitReason?: TurnRow["waitReason"];
  resumeAt?: string | null;
  /** Background work is on, so a turn between two hosts goes on by itself. */
  recovers?: boolean;
  checkpoint: Omit<TurnCheckpoint, "steps" | "state"> | null;
  /** Absent for a turn that has just been accepted. */
  owner?: OwnerItems;
};

export function turnFromCheckpoint(row: FoldedRow): LiveTurn {
  const saved = row.checkpoint;
  // A turn that should be running but whose host is gone waits for its owner to continue it.
  const abandoned =
    row.status === "working" && !row.leaseLive && !row.recovers;
  return {
    runId: row.id,
    turnId: row.turnId,
    userMessageId: row.userMessageId,
    status: abandoned ? "waiting" : row.status,
    ...(abandoned
      ? { waitReason: "interrupted" as const }
      : row.status === "waiting"
        ? {
            waitReason: row.waitReason ?? ("handoff_off" as const),
            ...(row.resumeAt
              ? { resumeAt: new Date(row.resumeAt).toISOString() }
              : {}),
          }
        : {}),
    lastSeq: saved?.throughSeq ?? 0,
    segment: row.segment,
    startedAt: new Date(row.startedAt).toISOString(),
    activeMs: row.activeMs,
    // The row keeps the level the turn began with.
    level: saved?.effortTrail.at(-1)?.level ?? row.level,
    model: saved?.model ?? "",
    answerText: saved?.answerText ?? "",
    commentary: saved?.commentary ?? [],
    toolActivity: saved?.toolActivity ?? [],
    effortTrail: saved?.effortTrail ?? [],
    plan: saved?.plan ?? null,
    files: saved?.files ?? [],
    ...(saved?.visuals?.length ? { visuals: saved.visuals } : {}),
    ...(saved?.cells?.length ? { cells: saved.cells } : {}),
    ...(saved?.workspace ? { workspace: saved.workspace } : {}),
    steers: row.owner?.steers ?? [],
    questions: row.owner?.questions ?? [],
    approvals: row.owner?.approvals ?? [],
    effects: row.owner?.effects ?? [],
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
  const { waitReason: _folded, resumeAt: _then, ...rest } = folded;
  return {
    ...rest,
    // The rows are newer than any event about them.
    approvals: start.approvals,
    effects: start.effects,
    status: start.status,
    ...(start.waitReason ? { waitReason: start.waitReason } : {}),
    ...(start.resumeAt ? { resumeAt: start.resumeAt } : {}),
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
