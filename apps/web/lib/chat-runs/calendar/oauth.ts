// Google OAuth for the Calendar pilot. Only these fixed endpoints are called,
// redirects are refused, every call is bounded and none is retried here.
// Upstream bodies, tokens, codes and identities are never logged or rethrown.
import type { CalendarCredentials } from "./credential";

export const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
export const GOOGLE_USERINFO =
  "https://openidconnect.googleapis.com/v1/userinfo";
export const GOOGLE_REVOKE = "https://oauth2.googleapis.com/revoke";

export const FREEBUSY_SCOPE =
  "https://www.googleapis.com/auth/calendar.freebusy";
export const EVENTS_OWNED_SCOPE =
  "https://www.googleapis.com/auth/calendar.events.owned";
/** Google reports the `email` scope under this name as well. */
const EMAIL_SCOPE_ALIAS = "https://www.googleapis.com/auth/userinfo.email";

const CALL_TIMEOUT_MS = 8_000;
const MAX_TOKEN_LENGTH = 4096;

export type CalendarAccessCode =
  | "unavailable"
  | "disconnected"
  | "revoked"
  | "identity"
  | "scope"
  | "upstream";

/** Fail-closed error with a generic message; `code` says why without detail. */
export class CalendarAccessError extends Error {
  constructor(readonly code: CalendarAccessCode) {
    super("Google Calendar access is unavailable.");
    this.name = "CalendarAccessError";
  }
}

/** Least privilege: availability only, plus owned-event writes for an explicit send opt-in. */
export function requestedScopes(send: boolean) {
  return [
    "openid",
    "email",
    FREEBUSY_SCOPE,
    ...(send ? [EVENTS_OWNED_SCOPE] : []),
  ];
}

/** The normalized scope when Google granted exactly the requested set, else null.
 * A missing scope (granular consent) or any additional one is refused. */
export function grantedScope(raw: unknown, send: boolean): string | null {
  if (typeof raw !== "string" || !raw || raw.length > 1024) return null;
  const granted = new Set<string>();
  for (const part of raw.split(" ")) {
    if (part) granted.add(part === EMAIL_SCOPE_ALIAS ? "email" : part);
  }
  const wanted = requestedScopes(send);
  if (granted.size !== wanted.length || !wanted.every((s) => granted.has(s)))
    return null;
  return [...wanted].sort().join(" ");
}

export function authorizationUrl(
  credentials: CalendarCredentials,
  state: string,
  challenge: string,
  send: boolean,
) {
  const url = new URL(GOOGLE_AUTHORIZE);
  url.search = new URLSearchParams({
    client_id: credentials.clientId,
    redirect_uri: credentials.redirectUri,
    response_type: "code",
    scope: requestedScopes(send).join(" "),
    access_type: "offline",
    // Consent each time so Google issues a refresh token for this grant.
    prompt: "select_account consent",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.href;
}

type Reply = { status: number; body: Record<string, unknown> | null };

async function readBounded(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => {});
    throw new CalendarAccessError("upstream");
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new CalendarAccessError("upstream");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One bounded request to a fixed Google endpoint. Network failures, aborts,
 * redirects and oversized bodies all become an `upstream` error. */
async function call(
  url: string,
  init: {
    form?: Record<string, string>;
    bearer?: string;
    limit: number;
    signal?: AbortSignal;
    /** Counts each request made, for a task's fetch budget. */
    onRequest?: () => void;
  },
): Promise<Reply> {
  const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeout])
    : timeout;
  try {
    init.onRequest?.();
    const response = await fetch(url, {
      method: init.form ? "POST" : "GET",
      headers: {
        Accept: "application/json",
        ...(init.form
          ? { "Content-Type": "application/x-www-form-urlencoded" }
          : {}),
        ...(init.bearer ? { Authorization: "Bearer " + init.bearer } : {}),
      },
      body: init.form ? new URLSearchParams(init.form).toString() : undefined,
      redirect: "error",
      cache: "no-store",
      signal,
    });
    const text = await readBounded(response, init.limit);
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return {
      status: response.status,
      body:
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : null,
    };
  } catch {
    throw new CalendarAccessError("upstream");
  }
}

const opaqueToken = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= MAX_TOKEN_LENGTH &&
  /^[\x21-\x7e]+$/.test(value);

const lifetime = (value: unknown) =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 60 &&
  value <= 86_400
    ? value
    : null;

const bearer = (value: unknown) =>
  typeof value === "string" && value.toLowerCase() === "bearer";

/** Claims of an ID token received directly from Google's token endpoint over
 * TLS with the client secret, which Google documents as not needing a
 * signature check. Issuer, audience and expiry are still enforced. */
export function idTokenSubject(
  token: unknown,
  clientId: string,
  nowSeconds = Date.now() / 1000,
): string | null {
  if (typeof token !== "string" || token.length > 8192) return null;
  const parts = token.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || !payload) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!claims || typeof claims !== "object" || Array.isArray(claims))
    return null;
  const { iss, aud, sub, exp, azp } = claims as Record<string, unknown>;
  if (iss !== "https://accounts.google.com" && iss !== "accounts.google.com")
    return null;
  if (aud !== clientId || (azp !== undefined && azp !== clientId)) return null;
  if (typeof exp !== "number" || exp < nowSeconds - 60) return null;
  return validSubject(sub) ? sub : null;
}

