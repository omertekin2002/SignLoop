import { sql } from "@vercel/postgres";
import { ensureSchema } from "@/lib/server-db";
import { VISUAL_LIMITS, type VisualPage } from "@/lib/chat-visuals";
import { turnVisualsEnabled } from "@/lib/chat-runs/policy";
import { VISUAL_ERRORS } from "./tool";

// The pages of visuals. They are written with the step that made them (chat-turns/lease.ts), never changed,
// and deleted with their chat or with a contract that had reached it (purgeVisuals in server-db.ts).

type Chat = { userId: string; threadId: string };

/** Why the chat can hold no more of them, or null. `reply`: with this one; `unsaved`: not in the chat yet. */
export async function visualMayAdd({ userId, threadId }: Chat, reply: number, unsaved: number): Promise<string | null> {
  if (!turnVisualsEnabled(userId)) return VISUAL_ERRORS.off;
  if (reply > VISUAL_LIMITS.perReply) return VISUAL_ERRORS.reply;
  const { rows } = await sql.query<{ n: number }>("SELECT count(*)::integer AS n FROM chat_visuals WHERE thread_id=$1", [threadId]);
  return rows[0]!.n + unsaved > VISUAL_LIMITS.perChat ? VISUAL_ERRORS.chat : null;
}

/** One of the chat's pages by the short name an answer uses. */
export async function visualPage({ userId, threadId }: Chat, ref: string) {
  const { rows } = await sql.query<Omit<VisualPage, "chart">>(
    `SELECT v.title, v.description, v.html FROM chat_visuals v JOIN chat_threads t ON t.id=v.thread_id
     WHERE t.id=$1 AND t.user_id=$2 AND left(v.id::text,8)=$3 ORDER BY v.created_at DESC LIMIT 1`,
    [threadId, userId, ref.slice("visual:".length)],
  );
  return rows[0] ?? null;
}

export async function getVisualForUser(userId: string, threadId: string, id: string): Promise<VisualPage | null> {
  await ensureSchema();
  const { rows } = await sql.query<VisualPage>(
    `SELECT v.title, v.description, v.html, v.chart FROM chat_visuals v JOIN chat_threads t ON t.id=v.thread_id
     WHERE v.id=$1 AND t.id=$2 AND t.user_id=$3`,
    [id, threadId, userId],
  );
  return rows[0] ?? null;
}
