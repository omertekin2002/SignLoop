import type { LiveTurn, TurnEvent } from "@/lib/chat-turn-events";
import { turnHandoffEnabled } from "@/lib/chat-runs/policy";
import { foldLiveTurn } from "./fold";
import { TURN_LIMITS } from "./limits";
import { OWNER_ITEMS_SQL, parseOwnerItems } from "./owner-items";

// The one snapshot a viewer sees of a turn that has not ended. Imports no database code, because
// lib/server-db.ts reads it with the rest of a chat.

// The clock stops while a turn waits, and at the moment a lost host's lease ran out or a host handed
// over: the time until the next host starts is not the turn's.
export const ACTIVE_MS = `greatest(0, ${TURN_LIMITS.activeMs} - extract(epoch FROM (r.deadline_at -
    coalesce(r.frozen_at, r.completed_at, least(clock_timestamp(), r.lease_until), clock_timestamp()))) * 1000)::float8`;

/**
 * One unified turn `r` with the events its checkpoint does not include, as JSON for parseLiveTurn.
 * One statement reads both, so `lastSeq` always matches the folded state. Private replay state
 * (`steps`, `state`) stays in the database.
 */
export const LIVE_TURN_SQL = `jsonb_build_object(
  'id', r.id, 'turnId', r.turn_id, 'userMessageId', r.user_message_id, 'status', r.status,
  'level', r.effort_level, 'segment', r.segment, 'lastSeq', r.event_seq, 'startedAt', r.started_at,
  'activeMs', ${ACTIVE_MS}, 'leaseLive', coalesce(r.lease_until > clock_timestamp(), false),
  'waitReason', r.wait_reason,
  'resumeAt', CASE WHEN r.wait_reason='allowance' AND isfinite(r.next_wake_at) THEN r.next_wake_at END,
  'owner', ${OWNER_ITEMS_SQL},
  'ownerId', (SELECT user_id FROM chat_threads WHERE id=r.thread_id),
  'checkpoint', CASE WHEN jsonb_typeof(r.work_json->'checkpoint')='object'
    THEN (r.work_json->'checkpoint') - 'steps' - 'state' - 'pending' - 'deferred' END,
  'events', (SELECT coalesce(jsonb_agg(e.body || jsonb_build_object('type', e.kind, 'seq', e.seq) ORDER BY e.seq), '[]')
    FROM chat_turn_events e WHERE e.run_id=r.id
      AND e.seq > coalesce((r.work_json#>>'{checkpoint,throughSeq}')::integer, 0)))`;

type LiveTurnRow = Omit<
  Parameters<typeof foldLiveTurn>[0],
  "recovers" | "owner"
> & {
  owner: unknown;
  ownerId: string;
  lastSeq: number;
  events: TurnEvent[];
};

export function parseLiveTurn(value: unknown): LiveTurn {
  const { events, lastSeq, level, owner, ownerId, ...row } =
    value as LiveTurnRow;
  return {
    ...foldLiveTurn(
      {
        ...row,
        level: level ?? "instant",
        owner: parseOwnerItems(owner),
        recovers: turnHandoffEnabled(ownerId),
      },
      events,
    ),
    lastSeq,
  };
}
