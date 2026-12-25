import { sql } from "@vercel/postgres";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import type { LiveTurn, TurnSteer } from "@/lib/chat-turn-events";
import {
  cardOf,
  effectOf,
  ownerQuestion,
  type ActionState,
  type StoredGrant,
} from "./approvals";

// What a live turn and its owner have said to each other: added messages, questions, requests and
// their outcomes. It is read from the rows that hold it, never from the event log, so every device
// sees the same state and an answered request is never offered again.

/** For a run `r`. */
export const OWNER_ITEMS_SQL = `jsonb_build_object(
  'consumed', coalesce((r.work_json->>'consumedInbox')::integer, 0), 'steps', r.work_json->'steerSteps',
  'added', (SELECT coalesce(jsonb_agg(jsonb_build_object('seq', i.seq, 'text', i.text, 'refs', i.artifact_refs) ORDER BY i.seq), '[]')
    FROM chat_turn_inbox i WHERE i.run_id=r.id),
  'actions', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'batch', a.batch, 'tool', a.tool, 'state', a.state,
      'input', a.input_json, 'approved', a.approved, 'preview', a.approval_json->'preview',
      'summary', a.receipt_json->'summary', 'result', CASE WHEN a.tool='ask_owner' THEN a.result_json END)
      ORDER BY a.batch, a.ordinal), '[]')
    FROM chat_run_actions a WHERE a.run_id=r.id))`;

export type OwnerItems = Pick<
  LiveTurn,
  "steers" | "questions" | "approvals" | "effects"
>;
export const NO_OWNER_ITEMS: OwnerItems = {
  steers: [],
  questions: [],
  approvals: [],
  effects: [],
};

type Row = {
  consumed: number;
  steps: Record<string, number> | null;
  added: { seq: number; text: string; refs?: ChatFileInfo[] }[];
  actions: {
    id: string;
    batch: number;
    tool: string;
    state: ActionState;
    input: Record<string, unknown>;
    approved: boolean | null;
    preview: StoredGrant["preview"] | null;
    summary: unknown;
    result: unknown;
  }[];
};

export function parseOwnerItems(value: unknown): OwnerItems {
  if (!value) return NO_OWNER_ITEMS;
  const { consumed, steps, added, actions } = value as Row;
  return {
    steers: added.map(({ seq, text, refs }): TurnSteer => {
      const step = steps?.[seq];
      const said = { id: String(seq), text, ...(refs?.length ? { refs } : {}) };
      return seq <= consumed
        ? { ...said, state: "applied", ...(step === undefined ? {} : { step }) }
        : { ...said, state: "received" };
    }),
    questions: actions.flatMap(ownerQuestion),
    // Open until every request of its step has an answer and has been carried out.
    approvals: actions.flatMap((action) =>
      action.state === "proposed" ||
      action.state === "pending" ||
      (action.state === "denied" &&
        actions.some(
          ({ state, batch }) => state === "proposed" && batch === action.batch,
        ))
        ? (cardOf(action) ?? [])
        : [],
    ),
    effects: actions.flatMap((action) => effectOf(action) ?? []),
  };
}

export async function loadOwnerItems(runId: string): Promise<OwnerItems> {
  const { rows } = await sql.query<{ items: unknown }>(
    `SELECT ${OWNER_ITEMS_SQL} AS items FROM chat_runs r WHERE r.id=$1`,
    [runId],
  );
  return parseOwnerItems(rows[0]?.items);
}
