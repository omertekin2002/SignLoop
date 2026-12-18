// Google Calendar connections against a disposable PostgreSQL database and a
// synthetic Google. No real client, account, credential or provider is used.
import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { VercelPoolClient } from "@vercel/postgres";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DELETE as disconnectRoute,
  GET as statusRoute,
  POST as connectRoute,
} from "@/app/api/calendar/route";
import { GET as callbackRoute } from "@/app/api/calendar/callback/route";
import {
  CalendarAccessError,
  calendarAccess,
  calendarAccount,
  removeCalendarConnection,
} from "./calendar/connection";
import { subjectDigest } from "./calendar/credential";
import type { CalendarAccount } from "./calendar/types";

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth }));

const ORIGIN = "https://app.example.test";
const REDIRECT = ORIGIN + "/api/calendar/callback";
const CONNECTED = ORIGIN + "/settings?calendar=connected";
const FAILED = ORIGIN + "/settings?calendar=failed";
const IN_USE = ORIGIN + "/settings?calendar=in-use";
const CLIENT_ID = "calendar-client.apps.example.test";
const CLIENT_SECRET = "synthetic-client-secret";
const KEY = randomBytes(32).toString("base64");
const COOKIE = "__Host-signloop-calendar";
/** Signs approvals, without which no invitation can be sent. */
const APPROVAL_SECRET = "synthetic-approval-secret-for-calendar-oauth";

const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const USERINFO = "https://openidconnect.googleapis.com/v1/userinfo";
const REVOKE = "https://oauth2.googleapis.com/revoke";
const FREEBUSY = "https://www.googleapis.com/auth/calendar.freebusy";
const OWNED = "https://www.googleapis.com/auth/calendar.events.owned";
const EMAIL_ALIAS = "https://www.googleapis.com/auth/userinfo.email";

type Person = { sub: string; email: string; verified: boolean | string };
type GrantRecord = { who: Person; scope: string; revoked: boolean };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Google's token, userinfo and revocation endpoints, in memory. */
class FakeGoogle {
  readonly secrets = new Set<string>();
  readonly calls: { url: string; form: URLSearchParams | null }[] = [];
  private codes = new Map<
    string,
    { who: Person; scope: string; challenge: string }
  >();
  private refreshTokens = new Map<string, GrantRecord>();
  private accessTokens = new Map<
    string,
    { record: GrantRecord; revoked: boolean }
  >();
  /** Audience written into issued ID tokens. */
  audience = CLIENT_ID;
  /** Replaces the userinfo body for a person. */
  identity: ((who: Person) => Record<string, unknown>) | null = null;
  /** Forces refresh requests to fail with this status. */
  refreshStatus: number | null = null;
  revokeStatus = 200;
  /** Holds authorization-code exchanges until released. */
  hold: ReturnType<typeof deferred> | null = null;
  /** Resolved when an exchange arrives; replace it to wait for the next one. */
  entered = deferred();

  person(name: string): Person {
    const who = {
      sub: String(
        100000000000000000000n + BigInt(randomBytes(6).readUIntBE(0, 6)),
      ),
      email: `${name}-${randomUUID().slice(0, 8)}@example.test`,
      verified: true,
    };
    this.secrets.add(who.sub);
    this.secrets.add(who.email);
    return who;
  }

  /** The user's consent at Google; returns the code Google would redirect with. */
  authorize(url: URL, who: Person, scope?: string) {
    expect(url.origin + url.pathname).toBe(AUTHORIZE);
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const requested = url.searchParams.get("scope")!.split(" ");
    // Google reports `email` under both names.
    const granted =
      scope ??
      [...requested, EMAIL_ALIAS].filter((s) => s !== "email").join(" ");
    const code = "4/" + randomBytes(24).toString("base64url");
    this.secrets.add(code);
    this.codes.set(code, {
      who,
      scope: granted,
      challenge: url.searchParams.get("code_challenge")!,
    });
    return code;
  }

  revokeEverything(who: Person) {
    for (const record of this.refreshTokens.values())
      if (record.who === who) record.revoked = true;
  }

  /** Whether this client still holds a usable grant for the person. */
  hasGrant(who: Person) {
    return [...this.refreshTokens.values()].some(
      (record) => record.who === who && !record.revoked,
    );
  }

  rescope(who: Person, scope: string) {
    for (const record of this.refreshTokens.values())
      if (record.who === who) record.scope = scope;
  }

  revokeAccessToken(token: string) {
    this.accessTokens.get(token)!.revoked = true;
  }

  isLive(token: string) {
    const access = this.accessTokens.get(token);
    return !!access && !access.revoked && !access.record.revoked;
  }

  count(url: string, grant?: string) {
    return this.calls.filter(
      (call) =>
        call.url === url && (!grant || call.form?.get("grant_type") === grant),
    ).length;
  }

  private issue(record: GrantRecord) {
    const access = "ya29." + randomBytes(24).toString("base64url");
    this.secrets.add(access);
    this.accessTokens.set(access, { record, revoked: false });
    return access;
  }

  private idToken(who: Person) {
    const now = Math.floor(Date.now() / 1000);
    return [
      b64({ alg: "RS256", typ: "JWT" }),
      b64({
        iss: "https://accounts.google.com",
        aud: this.audience,
        azp: this.audience,
        sub: who.sub,
        email: who.email,
        email_verified: true,
        iat: now,
        exp: now + 3600,
      }),
      "c2lnbmF0dXJl",
    ].join(".");
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    // Every call is a single bounded attempt that refuses redirects.
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const form = init?.body ? new URLSearchParams(String(init.body)) : null;
    this.calls.push({ url, form });
    if (url === TOKEN) return this.token(form!);
    if (url === USERINFO)
      return this.userinfo(new Headers(init?.headers).get("authorization"));
    if (url === REVOKE) return this.revoke(form!);
    throw new Error("Unexpected outbound request.");
  };

