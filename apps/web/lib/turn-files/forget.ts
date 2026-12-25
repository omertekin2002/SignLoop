import type { VercelPoolClient } from "@vercel/postgres";
import type { TurnCell } from "@/lib/chat-cells";

// After a contract is deleted, only the words a reply showed may still name a file that went with it.
// Everything else a saved reply keeps beside them is taken back here.

type Named = { query?: unknown; tool?: unknown };
type Saved = {
  toolActivity?: Named[];
  turn?: { cells?: TurnCell[]; checks?: { open?: string[] } };
};

/** Tools whose activity is nothing but names of files. */
const NAMING = new Set(["share_files", "create_file", "view_image", "download_to_workspace", "show_visual"]);
const GONE = "a file that has since been deleted";

/** The parts of a saved reply that name one of these files, without them. Null when none does. */
export function withoutNames(saved: Saved, names: readonly string[]): Saved | null {
  const mentions = (text: unknown) => typeof text === "string" && names.some((name) => text.toLowerCase().includes(name));
  const { toolActivity, turn } = saved;
  const next: Saved = {
    ...(Array.isArray(toolActivity)
      ? {
          toolActivity: toolActivity.map((item) =>
            // Its list of names can be cut in the middle of one.
            item.query && ((turn && NAMING.has(String(item.tool))) || mentions(item.query)) ? { ...item, query: "" } : item,
          ),
        }
      : {}),
    ...(turn
      ? {
          turn: {
            ...turn,
            // The cells themselves are deleted. What their row on the reply says of them came from them.
            ...(Array.isArray(turn.cells)
              ? {
                  cells: turn.cells.map(({ label, error: _error, ...cell }) => ({
                    ...cell,
                    ...(label && !mentions(label) ? { label } : {}),
                    displays: [],
                    files: [],
                  })),
                }
              : {}),
            ...(turn.checks?.open ? { checks: { ...turn.checks, open: turn.checks.open.map((item) => (mentions(item) ? GONE : item)) } } : {}),
          },
        }
      : {}),
  };
  return JSON.stringify(next) === JSON.stringify({ ...(toolActivity ? { toolActivity } : {}), ...(turn ? { turn } : {}) }) ? null : next;
}

/**
 * Takes the names back in every chat of the owner that one of the contracts in $2 has reached, from
 * that moment (`since`, an SQL expression about chat `t`). Call it while the files are still there.
 */
export async function forgetNames(client: VercelPoolClient, userId: string, contractIds: readonly string[], since: string) {
  const { rows: chats } = await client.query<{ id: string; since: string; names: string[] }>(
    `WITH reached AS MATERIALIZED (SELECT t.id, ${since} AS since FROM chat_threads t WHERE t.user_id=$1)
     SELECT id, since::text AS since, (SELECT coalesce(jsonb_agg(DISTINCT lower(name)),'[]') FROM (
       SELECT f.filename AS name FROM chat_shared_files s JOIN chat_files f ON f.id=s.id WHERE s.thread_id=reached.id AND s.created_at>=reached.since
       UNION SELECT unnest(ARRAY[w.path, w.display_name, regexp_replace(w.path,'^.*/','')]) FROM chat_workspace_files w
         WHERE w.thread_id=reached.id AND w.origin IN ('sandbox','display','log','download') AND w.created_at>=reached.since) AS found WHERE length(name)>2) AS names
     FROM reached WHERE since IS NOT NULL`,
    [userId, contractIds],
  );
  for (const chat of chats) {
    const { rows } = await client.query<{ id: string; saved: Saved }>(
      `SELECT id, jsonb_strip_nulls(jsonb_build_object('toolActivity',metadata_json->'toolActivity','turn',metadata_json->'turn')) AS saved
       FROM chat_messages WHERE thread_id=$1 AND role='assistant' AND created_at>=$2::timestamptz AND metadata_json ?| array['toolActivity','turn']`,
      [chat.id, chat.since],
    );
    for (const { id, saved } of rows) {
      const next = withoutNames(saved, chat.names);
      if (next) await client.query("UPDATE chat_messages SET metadata_json=metadata_json||$2::jsonb WHERE id=$1", [id, JSON.stringify(next)]);
    }
  }
}
