import { sql, type VercelPoolClient } from "@vercel/postgres";
import type { TurnCell } from "@/lib/chat-cells";
import { parseChatFileInfos, type ChatFileInfo } from "@/lib/chat-files-constants";
import type { TurnWork } from "./types";
import { readActions, type TurnAction } from "./approvals";

// A reply can go on from an earlier one ("Keep working", "Think longer"). What its owner asked for and
// chose then still holds, and so does what the earlier replies delivered or were refused.

type Db = Pick<VercelPoolClient, "query">;

/** `line`: the turn $1 and those it goes on from. `back` counts from it. */
const LINE = `RECURSIVE line AS (
  SELECT id, thread_id, input_json, assistant_message_id, 0 AS back FROM chat_runs WHERE id=$1
  UNION ALL SELECT r.id, r.thread_id, r.input_json, r.assistant_message_id, line.back+1 FROM line
    JOIN chat_runs r ON r.id::text=line.input_json->>'continues' AND r.thread_id=line.thread_id AND line.back<100)`;

/** The turn's id, then those of the turns it goes on from, newest first. */
export async function runsInLine(db: Db, runId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(`WITH ${LINE} SELECT id::text AS id FROM line ORDER BY back`, [runId]);
  return rows.map(({ id }) => id);
}

/** The versions its owner last chose in this turn, by file: a later message about a file replaces what
 * an earlier one chose of it. A turn that goes on from another begins with that one's (accept.ts). */
export async function currentChoices(db: Db, runId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `WITH picks AS (
       SELECT 0 AS n, v->>'id' AS id FROM chat_runs r, jsonb_array_elements(coalesce(r.input_json->'refs','[]')) AS v WHERE r.id=$1
       UNION ALL SELECT i.seq, v->>'id' FROM chat_turn_inbox i, jsonb_array_elements(i.artifact_refs) AS v WHERE i.run_id=$1),
     placed AS (SELECT p.id, p.n, max(p.n) OVER (PARTITION BY f.file_id) AS last FROM picks p JOIN chat_files f ON f.id::text=p.id)
     SELECT id, max(n) AS n FROM placed WHERE n=last GROUP BY id ORDER BY n, id`,
    [runId],
  );
  return rows.map(({ id }) => id);
}

/** Files the turn this one goes on from was refused, which stay refused. */
export async function refusedBefore(db: Db, runId: string): Promise<Pick<TurnWork, "refusedContent">> {
  const { rows } = await db.query<{ work: TurnWork }>("SELECT work_json AS work FROM chat_runs WHERE id=$1", [runId]);
  const { refusedContent, consumedInbox } = rows[0]?.work ?? { consumedInbox: 0 };
  // The new turn has no added messages yet: what was still owed at the end is owed from its start.
  return refusedContent?.length
    ? { refusedContent: refusedContent.map((item) => ({ ...item, inbox: item.inbox === consumedInbox ? 0 : -1 })) }
    : {};
}

/** What happened in the turns before this one of its line, oldest first. */
export type Earlier = {
  runs: string[];
  requests: string[];
  actions: TurnAction[];
  /** Files on their replies. One whose reply ended without a check says so (`check`). */
  files: (ChatFileInfo & { family: string })[];
  /** Python cells they ran. */
  cells: number;
  charts: number;
};
export const NOTHING_EARLIER: Earlier = { runs: [], requests: [], actions: [], files: [], cells: 0, charts: 0 };

export async function earlierInLine(runId: string): Promise<Earlier> {
  const { rows } = await sql.query<{
    id: string;
    text: string;
    added: string[];
    files: unknown;
    cells: Pick<TurnCell, "displays">[] | null;
    picture: boolean;
  }>(
    `WITH ${LINE} SELECT line.id::text AS id, line.input_json->>'text' AS text, m.metadata_json->'files' AS files,
       CASE WHEN jsonb_typeof(m.metadata_json#>'{turn,cells}')='array' THEN m.metadata_json#>'{turn,cells}' END AS cells,
       coalesce(m.content LIKE '%![Generated image](%',false) AS picture,
       (SELECT coalesce(jsonb_agg(i.text ORDER BY i.seq),'[]') FROM chat_turn_inbox i WHERE i.run_id=line.id) AS added
     FROM line LEFT JOIN chat_messages m ON m.id=line.assistant_message_id WHERE line.back>0 ORDER BY line.back DESC`,
    [runId],
  );
  const files = rows.flatMap((row) => parseChatFileInfos(row.files));
  const { rows: families } = files.length
    ? await sql.query<{ id: string; family: string }>("SELECT id::text AS id, file_id::text AS family FROM chat_files WHERE id=ANY($1::uuid[])", [
        files.map(({ id }) => id),
      ])
    : { rows: [] };
  const familyOf = new Map(families.map(({ id, family }) => [id, family]));
  return {
    runs: rows.map(({ id }) => id),
    requests: rows.flatMap(({ text, added }) => [text, ...added]),
    actions: (await Promise.all(rows.map(({ id }) => readActions(sql, id)))).flat(),
    // One that has been deleted since delivers nothing.
    files: files.flatMap((file) => (familyOf.has(file.id) ? [{ ...file, family: familyOf.get(file.id)! }] : [])),
    cells: rows.reduce((sum, { cells }) => sum + (cells?.length ?? 0), 0),
    charts: rows.reduce(
      (sum, { cells, picture }) =>
        sum + (picture ? 1 : 0) + (cells ?? []).flatMap(({ displays = [] }) => displays.filter(({ kind }) => kind === "image")).length,
      0,
    ),
  };
}