const validSubject = (value: unknown): value is string =>
  typeof value === "string" && /^[\x21-\x7e]{1,255}$/.test(value);

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

export type CodeGrant = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
  subject: string;
};

/** Exchanges a one-use authorization code with its PKCE verifier. When Google
 * issued tokens that fail validation, `issued` holds one so it can be revoked,
 * and `subject` the account they belong to when a valid ID token names it. */
export async function exchangeCode(
  credentials: CalendarCredentials,
  code: string,
  verifier: string,
  send: boolean,
  signal?: AbortSignal,
): Promise<
  | { grant: CodeGrant }
  | { grant: null; issued: string | null; subject: string | null }
> {
  const reply = await call(GOOGLE_TOKEN, {
    form: {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      redirect_uri: credentials.redirectUri,
    },
    limit: 32 * 1024,
    signal,
  });
  const body = reply.body ?? {};
  const refresh = opaqueToken(body.refresh_token) ? body.refresh_token : null;
  const access = opaqueToken(body.access_token) ? body.access_token : null;
  const issued = refresh ?? access;
  const subject = idTokenSubject(body.id_token, credentials.clientId);
  if (reply.status !== 200 || !refresh || !access || !bearer(body.token_type))
    return { grant: null, issued, subject };
  const expiresIn = lifetime(body.expires_in);
  const scope = grantedScope(body.scope, send);
  if (!expiresIn || !scope || !subject)
    return { grant: null, issued, subject };
  return {
    grant: {
      accessToken: access,
      refreshToken: refresh,
      expiresIn,
      scope,
      subject,
    },
  };
}

export type RefreshedAccess = {
  accessToken: string;
  expiresIn: number;
  scope: string;
  /** Present only when Google rotated the refresh token. */
  refreshToken: string | null;
};

/** `revoked` only for Google's permanent `invalid_grant`; anything else is
 * treated as temporary (or a configuration problem) and leaves the grant. */
export async function refreshAccess(
  credentials: CalendarCredentials,
  refreshToken: string,
  send: boolean,
  signal?: AbortSignal,
  onRequest?: () => void,
): Promise<RefreshedAccess> {
  const reply = await call(GOOGLE_TOKEN, {
    form: {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
    },
    limit: 32 * 1024,
    signal,
    onRequest,
  });
  const body = reply.body ?? {};
  if (reply.status === 400 || reply.status === 401) {
    if (body.error === "invalid_grant")
      throw new CalendarAccessError("revoked");
    throw new CalendarAccessError("unavailable");
  }
  if (reply.status !== 200) throw new CalendarAccessError("upstream");
  const accessToken = body.access_token;
  const rotated = body.refresh_token;
  const expiresIn = lifetime(body.expires_in);
  if (!opaqueToken(accessToken) || !bearer(body.token_type) || !expiresIn)
    throw new CalendarAccessError("upstream");
  const scope = grantedScope(body.scope, send);
  if (!scope) throw new CalendarAccessError("scope");
  if (rotated !== undefined && !opaqueToken(rotated))
    throw new CalendarAccessError("upstream");
  return {
    accessToken,
    expiresIn,
    scope,
    refreshToken: rotated ?? null,
  };
}

export type GoogleIdentity = { subject: string; email: string };

/** The account behind an access token, read live from Google. Only a verified
 * email is accepted. `unauthorized` means Google refused the token. */
export async function fetchIdentity(
  accessToken: string,
  signal?: AbortSignal,
  onRequest?: () => void,
): Promise<GoogleIdentity | "unauthorized"> {
  const reply = await call(GOOGLE_USERINFO, {
    bearer: accessToken,
    limit: 16 * 1024,
    signal,
    onRequest,
  });
  if (reply.status === 401) return "unauthorized";
  if (reply.status !== 200 || !reply.body)
    throw new CalendarAccessError("upstream");
  const { sub, email, email_verified: verified } = reply.body;
  if (
    !validSubject(sub) ||
    typeof email !== "string" ||
    email.length > 320 ||
    !EMAIL.test(email) ||
    (verified !== true && verified !== "true")
  )
    throw new CalendarAccessError("identity");
  return { subject: sub, email: email.toLowerCase() };
}

/** Best-effort, single bounded attempt. Never throws. A token Google already
 * considers invalid has nothing left to revoke, so it counts as revoked. */
export async function revokeToken(token: string, signal?: AbortSignal) {
  try {
    const reply = await call(GOOGLE_REVOKE, {
      form: { token },
      limit: 4 * 1024,
      signal,
    });
    return (
      reply.status === 200 ||
      (reply.status === 400 && reply.body?.error === "invalid_token")
    );
  } catch {
    return false;
  }
}
