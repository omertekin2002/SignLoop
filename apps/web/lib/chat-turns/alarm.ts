import { turnHandoffEnabled } from "@/lib/chat-runs/policy";
import { TURN_LEASE } from "./limits";

// The optional alarm (apps/turn-alarm): a Cloudflare Worker that wakes the dispatch route when a
// turn may have lost its host. It learns an opaque run id and a time, nothing else. Without it, pages
// that watch a turn and the hourly sweep do the same, only later.

const MIN_SECRET_LENGTH = 32;
const TIMEOUT_MS = 3_000;

/** The secret both directions use: the app to set an alarm, the alarm to call the app. */
export function alarmSecret(): string | null {
  const secret = process.env.CHAT_TASK_ALARM_SECRET ?? "";
  return secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

function alarmUrl(id: string): URL | null {
  const base = process.env.CHAT_TASK_ALARM_URL;
  if (!base || !URL.canParse(base)) return null;
  const url = new URL(`/runs/${id}`, base);
  // The secret travels with the request.
  return url.protocol === "https:" || url.hostname === "127.0.0.1" ? url : null;
}

/**
 * Ask to be called about this turn once its present host must have been lost. The call answers with
 * the next time to look (nextTurnWake), so renewals and waits need no request of their own. Never
 * throws: a turn does not depend on it.
 */
export async function armRecovery({
  id,
  userId,
}: {
  id: string;
  userId: string;
}): Promise<void> {
  if (!turnHandoffEnabled(userId)) return;
  const secret = alarmSecret();
  const url = alarmUrl(id);
  if (!secret || !url) return;
  const at = Date.now() + (TURN_LEASE.seconds + TURN_LEASE.graceSeconds) * 1000;
  try {
    const response = await fetch(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ at }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) console.error("Turn alarm refused", { status: response.status });
  } catch {
    console.error("Turn alarm unavailable");
  }
}
