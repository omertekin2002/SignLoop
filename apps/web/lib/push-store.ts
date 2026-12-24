import { sql } from "@vercel/postgres";
import { runTransaction } from "@/lib/chat-runs/store";
import { NOTICE } from "@/lib/chat-turns/limits";
import type { PushSubscriptionKeys } from "@/lib/push";
import { ensureSchema } from "@/lib/server-db";

// The browsers an owner gets notifications in (push_subscriptions). An endpoint is a credential: it
// is never listed, logged or exported. `user_settings.notify` is on while there is at least one.

/** Turn notifications on in one browser. Repeating it, as when its keys changed, keeps its place. A
 * browser belongs to whoever subscribed it last. False when the account is gone. */
export async function savePushSubscription(
  userId: string,
  { endpoint, keys }: PushSubscriptionKeys,
): Promise<boolean> {
  await ensureSchema();
  return runTransaction(async (db) => {
    const { rowCount } = await db.query(
      "SELECT id FROM application_users WHERE id=$1 FOR SHARE",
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
    await db.query(
      `INSERT INTO user_settings(user_id,notify,updated_at) VALUES ($1,'push',now())
       ON CONFLICT (user_id) DO UPDATE SET notify='push', updated_at=now()`,
      [userId],
    );
    return true;
  });
}

const OFF_WITHOUT_BROWSERS = `UPDATE user_settings SET notify='off', updated_at=now()
  WHERE user_id=$1 AND notify='push' AND NOT EXISTS (SELECT 1 FROM push_subscriptions WHERE user_id=$1)`;

/** Turn them off in one browser of this owner. One they do not have is no error. */
export async function removePushSubscription(userId: string, endpoint: string) {
  await ensureSchema();
  await runTransaction(async (db) => {
    await db.query("DELETE FROM push_subscriptions WHERE user_id=$1 AND endpoint=$2", [
      userId,
      endpoint,
    ]);
    await db.query(OFF_WITHOUT_BROWSERS, [userId]);
  });
}

/** Whether anything would be sent to this owner at all. */
export async function hasPushSubscription(userId: string): Promise<boolean> {
  await ensureSchema();
  const { rowCount } = await sql.query(
    `SELECT 1 FROM push_subscriptions s JOIN user_settings u ON u.user_id=s.user_id
     WHERE s.user_id=$1 AND u.notify='push' LIMIT 1`,
    [userId],
  );
  return Boolean(rowCount);
}
