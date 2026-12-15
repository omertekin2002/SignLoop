// Per-owner Google Calendar connection: consent, encrypted storage, refresh and
// revocation. Lock order everywhere: owner row, then the pending state, then the
// connection row. No function here logs, and no token, code, state, verifier or
// Google subject is returned to a browser.
import { randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { chatToolApprovalSecret } from "@/lib/chat-engine-config";
import { ensureSchema } from "@/lib/server-db";
import { isUuid } from "@/lib/utils";
import { taskCalendarEnabled, taskCalendarSendEnabled } from "../policy";
import type { CalendarAccount } from "./types";
import {
  calendarCredentials,
  calendarEmail,
  calendarEncryptionKey,
  digest,
  openSecret,
  pkceChallenge,
  randomToken,
  sameDigest,
  sealSecret,
  subjectDigest,
  TOKEN_PATTERN,
  tokenBinding,
  verifierBinding,
  type CalendarCredentials,
} from "./credential";
import {
  authorizationUrl,
  CalendarAccessError,
  exchangeCode,
  fetchIdentity,
  refreshAccess,
  revokeToken,
  type GoogleIdentity,
  type RefreshedAccess,
} from "./oauth";

export { CalendarAccessError, type CalendarAccessCode } from "./oauth";

/** How long a started consent may take before its callback is refused. */
const STATE_LIFETIME = "10 minutes";
/** How long a callback may spend talking to Google after claiming its state. */
const EXCHANGE_WINDOW = "2 minutes";
/** A stored access token is reused only while it has this much life left. */
const REFRESH_MARGIN = "3 minutes";
/** Store expiries a little early to absorb network delay and clock skew. */
const EXPIRY_SKEW_SECONDS = 60;

/** All four GOOGLE_CALENDAR_* variables are present and well formed. */
export function calendarConfigured(): boolean {
  return calendarCredentials() !== null;
}

/** An invitation could be approved and sent: the send switches are on and
 * approvals can be signed. Consent asks for the send scope only when this holds. */
export const allowsInvitations = (userId: string) =>
  taskCalendarSendEnabled(userId) && !!chatToolApprovalSecret();

function connectAllowed(userId: string, send: boolean) {
  return taskCalendarEnabled(userId) && (!send || allowsInvitations(userId));
}

/** Returned from a transaction body to roll back and answer `value` instead. */
class Rollback {
  constructor(readonly value: unknown) {}
}

async function transaction<T>(
  operation: (db: VercelPoolClient) => Promise<T | Rollback>,
): Promise<T> {
  await ensureSchema();
  const db = await sql.connect();
  try {
    await db.query("BEGIN");
    const result = await operation(db);
    if (result instanceof Rollback) {
      await db.query("ROLLBACK");
      return result.value as T;
    }
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

async function lockOwner(db: VercelPoolClient, userId: string) {
  const owner = await db.query(
    "SELECT 1 FROM application_users WHERE id = $1 FOR SHARE",
    [userId],
  );
  return (owner.rowCount ?? 0) > 0;
}

type AccountRow = { id: string; email: string; send: boolean };
const ACCOUNT_COLUMNS = "id, email, can_send AS send";
const toAccount = (row: AccountRow | undefined): CalendarAccount | null =>
  row ? { id: row.id, email: row.email, send: row.send } : null;

/** The owner's current connection, whatever the feature switches say, so an
 * owner can always see and remove it. With `db`, the row is share-locked inside
 * the caller's transaction, which must already hold the owner row. */
export async function calendarAccount(
  userId: string,
  db?: VercelPoolClient,
): Promise<CalendarAccount | null> {
  if (db) {
    const { rows } = await db.query<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM calendar_connections WHERE user_id = $1 FOR SHARE`,
      [userId],
    );
    return toAccount(rows[0]);
  }
  await ensureSchema();
  const { rows } = await sql.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM calendar_connections WHERE user_id = $1`,
    [userId],
  );
  return toAccount(rows[0]);
}

export type CalendarStart =
  | { ok: true; url: string; nonce: string }
  | { ok: false; reason: "unavailable" | "connected" | "missing" };

/** Records one pending consent (replacing any earlier one) and returns Google's
 * consent URL and the browser nonce for the caller to set as a cookie. An owner
 * who is already connected must disconnect first. */
export async function startCalendarConnection(
  userId: string,
  send: boolean,
): Promise<CalendarStart> {
  const credentials = calendarCredentials();
  if (!credentials || !connectAllowed(userId, send))
    return { ok: false, reason: "unavailable" };
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const stateDigest = digest(state);
  const sealed = sealSecret(
    credentials.key,
    verifier,
    verifierBinding(userId, stateDigest, send),
  );
  const outcome = await transaction<"ok" | "connected" | "missing">(
    async (db) => {
      if (!(await lockOwner(db, userId))) return new Rollback("missing");
      await db.query(
        `INSERT INTO calendar_oauth_states
           (user_id, state_digest, nonce_digest, verifier, can_send, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, now(), now() + interval '${STATE_LIFETIME}')
         ON CONFLICT (user_id) DO UPDATE SET
           state_digest = EXCLUDED.state_digest, nonce_digest = EXCLUDED.nonce_digest,
           verifier = EXCLUDED.verifier, can_send = EXCLUDED.can_send,
           created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at,
           consumed_at = NULL`,
        [userId, stateDigest, digest(nonce), sealed, send],
      );
      const connected = await db.query(
        "SELECT 1 FROM calendar_connections WHERE user_id = $1 FOR SHARE",
        [userId],
      );
      return connected.rowCount ? new Rollback("connected") : "ok";
    },
  );
  if (outcome !== "ok") return { ok: false, reason: outcome };
  return {
    ok: true,
    url: authorizationUrl(credentials, state, pkceChallenge(verifier), send),
    nonce,
  };
}

/** Why a callback did or did not connect. A fixed set, safe to log. */
export type CalendarCallbackReason =
  | "connected"
  | "invalid"
  | "unknown"
  | "replayed"
  | "nonce"
  | "expired"
  | "denied"
  | "unavailable"
  | "disabled"
  | "corrupt"
  | "exchange"
  | "identity"
  | "superseded"
  | "deleted"
  | "exists"
  /** Another owner's connection holds this Google account. */
  | "in_use";

export type CalendarCallback = {
  userId: string;
  state: string | null;
  code: string | null;
  /** Google redirected back with an `error` instead of a code. */
  error: boolean;
  nonce: string | null;
};

const validCode = (code: string) =>
  code.length <= 2048 && /^[\x21-\x7e]+$/.test(code);

type StateRow = {
  nonce: Buffer;
  verifier: Buffer;
  send: boolean;
  consumed: boolean;
  live: boolean;
};

async function burnState(userId: string, stateDigest: Buffer) {
  await sql
    .query(
      "DELETE FROM calendar_oauth_states WHERE user_id = $1 AND state_digest = $2",
      [userId, stateDigest],
    )
    .catch(() => {});
}

/** Revokes a token Google issued that was not stored, unless a stored
 * connection, this owner's or another's, holds the same Google account
 * (`subject` digest): Google revokes per account, so that connection would lose
 * its access too. When that can't be checked, nothing is revoked. Without a
 * subject the account is unknown and the token is revoked. */
async function revokeUnstored(token: string, subject: Buffer | null) {
  if (subject) {
    const held = await sql
      .query("SELECT 1 FROM calendar_connections WHERE subject_digest = $1", [
        subject,
      ])
      .then(
        (result) => (result.rowCount ?? 0) > 0,
        () => true,
      );
    if (held) return;
  }
  await revokeToken(token);
}

/** Completes a consent for the signed-in owner. The state is claimed once,
 * before Google is called, and the connection is stored only if that claim is
 * still in place afterwards, so a disconnect, account deletion, restart or
 * racing callback in between leaves nothing behind. A Google account that
 * another owner connected is refused (`in_use`). Tokens Google issued but that
 * are not stored are revoked, unless a stored connection holds the same Google
 * account, whose access that would also revoke. Throws a database error from
 * the final store, after revoking the grant if it was certainly not stored. */
export async function completeCalendarConnection(
  input: CalendarCallback,
  signal?: AbortSignal,
): Promise<CalendarCallbackReason> {
  if (!input.state || !TOKEN_PATTERN.test(input.state)) return "invalid";
  const { userId } = input;
  const stateDigest = digest(input.state);
  const credentials = calendarCredentials();

  const claim = await transaction<
    CalendarCallbackReason | { verifier: string; send: boolean }
  >(async (db) => {
    if (!(await lockOwner(db, userId))) return "deleted";
    const { rows } = await db.query<StateRow>(
      `SELECT nonce_digest AS nonce, verifier, can_send AS send,
              consumed_at IS NOT NULL AS consumed, expires_at > clock_timestamp() AS live
       FROM calendar_oauth_states WHERE user_id = $1 AND state_digest = $2 FOR UPDATE`,
      [userId, stateDigest],
    );
    const row = rows[0];
    if (!row) return "unknown";
    // A second delivery of the same redirect must not disturb the first.
    if (row.consumed) return "replayed";
    const verifier = credentials
      ? openSecret(
          credentials.key,
          row.verifier,
          verifierBinding(userId, stateDigest, row.send),
        )
      : null;
    const failure: CalendarCallbackReason | null =
      !input.nonce ||
      !TOKEN_PATTERN.test(input.nonce) ||
      !sameDigest(digest(input.nonce), row.nonce)
        ? "nonce"
        : !row.live
          ? "expired"
          : input.error
            ? "denied"
            : !input.code || !validCode(input.code)
              ? "invalid"
              : !credentials
                ? "unavailable"
                : !connectAllowed(userId, row.send)
                  ? "disabled"
                  : !verifier
                    ? "corrupt"
                    : null;
    if (failure || !verifier) {
      await db.query(
        "DELETE FROM calendar_oauth_states WHERE user_id = $1 AND state_digest = $2",
        [userId, stateDigest],
      );
      return failure ?? "corrupt";
    }
    await db.query(
      `UPDATE calendar_oauth_states SET consumed_at = clock_timestamp()
       WHERE user_id = $1 AND state_digest = $2`,
      [userId, stateDigest],
    );
    return { verifier, send: row.send };
  });
  if (typeof claim === "string") return claim;
  if (!credentials || !input.code) return "invalid";
  const { send } = claim;

  const exchanged = await exchangeCode(
    credentials,
    input.code,
    claim.verifier,
    send,
    signal,
  ).catch(() => ({ grant: null, issued: null, subject: null }));
  if (exchanged.grant === null) {
    await burnState(userId, stateDigest);
    if (exchanged.issued)
      await revokeUnstored(
        exchanged.issued,
        exchanged.subject
          ? subjectDigest(credentials.key, exchanged.subject)
          : null,
      );
    return "exchange";
  }
  const grant = exchanged.grant;
  const subject = subjectDigest(credentials.key, grant.subject);
  const identity: GoogleIdentity | "unauthorized" | null = await fetchIdentity(
    grant.accessToken,
    signal,
  ).catch(() => null);
  if (
    !identity ||
    identity === "unauthorized" ||
    identity.subject !== grant.subject ||
    // The Calendar adapter refuses any other organizer address.
    !calendarEmail(identity.email)
  ) {
    await burnState(userId, stateDigest);
    await revokeUnstored(grant.refreshToken, subject);
    return "identity";
  }

  const connectionId = randomUUID();
  const binding = {
    userId,
    connectionId,
    subjectDigest: subject,
    email: identity.email,
    scope: grant.scope,
    send,
  };
  let outcome: CalendarCallbackReason | "duplicate";
  try {
    outcome = await transaction<CalendarCallbackReason | "duplicate">(
      async (db) => {
        if (!(await lockOwner(db, userId))) return "deleted";
        const { rows } = await db.query<{ send: boolean; fresh: boolean }>(
          `DELETE FROM calendar_oauth_states
           WHERE user_id = $1 AND state_digest = $2 AND consumed_at IS NOT NULL
           RETURNING can_send AS send,
                     consumed_at > clock_timestamp() - interval '${EXCHANGE_WINDOW}' AS fresh`,
          [userId, stateDigest],
        );
        const state = rows[0];
        if (!state || state.send !== send) return "superseded";
        if (!state.fresh) return "expired";
        if (!connectAllowed(userId, send)) return "disabled";
        // Any conflict inserts nothing: on the owner, or on the Google account,
        // which one connection holds at most. An insert of that account still in
        // flight is waited for, so a race between two owners stores one of them.
        const inserted = await db.query(
          `INSERT INTO calendar_connections
             (user_id, id, email, can_send, subject_digest, scope, refresh_token,
              access_token, access_expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp() + make_interval(secs => $9))
           ON CONFLICT DO NOTHING`,
          [
            userId,
            connectionId,
            identity.email,
            send,
            subject,
            grant.scope,
            sealSecret(
              credentials.key,
              grant.refreshToken,
              tokenBinding("refresh", binding),
            ),
            sealSecret(
              credentials.key,
              grant.accessToken,
              tokenBinding("access", binding),
            ),
            grant.expiresIn - EXPIRY_SKEW_SECONDS,
          ],
        );
        if (inserted.rowCount) return "connected";
        const { rows: holders } = await db.query<{
          own: boolean;
          same: boolean;
        }>(
          `SELECT user_id = $1 AS own, subject_digest = $2 AS same
           FROM calendar_connections WHERE user_id = $1 OR subject_digest = $2`,
          [userId, subject],
        );
        if (holders.some((row) => !row.own)) return "in_use";
        // Otherwise only reachable through a start that raced this callback's last step.
        return holders.some((row) => row.same) ? "duplicate" : "exists";
      },
    );
  } catch (error) {
    // A lost acknowledgement can hide a commit that took effect, so the grant
    // goes only when its connection is certainly absent.
    const absent = await sql
      .query(
        "SELECT 1 FROM calendar_connections WHERE user_id = $1 AND id = $2",
        [userId, connectionId],
      )
      .then(
        (result) => !result.rowCount,
        () => false,
      );
    if (absent) {
      await burnState(userId, stateDigest);
      await revokeUnstored(grant.refreshToken, subject);
    }
    throw error;
  }
  if (outcome === "connected") return outcome;
  // A stored connection for this Google account, another owner's or this
  // owner's, shares one grant with these tokens: revoking them would revoke it.
  if (outcome === "in_use") return outcome;
  if (outcome === "duplicate") return "exists";
  await revokeUnstored(grant.refreshToken, subject);
  return outcome;
}

type ConnectionRow = {
  email: string;
  send: boolean;
  subject: Buffer;
  scope: string;
  refresh: Buffer;
  access: Buffer | null;
  fresh: boolean;
  version: number;
};

type Binding = Parameters<typeof tokenBinding>[1];

async function invalidate(
  userId: string,
  connectionId: string,
  version: number,
) {
  // Only the grant that failed: a newer refresh or connection stays.
  await sql
    .query(
      "DELETE FROM calendar_connections WHERE user_id = $1 AND id = $2 AND token_version = $3",
      [userId, connectionId, version],
    )
    .catch(() => {});
}

async function refreshConnection(
  credentials: CalendarCredentials,
  connectionId: string,
  row: ConnectionRow,
  binding: Binding,
  signal: AbortSignal,
  onRequest?: () => void,
) {
  const refreshToken = openSecret(
    credentials.key,
    row.refresh,
    tokenBinding("refresh", binding),
  );
  if (!refreshToken) throw new CalendarAccessError("unavailable");
  let next: RefreshedAccess;
  try {
    next = await refreshAccess(credentials, refreshToken, row.send, signal, onRequest);
  } catch (error) {
    if (error instanceof CalendarAccessError && error.code === "revoked")
      await invalidate(binding.userId, connectionId, row.version);
    throw error;
  }
  if (next.scope !== row.scope) throw new CalendarAccessError("scope");
  // Compare and swap: a concurrent refresh that already stored its token wins.
  const saved = await sql.query(
    `UPDATE calendar_connections SET
       access_token = $4,
       access_expires_at = clock_timestamp() + make_interval(secs => $5),
       refresh_token = coalesce($6, refresh_token),
       token_version = token_version + 1,
       updated_at = clock_timestamp()
     WHERE user_id = $1 AND id = $2 AND token_version = $3`,
    [
      binding.userId,
      connectionId,
      row.version,
      sealSecret(
        credentials.key,
        next.accessToken,
        tokenBinding("access", binding),
      ),
      next.expiresIn - EXPIRY_SKEW_SECONDS,
      next.refreshToken
        ? sealSecret(
            credentials.key,
            next.refreshToken,
            tokenBinding("refresh", binding),
          )
        : null,
    ],
  );
  if (!saved.rowCount) {
    // Lost the swap. The token Google just issued is as good as the winner's,
    // but only while this exact connection still exists.
    const still = await sql.query(
      "SELECT 1 FROM calendar_connections WHERE user_id = $1 AND id = $2",
      [binding.userId, connectionId],
    );
    if (!still.rowCount) throw new CalendarAccessError("disconnected");
  }
  return next.accessToken;
}

/**
 * A short-lived Google bearer token for exactly this connection, for server
 * use only. It refreshes when the stored token is near expiry and checks the
 * live Google identity (stable subject and verified email) on every call. It
 * does not check the feature switches; callers do that before starting work.
 * Throws `CalendarAccessError`, the signal's abort reason, or a database error.
 */
export async function calendarAccess(
  userId: string,
  account: CalendarAccount,
  signal: AbortSignal,
  /** Counts each Google request made, for a task's fetch budget. */
  onRequest?: () => void,
): Promise<string> {
  signal.throwIfAborted();
  const credentials = calendarCredentials();
  if (!credentials) throw new CalendarAccessError("unavailable");
  if (!isUuid(account.id)) throw new CalendarAccessError("disconnected");
  const connectionId = account.id.toLowerCase();
  await ensureSchema();
  const { rows } = await sql.query<ConnectionRow>(
    `SELECT email, can_send AS send, subject_digest AS subject, scope,
            refresh_token AS refresh, access_token AS access, token_version AS version,
            coalesce(access_expires_at > clock_timestamp() + interval '${REFRESH_MARGIN}', false) AS fresh
     FROM calendar_connections WHERE user_id = $1 AND id = $2`,
    [userId, connectionId],
  );
  const row = rows[0];
  if (!row || row.email !== account.email || row.send !== account.send)
    throw new CalendarAccessError("disconnected");
  const binding: Binding = {
    userId,
    connectionId,
    subjectDigest: row.subject,
    email: row.email,
    scope: row.scope,
    send: row.send,
  };
  const verified = async (token: string) => {
    const identity = await fetchIdentity(token, signal, onRequest);
    if (identity === "unauthorized") return false;
    if (
      !sameDigest(
        subjectDigest(credentials.key, identity.subject),
        row.subject,
      ) ||
      identity.email !== row.email
    )
      throw new CalendarAccessError("identity");
    return true;
  };
  try {
    const cached = row.fresh
      ? openSecret(credentials.key, row.access, tokenBinding("access", binding))
      : null;
    // A stored token Google no longer accepts gets one refresh, never more.
    if (cached && (await verified(cached))) return cached;
    const token = await refreshConnection(
      credentials,
      connectionId,
      row,
      binding,
      signal,
      onRequest,
    );
    if (!(await verified(token))) throw new CalendarAccessError("upstream");
    return token;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  }
}

type RemovedRow = {
  id: string;
  email: string;
  send: boolean;
  subject: Buffer;
  scope: string;
  refresh: Buffer;
};

async function removeConnection(db: VercelPoolClient, userId: string) {
  // States first, then the connection: the order a callback stores in.
  await db.query("DELETE FROM calendar_oauth_states WHERE user_id = $1", [
    userId,
  ]);
  const { rows } = await db.query<RemovedRow>(
    `DELETE FROM calendar_connections WHERE user_id = $1
     RETURNING id, email, can_send AS send, subject_digest AS subject, scope,
               refresh_token AS refresh`,
    [userId],
  );
  const row = rows[0];
  let token: string | null = null;
  try {
    // Removal never depends on configuration; only the remote revocation does.
    const key = row ? calendarEncryptionKey() : null;
    token =
      row && key
        ? openSecret(
            key,
            row.refresh,
            tokenBinding("refresh", {
              userId,
              connectionId: row.id,
              subjectDigest: row.subject,
              email: row.email,
              scope: row.scope,
              send: row.send,
            }),
          )
        : null;
  } catch {
    token = null;
  }
  let revoked: Promise<boolean> | undefined;
  return {
    id: row?.id ?? null,
    /** Bounded, single attempt, never throws; repeated calls share one result. */
    revoke: () =>
      (revoked ??= token ? revokeToken(token) : Promise.resolve(false)),
  };
}

/**
 * Deletes the owner's connection and any pending consent inside the caller's
 * transaction, which must already hold the owner's application_users row.
 * Works without configuration or with an unusable key. Returns a bounded,
 * best-effort Google revocation to run only after COMMIT and release; it
 * resolves true when Google confirmed the grant is gone.
 */
export async function removeCalendarConnection(
  db: VercelPoolClient,
  userId: string,
): Promise<() => Promise<boolean>> {
  return (await removeConnection(db, userId)).revoke;
}

/** Disconnects the given connection regardless of feature switches. Returns
 * null when it is not the owner's current connection. Local removal commits
 * before Google is asked to revoke, so a remote failure still disconnects. */
export async function disconnectCalendar(
  userId: string,
  connectionId: string,
): Promise<{ revoked: boolean } | null> {
  const removed = await transaction<Awaited<
    ReturnType<typeof removeConnection>
  > | null>(async (db) => {
    if (!(await lockOwner(db, userId))) return new Rollback(null);
    const result = await removeConnection(db, userId);
    return result.id === connectionId ? result : new Rollback(null);
  });
  if (!removed) return null;
  return { revoked: await removed.revoke() };
}
