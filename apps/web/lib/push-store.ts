import { sql } from "@vercel/postgres";
import { runTransaction } from "@/lib/chat-runs/store";
import { NOTICE } from "@/lib/chat-turns/limits";
import type { PushSubscriptionKeys } from "@/lib/push";
import { ensureSchema } from "@/lib/server-db";

// The browsers an owner gets notifications in (push_subscriptions). An endpoint is a credential: it
// is never listed, logged or exported. Notifications are on while there is at least one, and nothing
// else says so: browsers also go when their push service ends them, when another account takes one
// over, or when there are too many. `user_settings.notify` (migration 047) is not used.

/** Turn notifications on in one browser. Repeating it, as when its keys changed, keeps its place. A
 * browser belongs to whoever subscribed it last. False when the account is gone. */
export async function savePushSubscription(
  userId: string,
  { endpoint, keys }: PushSubscriptionKeys,
): Promise<boolean> {
  await ensureSchema();
  return runTransaction(async (db) => {
    // One at a time for an account, or two would each leave room for themselves only. It also fences
    // account deletion, as the share lock of other inserts does.
    const { rowCount } = await db.query(
      "SELECT id FROM application_users WHERE id=$1 FOR NO KEY UPDATE",
      [userId],
    );
    if (!rowCount) return false;
    await db.query(
      `INSERT INTO push_subscriptions(user_id,endpoint,keys) VALUES ($1,$2,$3)
       ON CONFLICT (endpoint) DO UPDATE SET keys=excluded.keys, user_id=excluded.user_id,
         created_at=CASE WHEN push_subscriptions.user_id=excluded.user_id THEN push_subscriptions.created_at
           ELSE excluded.created_at END`,
      [userId, endpoint, JSON.stringify(keys)],
    );
    await db.query(
      `DELETE FROM push_subscriptions WHERE user_id=$1 AND endpoint<>$2 AND id NOT IN (
         SELECT id FROM push_subscriptions WHERE user_id=$1 AND endpoint<>$2
         ORDER BY created_at DESC, id LIMIT ${NOTICE.browsers - 1})`,
      [userId, endpoint],
    );
    // Whether they are on is in the export with the other settings, which need a row.
    await db.query(
      "INSERT INTO user_settings(user_id,updated_at) VALUES ($1,now()) ON CONFLICT (user_id) DO NOTHING",
      [userId],
    );
    return true;
  });
}

/** Turn them off in one browser of this owner. One they do not have is no error. */
export async function removePushSubscription(userId: string, endpoint: string) {
  await ensureSchema();
  await sql.query("DELETE FROM push_subscriptions WHERE user_id=$1 AND endpoint=$2", [
    userId,
    endpoint,
  ]);
}

export async function ownsPushSubscription(userId: string, endpoint: string): Promise<boolean> {
  await ensureSchema();
  const { rowCount } = await sql.query(
    "SELECT 1 FROM push_subscriptions WHERE user_id=$1 AND endpoint=$2",
    [userId, endpoint],
  );
  return Boolean(rowCount);
}