  private async token(form: URLSearchParams) {
    expect(form.get("client_id")).toBe(CLIENT_ID);
    expect(form.get("client_secret")).toBe(CLIENT_SECRET);
    if (form.get("grant_type") === "authorization_code") {
      this.entered.resolve();
      if (this.hold) await this.hold.promise;
      expect(form.get("redirect_uri")).toBe(REDIRECT);
      const code = form.get("code") ?? "";
      const grant = this.codes.get(code);
      this.codes.delete(code); // one use
      const verifier = form.get("code_verifier") ?? "";
      if (
        !grant ||
        createHash("sha256").update(verifier).digest("base64url") !==
          grant.challenge
      )
        return reply(400, { error: "invalid_grant" });
      const record = { who: grant.who, scope: grant.scope, revoked: false };
      const refresh = "1//" + randomBytes(24).toString("base64url");
      this.secrets.add(refresh);
      this.refreshTokens.set(refresh, record);
      return reply(200, {
        access_token: this.issue(record),
        refresh_token: refresh,
        expires_in: 3599,
        token_type: "Bearer",
        scope: grant.scope,
        id_token: this.idToken(grant.who),
      });
    }
    if (form.get("grant_type") === "refresh_token") {
      if (this.refreshStatus)
        return reply(this.refreshStatus, { error: "temporarily_unavailable" });
      const record = this.refreshTokens.get(form.get("refresh_token") ?? "");
      if (!record || record.revoked)
        return reply(400, {
          error: "invalid_grant",
          error_description: "Token has been expired or revoked.",
        });
      return reply(200, {
        access_token: this.issue(record),
        expires_in: 3599,
        token_type: "Bearer",
        scope: record.scope,
        id_token: this.idToken(record.who),
      });
    }
    return reply(400, { error: "unsupported_grant_type" });
  }

  private userinfo(header: string | null) {
    const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
    if (!this.isLive(token)) return reply(401, { error: "invalid_token" });
    const who = this.accessTokens.get(token)!.record.who;
    return reply(
      200,
      this.identity?.(who) ?? {
        sub: who.sub,
        email: who.email,
        email_verified: who.verified,
      },
    );
  }

  private revoke(form: URLSearchParams) {
    if (this.revokeStatus !== 200)
      return reply(this.revokeStatus, { error: "backend_error" });
    const token = form.get("token") ?? "";
    const record =
      this.refreshTokens.get(token) ?? this.accessTokens.get(token)?.record;
    if (!record) return reply(400, { error: "invalid_token" });
    // As at Google: revoking any token removes the client's whole grant for
    // that account, every refresh and access token included.
    this.revokeEverything(record.who);
    return reply(200, {});
  }
}

let google: FakeGoogle;
let logs: Array<{ mock: { calls: unknown[][] }; mockRestore(): void }> = [];

const as = (userId: string | null) => auth.mockResolvedValue({ userId });

/** A same-origin request from a page served at `at`, the callback's origin by default. */
function mutation(
  method: "POST" | "DELETE",
  body: unknown,
  headers: Record<string, string> = {},
  at = ORIGIN,
) {
  return new Request(at + "/api/calendar", {
    method,
    headers: {
      "content-type": "application/json",
      origin: at,
      "sec-fetch-site": "same-origin",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function status() {
  const response = await statusRoute();
  expect(response.headers.get("cache-control")).toContain("no-store");
  return response.json() as Promise<{
    data: {
      enabled: boolean;
      sendEnabled: boolean;
      account: CalendarAccount | null;
    };
  }>;
}

/** Starts a consent through POST /api/calendar as the signed-in owner. */
async function begin(send = false) {
  const response = await connectRoute(mutation("POST", { send }));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const { data } = (await response.json()) as { data: { url: string } };
  const cookie = response.headers.get("set-cookie") ?? "";
  const nonce = new RegExp(`${COOKIE}=([A-Za-z0-9_-]{43})`).exec(cookie)![1]!;
  const url = new URL(data.url);
  const state = url.searchParams.get("state")!;
  google.secrets.add(nonce);
  google.secrets.add(state);
  return { url, state, nonce, cookie };
}

function callback(
  params: Record<string, string>,
  nonce: string | null,
  extraCookie = "",
) {
  const cookies = [nonce ? `${COOKIE}=${nonce}` : "", extraCookie]
    .filter(Boolean)
    .join("; ");
  return callbackRoute(
    new Request(REDIRECT + "?" + new URLSearchParams(params), {
      headers: cookies ? { cookie: cookies } : {},
    }),
  );
}

async function finish(
  start: { state: string; nonce: string },
  code: string,
  nonce: string | null = start.nonce,
) {
  const response = await callback(
    { state: start.state, code, scope: "x" },
    nonce,
  );
  expect(response.status).toBe(303);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const location = response.headers.get("location");
  // A callback clears its own consent's nonce and never sets one. A callback that
  // matched no consent of this browser leaves the nonce for a newer consent.
  const cookie = response.headers.get("set-cookie");
  if (location === CONNECTED || cookie !== null)
    expect(cookie).toMatch(new RegExp(`${COOKIE}=;.*Max-Age=0`, "i"));
  return location;
}

async function connect(who: Person, send = false) {
  const start = await begin(send);
  expect(await finish(start, google.authorize(start.url, who))).toBe(CONNECTED);
  return (await calendarAccount(currentUser))!;
}

let currentUser = "";
async function owner() {
  const { userId } = await taskOwner();
  currentUser = userId;
  as(userId);
  return userId;
}

async function rows(
  table: "calendar_connections" | "calendar_oauth_states",
  userId = currentUser,
) {
  return (
    await db().query(`SELECT * FROM ${table} WHERE user_id = $1`, [userId])
  ).rows;
}

/** Everything stored, with binary columns read as raw bytes. */
async function stored(userId = currentUser) {
  return JSON.stringify(
    [
      ...(await rows("calendar_connections", userId)),
      ...(await rows("calendar_oauth_states", userId)),
    ],
    (_key, value) =>
      value && value.type === "Buffer" && Array.isArray(value.data)
        ? Buffer.from(value.data).toString("latin1")
        : value,
  );
}

async function accessCode(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(CalendarAccessError);
  return (error as CalendarAccessError).code;
}

const access = (account: CalendarAccount, userId = currentUser) =>
  calendarAccess(userId, account, AbortSignal.timeout(20_000));

/** While `run` runs, every commit that would store a connection for this owner
 * fails, as one whose database connection dropped would, and rolls back. */
async function failingCommits(userId: string, run: () => Promise<void>) {
  expect(userId).toMatch(/^tasks-[0-9a-f-]{36}$/); // inlined below
  const name = "calendar_commit_fails_" + randomBytes(6).toString("hex");
  await db().query(
    `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       IF NEW.user_id = '${userId}' THEN RAISE EXCEPTION 'synthetic commit failure'; END IF;
       RETURN NULL;
     END $$`,
  );
  await db().query(
    `CREATE CONSTRAINT TRIGGER ${name} AFTER INSERT ON calendar_connections
     DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${name}()`,
  );
  try {
    await run();
  } finally {
    await db().query(`DROP TRIGGER ${name} ON calendar_connections`);
    await db().query(`DROP FUNCTION ${name}()`);
  }
}

/** What account deletion does: owner locked for update, removal, commit, then revoke. */
async function removeLikeAccountDeletion(userId: string) {
  const client = await db().connect();
  let revoke: () => Promise<boolean>;
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT id FROM application_users WHERE id = $1 FOR UPDATE",
      [userId],
    );
    const before = google.count(REVOKE);
    revoke = await removeCalendarConnection(
      client as unknown as VercelPoolClient,
      userId,
    );
    expect(google.count(REVOKE)).toBe(before); // nothing remote inside the transaction
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return revoke;
}

database("Google Calendar connections", () => {
  setupTaskDatabase();
  beforeEach(() => {
    google = new FakeGoogle();
    vi.stubGlobal("fetch", google.fetch);
    vi.stubEnv("GOOGLE_CALENDAR_CLIENT_ID", CLIENT_ID);
    vi.stubEnv("GOOGLE_CALENDAR_CLIENT_SECRET", CLIENT_SECRET);
    vi.stubEnv("GOOGLE_CALENDAR_REDIRECT_URI", REDIRECT);
    vi.stubEnv("GOOGLE_CALENDAR_ENCRYPTION_KEY", KEY);
    vi.stubEnv("CHAT_TASK_CALENDAR", "1");
    vi.stubEnv("CHAT_TASK_CALENDAR_SEND", "1");
    vi.stubEnv("CHAT_TASK_APPROVALS", "1");
    vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", APPROVAL_SECRET);
    logs = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
  });
  afterEach(() => {
    // Nothing Google issued or identified, and no state or nonce, reaches a log.
    const logged = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
    for (const secret of google.secrets) expect(logged).not.toContain(secret);
    logs.forEach((spy) => spy.mockRestore());
    vi.unstubAllGlobals();
  });

  it("connects with PKCE and stores only encrypted, bound secrets", async () => {
    await owner();
    expect((await status()).data).toEqual({
      enabled: true,
      sendEnabled: true,
      account: null,
    });
    const start = await begin(false);
    expect(start.url.searchParams.get("scope")).toBe(
      `openid email ${FREEBUSY}`,
    );
    expect(start.url.searchParams.get("access_type")).toBe("offline");
    expect(start.url.searchParams.get("prompt")).toContain("consent");
    expect(start.url.searchParams.has("include_granted_scopes")).toBe(false);
    expect(start.cookie).toMatch(/HttpOnly/i);
    expect(start.cookie).toMatch(/Secure/i);
    expect(start.cookie).toMatch(/SameSite=lax/i);
    expect(start.cookie).toMatch(/Path=\/(;|$)/);
    expect(start.cookie).toMatch(/Max-Age=600/);
    const [pending] = await rows("calendar_oauth_states");
    expect(Buffer.from(pending.state_digest)).toEqual(
      createHash("sha256").update(start.state).digest(),
    );
    const beforeCallback = await stored();
    expect(beforeCallback).not.toContain(start.state);
    expect(beforeCallback).not.toContain(start.nonce);

    const alice = google.person("alice");
    const code = google.authorize(start.url, alice);
    expect(await finish(start, code)).toBe(CONNECTED);

    const body = await status();
    expect(body.data.account).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      email: alice.email,
      send: false,
    });
    const account = body.data.account!;
    const [row] = await rows("calendar_connections");
    expect(row.scope).toBe(
      `email ${FREEBUSY} openid`.split(" ").sort().join(" "),
    );
    expect(row.subject_digest).toHaveLength(32);
    expect(await rows("calendar_oauth_states")).toHaveLength(0);
    const dump = await stored();
    for (const secret of google.secrets)
      if (secret !== alice.email) expect(dump).not.toContain(secret);
    expect(JSON.stringify(body)).not.toContain(alice.sub);

    // A live identity check on every access, reusing the stored token.
    const token = await access(account);
    expect(google.isLive(token)).toBe(true);
    expect(await access(account)).toBe(token);
    expect(google.count(USERINFO)).toBe(3); // callback, then each access
    expect(google.count(TOKEN, "refresh_token")).toBe(0);

    // Ciphertexts are bound to the row they were written for.
    await db().query(
      "UPDATE calendar_connections SET can_send = true WHERE user_id = $1",
      [currentUser],
    );
    expect(await accessCode(access(account))).toBe("disconnected");
    expect(await accessCode(access({ ...account, send: true }))).toBe(
      "unavailable",
    );
  });

  it("asks for the invitation scope only on opt-in and refuses any other grant", async () => {
    await owner();
    const sendStart = await begin(true);
    expect(sendStart.url.searchParams.get("scope")).toBe(
      `openid email ${FREEBUSY} ${OWNED}`,
    );
    const bob = google.person("bob");
    const refused = async (
      send: boolean,
      scope: string | undefined,
      setup: () => void = () => {},
    ) => {
      const start = await begin(send);
      setup();
      const before = google.count(REVOKE);
      expect(await finish(start, google.authorize(start.url, bob, scope))).toBe(
        FAILED,
      );
      expect(await rows("calendar_connections")).toHaveLength(0);
      expect(await rows("calendar_oauth_states")).toHaveLength(0);
      return google.count(REVOKE) - before;
    };
    // Excessive, missing (granular consent) and unrelated scopes.
    expect(
      await refused(false, `openid ${EMAIL_ALIAS} ${FREEBUSY} ${OWNED}`),
    ).toBe(1);
    expect(await refused(false, `openid ${EMAIL_ALIAS}`)).toBe(1);
    expect(await refused(true, `openid email ${FREEBUSY}`)).toBe(1);
    expect(
      await refused(
        false,
        `openid email ${FREEBUSY} https://www.googleapis.com/auth/calendar`,
      ),
    ).toBe(1);
    // Unverified or inconsistent identity.
    expect(
      await refused(false, undefined, () => {
        google.identity = (who) => ({
          sub: who.sub,
          email: who.email,
          email_verified: false,
        });
      }),
    ).toBe(1);
    expect(
      await refused(false, undefined, () => {
        google.identity = (who) => ({
          sub: who.sub + "0",
          email: who.email,
          email_verified: true,
        });
      }),
    ).toBe(1);
    // A verified address the Calendar adapter would refuse to send from.
    expect(
      await refused(false, undefined, () => {
        google.identity = (who) => ({
          sub: who.sub,
          email: "bob@localhost",
          email_verified: true,
        });
      }),
    ).toBe(1);
    google.identity = null;
    expect(
      await refused(false, undefined, () => {
        google.audience = "another-client.apps.example.test";
      }),
    ).toBe(1);
    google.audience = CLIENT_ID;

    // The string form of email_verified is accepted.
    google.identity = (who) => ({
      sub: who.sub,
      email: who.email,
      email_verified: "true",
    });
    const account = await connect(bob, true);
    expect(account).toMatchObject({ email: bob.email, send: true });
  });

  it("follows the feature switches for starting, never for removing", async () => {
    await owner();
    vi.stubEnv("CHAT_TASK_CALENDAR_SEND", "0");
    expect((await status()).data).toMatchObject({
      enabled: true,
      sendEnabled: false,
    });
    expect((await connectRoute(mutation("POST", { send: true }))).status).toBe(
      403,
    );
    // A send-capable consent started before the switch went off is refused on return.
    vi.stubEnv("CHAT_TASK_CALENDAR_SEND", "1");
    const start = await begin(true);
    vi.stubEnv("CHAT_TASK_CALENDAR_SEND", "0");
    const carol = google.person("carol");
    expect(await finish(start, google.authorize(start.url, carol))).toBe(
      FAILED,
    );
    expect(google.count(TOKEN)).toBe(0);

    const account = await connect(carol, false);
    vi.stubEnv("CHAT_TASK_CALENDAR", "0");
    expect((await status()).data).toEqual({
      enabled: false,
      sendEnabled: false,
      account,
    });
    expect((await connectRoute(mutation("POST", { send: false }))).status).toBe(
      403,
    );
    // Trusted readback does not depend on the switches.
    expect(google.isLive(await access(account))).toBe(true);
    const removed = await disconnectRoute(
      mutation("DELETE", { id: account.id }),
    );
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ data: { revoked: true } });
    expect((await status()).data).toEqual({
      enabled: false,
      sendEnabled: false,
      account: null,
    });

    // Without configuration nothing can start.
    vi.stubEnv("CHAT_TASK_CALENDAR", "1");
    vi.stubEnv("GOOGLE_CALENDAR_CLIENT_SECRET", "");
    expect((await status()).data.enabled).toBe(false);
    expect((await connectRoute(mutation("POST", { send: false }))).status).toBe(
      403,
    );
    expect(await rows("calendar_oauth_states")).toHaveLength(0);
  });

  it("refuses cross-site and malformed mutations", async () => {
    await owner();
    const refusedWith = async (request: Request) =>
      (await connectRoute(request)).status;
    expect(
      await refusedWith(mutation("POST", { send: false }, { origin: "" })),
    ).toBe(403);
    expect(
      await refusedWith(
        mutation(
          "POST",
          { send: false },
          { origin: "https://evil.example.test" },
        ),
      ),
    ).toBe(403);
    expect(
      await refusedWith(
        mutation("POST", { send: false }, { "sec-fetch-site": "cross-site" }),
      ),
    ).toBe(403);
    expect(
      await refusedWith(
        mutation("POST", { send: false }, { "content-type": "text/plain" }),
      ),
    ).toBe(415);
    expect(
      await refusedWith(mutation("POST", { send: false, scope: "x" })),
    ).toBe(400);
    expect(await refusedWith(mutation("POST", { send: "true" }))).toBe(400);
    expect(await refusedWith(mutation("POST", [false]))).toBe(400);
    expect(await rows("calendar_oauth_states")).toHaveLength(0);

    const account = await connect(google.person("dana"));
    for (const request of [
      mutation(
        "DELETE",
        { id: account.id },
        { origin: "https://evil.example.test" },
      ),
      mutation("DELETE", { id: account.id }, { "sec-fetch-site": "same-site" }),
    ])
      expect((await disconnectRoute(request)).status).toBe(403);
    expect(
      (await disconnectRoute(mutation("DELETE", { id: "nope" }))).status,
    ).toBe(400);
    expect(
      (
        await disconnectRoute(
          mutation("DELETE", { id: account.id, force: true }),
        )
      ).status,
    ).toBe(400);
    expect(await calendarAccount(currentUser)).toEqual(account);

    as(null);
    expect((await statusRoute()).status).toBe(401);
    expect((await connectRoute(mutation("POST", { send: false }))).status).toBe(
      401,
    );
    expect(
      (await disconnectRoute(mutation("DELETE", { id: account.id }))).status,
    ).toBe(401);
    expect(
      await callback({ state: "x", code: "y" }, null).then((r) =>
        r.headers.get("location"),
      ),
    ).toBe(FAILED);
  });

  // Consent A is superseded by consent B in another tab, and A's redirect returns
  // first. A matches nothing, so B's nonce survives and B still connects.
  it("lets a newer consent finish after an older one returns first", async () => {
    await owner();
    const kim = google.person("kim");
    const older = await begin(false);
    const olderCode = google.authorize(older.url, kim);
    const newer = await begin(false);
    const response = await callback({ state: older.state, code: olderCode, scope: "x" }, newer.nonce);
    expect(response.headers.get("location")).toBe(FAILED);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await finish(newer, google.authorize(newer.url, kim))).toBe(CONNECTED);
    expect(await calendarAccount(currentUser)).toMatchObject({ email: kim.email });
  });

  it("binds each consent to its owner, browser nonce and a single use", async () => {
    const other = await owner();
    const alice = await owner();
    const start = await begin(false);
    const erin = google.person("erin");
    const code = google.authorize(start.url, erin);

    // Another owner's session cannot use or spend this consent.
    as(other);
    expect(await finish(start, code)).toBe(FAILED);
    expect(await rows("calendar_oauth_states", alice)).toHaveLength(1);
    as(alice);

    // A missing or different nonce spends the state.
    expect(await finish(start, code, null)).toBe(FAILED);
    expect(await finish(start, code)).toBe(FAILED);
    expect(google.count(TOKEN)).toBe(0);

    const second = await begin(false);
    expect(
      await finish(second, google.authorize(second.url, erin), "A".repeat(43)),
    ).toBe(FAILED);
    expect(await rows("calendar_oauth_states")).toHaveLength(0);

    // Google's error redirect spends it too.
    const denied = await begin(false);
    const deniedResponse = await callback(
      { state: denied.state, error: "access_denied" },
      denied.nonce,
    );
    expect(deniedResponse.headers.get("location")).toBe(FAILED);
    expect(await rows("calendar_oauth_states")).toHaveLength(0);

    // Expired.
    const late = await begin(false);
    await db().query(
      `UPDATE calendar_oauth_states SET created_at = now() - interval '20 minutes',
         expires_at = now() - interval '10 minutes' WHERE user_id = $1`,
      [alice],
    );
    expect(await finish(late, google.authorize(late.url, erin))).toBe(FAILED);
    expect(google.count(TOKEN)).toBe(0);

    // Replaying a completed callback changes nothing.
    const good = await begin(false);
    const goodCode = google.authorize(good.url, erin);
    expect(await finish(good, goodCode)).toBe(CONNECTED);
    const account = await calendarAccount(alice);
    expect(await finish(good, goodCode)).toBe(FAILED);
    expect(await calendarAccount(alice)).toEqual(account);
    expect(google.count(TOKEN, "authorization_code")).toBe(1);

    // Owner isolation for reads, access and disconnect.
    as(other);
    expect((await status()).data.account).toBeNull();
    expect(
      (await disconnectRoute(mutation("DELETE", { id: account!.id }))).status,
    ).toBe(404);
    expect(await accessCode(access(account!, other))).toBe("disconnected");
    expect(await calendarAccount(alice)).toEqual(account);
  });

  it("refuses a second connection until the owner disconnects, then revokes", async () => {
    await owner();
    const frank = google.person("frank");
    const account = await connect(frank);
    const busy = await connectRoute(mutation("POST", { send: true }));
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: "connected" });
    expect(await rows("calendar_oauth_states")).toHaveLength(0);

    const stale = await disconnectRoute(
      mutation("DELETE", { id: randomUUID() }),
    );
    expect(stale.status).toBe(404);
    expect(await calendarAccount(currentUser)).toEqual(account);

    const token = await access(account);
    const removed = await disconnectRoute(
      mutation("DELETE", { id: account.id.toUpperCase() }),
    );
    expect(await removed.json()).toEqual({ data: { revoked: true } });
    expect(google.count(REVOKE)).toBe(1);
    expect(google.isLive(token)).toBe(false);
    expect(await calendarAccount(currentUser)).toBeNull();
    expect(await accessCode(access(account))).toBe("disconnected");

    // A new grant is a new connection.
    const again = await connect(frank, true);
    expect(again.id).not.toBe(account.id);
    expect(again.send).toBe(true);

    // A failed remote revocation still disconnects locally.
    google.revokeStatus = 503;
    const unconfirmed = await disconnectRoute(
      mutation("DELETE", { id: again.id }),
    );
    expect(await unconfirmed.json()).toEqual({ data: { revoked: false } });
    expect(await calendarAccount(currentUser)).toBeNull();
    expect(await rows("calendar_connections")).toHaveLength(0);
  });

  it("refreshes near expiry with compare and swap and checks identity every time", async () => {
    await owner();
    const gina = google.person("gina");
    const account = await connect(gina);
    const expire = () =>
      db().query(
        "UPDATE calendar_connections SET access_expires_at = now() + interval '1 minute' WHERE user_id = $1",
        [currentUser],
      );

    await expire();
    const first = await access(account);
    expect(google.count(TOKEN, "refresh_token")).toBe(1);
    expect((await rows("calendar_connections"))[0].token_version).toBe(1);
    expect(google.isLive(first)).toBe(true);

    // Concurrent refreshes all succeed; exactly one stored swap per version.
    await expire();
    const tokens = await Promise.all([
      access(account),
      access(account),
      access(account),
    ]);
    for (const token of tokens) expect(google.isLive(token)).toBe(true);
    const refreshes = google.count(TOKEN, "refresh_token");
    const [row] = await rows("calendar_connections");
    expect(row.token_version).toBeGreaterThanOrEqual(2);
    expect(row.token_version).toBeLessThanOrEqual(refreshes);
    const cached = await access(account);
    expect(google.count(TOKEN, "refresh_token")).toBe(refreshes);
    expect(google.isLive(cached)).toBe(true);

    // A stored token Google stopped accepting gets exactly one refresh.
    google.revokeAccessToken(cached);
    const replaced = await access(account);
    expect(replaced).not.toBe(cached);
    expect(google.count(TOKEN, "refresh_token")).toBe(refreshes + 1);

    // A changed Google identity fails closed and keeps the connection.
    gina.email = "someone-else@example.test";
    expect(await accessCode(access(account))).toBe("identity");
    gina.email = account.email;
    google.identity = (who) => ({
      sub: who.sub,
      email: who.email,
      email_verified: false,
    });
    expect(await accessCode(access(account))).toBe("identity");
    google.identity = null;
    expect(await calendarAccount(currentUser)).toEqual(account);

    // A temporary failure is not retried and does not disconnect.
    google.refreshStatus = 503;
    await expire();
    const before = google.count(TOKEN, "refresh_token");
    expect(await accessCode(access(account))).toBe("upstream");
    expect(google.count(TOKEN, "refresh_token")).toBe(before + 1);
    expect(await calendarAccount(currentUser)).toEqual(account);
    google.refreshStatus = null;

    // A grant whose scopes changed at Google (a permission removed) fails closed.
    google.rescope(gina, `openid ${EMAIL_ALIAS}`);
    expect(await accessCode(access(account))).toBe("scope");
    expect(await calendarAccount(currentUser)).toEqual(account);
  });

  it("invalidates the grant when Google permanently refuses the refresh token", async () => {
    await owner();
    const hana = google.person("hana");
    const account = await connect(hana);
    google.revokeEverything(hana);
    expect(await accessCode(access(account))).toBe("revoked");
    expect(await calendarAccount(currentUser)).toBeNull();
    expect(await rows("calendar_connections")).toHaveLength(0);
    // The owner can connect again straight away.
    const fresh = await connect(hana);
    expect(fresh.id).not.toBe(account.id);
  });

  it("never revives a connection removed, restarted or expired during the exchange", async () => {
    await owner();
    const ivan = google.person("ivan");
    const during = async (
      change: () => Promise<unknown>,
      start?: Awaited<ReturnType<typeof begin>>,
    ) => {
      google = Object.assign(new FakeGoogle(), { hold: deferred() });
      for (const secret of [ivan.sub, ivan.email]) google.secrets.add(secret);
      vi.stubGlobal("fetch", google.fetch);
      const consent = start ?? (await begin(false));
      const pending = finish(consent, google.authorize(consent.url, ivan));
      await google.entered.promise;
      await change();
      google.hold!.resolve();
      expect(await pending).toBe(FAILED);
      expect(await rows("calendar_connections")).toHaveLength(0);
      // The grant Google issued for nothing is revoked.
      expect(google.count(REVOKE)).toBe(1);
      expect(
        google.calls.find((call) => call.url === REVOKE)?.form?.get("token"),
      ).toMatch(/^1\/\//);
    };

    // Account deletion (keeping the login) while Google answers.
    await during(async () => {
      const revoke = await removeLikeAccountDeletion(currentUser);
      expect(await revoke()).toBe(false); // nothing was connected yet
    });
    // A new start replaces the claimed consent.
    await during(() => begin(false));
    expect(await rows("calendar_oauth_states")).toHaveLength(1);
    // Google took longer than the exchange window.
    await during(() =>
      db().query(
        `UPDATE calendar_oauth_states SET created_at = created_at - interval '4 minutes',
           consumed_at = consumed_at - interval '3 minutes' WHERE user_id = $1`,
        [currentUser],
      ),
    );
    expect(await rows("calendar_oauth_states")).toHaveLength(0);
  });

  it("settles racing callbacks for one consent to exactly one connection", async () => {
    await owner();
    google.hold = deferred();
    const start = await begin(false);
    const code = google.authorize(start.url, google.person("jules"));
    const racers = [
      finish(start, code),
      finish(start, code),
      finish(start, code),
    ];
    await google.entered.promise;
    google.hold.resolve();
    const results = await Promise.all(racers);
    expect(results.filter((location) => location === CONNECTED)).toHaveLength(
      1,
    );
    expect(results.filter((location) => location === FAILED)).toHaveLength(2);
    expect(google.count(TOKEN, "authorization_code")).toBe(1);
    expect(await rows("calendar_connections")).toHaveLength(1);
  });

  it("removes inside the caller's transaction without configuration and revokes after commit", async () => {
    await owner();
    const kim = google.person("kim");
    const account = await connect(kim);
    const token = await access(account);

    // Only the key is needed to revoke; nothing else must be configured.
    vi.stubEnv("GOOGLE_CALENDAR_CLIENT_ID", "");
    vi.stubEnv("GOOGLE_CALENDAR_CLIENT_SECRET", "");
    vi.stubEnv("GOOGLE_CALENDAR_REDIRECT_URI", "");
    const revoke = await removeLikeAccountDeletion(currentUser);
    expect(await calendarAccount(currentUser)).toBeNull();
    expect(await revoke()).toBe(true);
    expect(await revoke()).toBe(true);
    expect(google.count(REVOKE)).toBe(1);
    expect(google.isLive(token)).toBe(false);

    // An unusable key still removes everything; there is just nothing to revoke.
    vi.stubEnv("GOOGLE_CALENDAR_CLIENT_ID", CLIENT_ID);
    vi.stubEnv("GOOGLE_CALENDAR_CLIENT_SECRET", CLIENT_SECRET);
    vi.stubEnv("GOOGLE_CALENDAR_REDIRECT_URI", REDIRECT);
    await connect(kim);
    // Refused while connected, and the refused start keeps no state.
    expect((await connectRoute(mutation("POST", { send: false }))).status).toBe(
      409,
    );
    vi.stubEnv("GOOGLE_CALENDAR_ENCRYPTION_KEY", "not a key");
    const blind = await removeLikeAccountDeletion(currentUser);
    expect(await rows("calendar_connections")).toHaveLength(0);
    expect(await rows("calendar_oauth_states")).toHaveLength(0);
    const calls = google.calls.length;
    expect(await blind()).toBe(false);
    expect(google.calls.length).toBe(calls);

    // Pending consents go too.
    vi.stubEnv("GOOGLE_CALENDAR_ENCRYPTION_KEY", KEY);
    const pending = await begin(false);
    await removeLikeAccountDeletion(currentUser);
    expect(await finish(pending, google.authorize(pending.url, kim))).toBe(
      FAILED,
    );
    expect(google.count(TOKEN, "authorization_code")).toBe(2);
  });

  it("offers and accepts the invitation permission only while invitations can be approved", async () => {
    await owner();
    for (const secret of ["", "too-short"]) {
      vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", secret);
      expect((await status()).data).toMatchObject({
        enabled: true,
        sendEnabled: false,
      });
      expect(
        (await connectRoute(mutation("POST", { send: true }))).status,
      ).toBe(403);
      expect(await rows("calendar_oauth_states")).toHaveLength(0);
    }
    // A consent started while it could be approved is refused on return without it.
    vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", APPROVAL_SECRET);
    expect((await status()).data.sendEnabled).toBe(true);
    const start = await begin(true);
    vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", "");
    const nina = google.person("nina");
    expect(await finish(start, google.authorize(start.url, nina))).toBe(FAILED);
    expect(google.count(TOKEN)).toBe(0);
    expect(await rows("calendar_oauth_states")).toHaveLength(0);
    // Availability alone still connects.
    expect(await connect(nina)).toMatchObject({
      email: nina.email,
      send: false,
    });
  });

  it("starts a consent only on the callback's origin, and disconnects from either", async () => {
    await owner();
    const elsewhere = "https://preview.example.test";
    const refused = await connectRoute(
      mutation("POST", { send: false }, {}, elsewhere),
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: `Open SignLoop at ${ORIGIN} to connect Google Calendar.`,
    });
    // No nonce cookie lands on a host Google never sends the owner back to.
    expect(refused.headers.get("set-cookie")).toBeNull();
    expect(await rows("calendar_oauth_states")).toHaveLength(0);

    const account = await connect(google.person("omar"));
    const removed = await disconnectRoute(
      mutation("DELETE", { id: account.id }, {}, elsewhere),
    );
    expect(await removed.json()).toEqual({ data: { revoked: true } });
    expect(await calendarAccount(currentUser)).toBeNull();
  });

  it("keeps a Google account to one owner and never revokes that owner's grant", async () => {
    const first = await owner();
    const lena = google.person("lena");
    const account = await connect(lena);
    const token = await access(account);
    const second = await owner();
    const untouched = async () => {
      expect(google.count(REVOKE)).toBe(0);
      expect(google.isLive(token)).toBe(true);
      expect(await calendarAccount(first)).toEqual(account);
      expect(await rows("calendar_connections", second)).toHaveLength(0);
    };

    // The second owner's consent for the same Google account is refused as in use.
    const start = await begin(false);
    expect(await finish(start, google.authorize(start.url, lena))).toBe(IN_USE);
    await untouched();
    expect(await rows("calendar_oauth_states", second)).toHaveLength(0);
    expect(await access(account, first)).toBe(token);

    // No other failure after Google issued tokens for that account revokes them
    // either: a permission left out, an unverified identity, a consent a newer
    // start replaced, and one whose invitation permission was switched off.
    const partial = await begin(false);
    expect(
      await finish(
        partial,
        google.authorize(partial.url, lena, `openid ${EMAIL_ALIAS}`),
      ),
    ).toBe(FAILED);
    await untouched();
    google.identity = (who) => ({
      sub: who.sub,
      email: who.email,
      email_verified: false,
    });
    const unverified = await begin(false);
    expect(await finish(unverified, google.authorize(unverified.url, lena))).toBe(
      FAILED,
    );
    google.identity = null;
    await untouched();
    for (const [send, meanwhile] of [
      [false, () => begin(false)],
      [true, async () => vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", "")],
    ] as const) {
      google.hold = deferred();
      google.entered = deferred();
      const consent = await begin(send);
      const pending = finish(consent, google.authorize(consent.url, lena));
      await google.entered.promise;
      await meanwhile();
      google.hold.resolve();
      expect(await pending).toBe(FAILED);
      google.hold = null;
      vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", APPROVAL_SECRET);
      await untouched();
    }
    // Each consent above reached Google: one connection, five refusals.
    expect(google.count(TOKEN, "authorization_code")).toBe(6);

    // Once the first owner disconnects, the account can be connected here.
    as(first);
    const removed = await disconnectRoute(
      mutation("DELETE", { id: account.id }),
    );
    expect(await removed.json()).toEqual({ data: { revoked: true } });
    as(second);
    expect(await connect(lena)).toMatchObject({ email: lena.email });
  });

  it("settles two owners racing for one Google account to one connection, revoking nothing", async () => {
    const first = await owner();
    const second = await owner();
    const pia = google.person("pia");
    // The first owner's connection to that account is being stored, not yet committed.
    const storing = await db().connect();
    try {
      await storing.query("BEGIN");
      await storing.query(
        `INSERT INTO calendar_connections
           (user_id, id, email, can_send, subject_digest, scope, refresh_token)
         VALUES ($1, $2, $3, false, $4, 'email openid', $5)`,
        [
          first,
          randomUUID(),
          pia.email,
          subjectDigest(Buffer.from(KEY, "base64"), pia.sub),
          randomBytes(64),
        ],
      );
      const start = await begin(false);
      const pending = finish(start, google.authorize(start.url, pia));
      // The second owner's insert waits for the first to finish.
      await vi.waitFor(
        async () => {
          const waiting = await db().query(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
             AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO calendar_connections%'`,
          );
          expect(waiting.rowCount).toBe(1);
        },
        { timeout: 10_000, interval: 20 },
      );
      await storing.query("COMMIT");
      expect(await pending).toBe(IN_USE);
    } finally {
      await storing.query("ROLLBACK").catch(() => {});
      storing.release();
    }
    expect(google.count(REVOKE)).toBe(0);
    expect(google.hasGrant(pia)).toBe(true);
    expect(await rows("calendar_connections", first)).toHaveLength(1);
    expect(await rows("calendar_connections", second)).toHaveLength(0);
    expect(await rows("calendar_oauth_states", second)).toHaveLength(0);
  });

  it("revokes the grant when storing it fails and the connection is certainly absent", async () => {
    const userId = await owner();
    const mona = google.person("mona");
    // How the check for the row that failed to commit answers, when not left to the database.
    let readBack: "fails" | "finds the row" | null = null;
    const pool = db();
    const query = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation(((
      text: string,
      values?: unknown[],
    ) =>
      readBack &&
      text === "SELECT 1 FROM calendar_connections WHERE user_id = $1 AND id = $2"
        ? readBack === "fails"
          ? Promise.reject(new Error("synthetic read failure"))
          : Promise.resolve({ rowCount: 1, rows: [{}] })
        : query(text, values)) as never);
    try {
      await failingCommits(userId, async () => {
        const start = await begin(false);
        expect(await finish(start, google.authorize(start.url, mona))).toBe(
          FAILED,
        );
        expect(await rows("calendar_connections")).toHaveLength(0);
        expect(await rows("calendar_oauth_states")).toHaveLength(0);
        expect(google.count(REVOKE)).toBe(1);
        expect(
          google.calls.find((call) => call.url === REVOKE)?.form?.get("token"),
        ).toMatch(/^1\/\//);
        expect(google.hasGrant(mona)).toBe(false);

        // A commit that may have taken effect leaves the grant alone.
        for (const answer of ["fails", "finds the row"] as const) {
          readBack = answer;
          const again = await begin(false);
          expect(await finish(again, google.authorize(again.url, mona))).toBe(
            FAILED,
          );
          expect(google.count(REVOKE)).toBe(1);
          expect(google.hasGrant(mona)).toBe(true);
        }
      });
    } finally {
      spy.mockRestore();
    }
    expect(await rows("calendar_connections")).toHaveLength(0);
  });
});
