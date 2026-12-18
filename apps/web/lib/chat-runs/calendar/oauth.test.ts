import { afterEach, describe, expect, it, vi } from "vitest";
import type { CalendarCredentials } from "./credential";
import {
  authorizationUrl,
  CalendarAccessError,
  EVENTS_OWNED_SCOPE,
  exchangeCode,
  fetchIdentity,
  FREEBUSY_SCOPE,
  grantedScope,
  idTokenSubject,
  refreshAccess,
  requestedScopes,
  revokeToken,
} from "./oauth";

const EMAIL_ALIAS = "https://www.googleapis.com/auth/userinfo.email";
const credentials: CalendarCredentials = {
  clientId: "calendar-client.apps.example.test",
  clientSecret: "synthetic-client-secret",
  redirectUri: "https://app.example.test/api/calendar/callback",
  origin: "https://app.example.test",
  key: Buffer.alloc(32),
};

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
function idToken(claims: Record<string, unknown> = {}) {
  return [
    b64({ alg: "RS256" }),
    b64({
      iss: "https://accounts.google.com",
      aud: credentials.clientId,
      sub: "109876543210987654321",
      exp: now() + 3600,
      ...claims,
    }),
    "c2ln",
  ].join(".");
}
const reply = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function mockFetch(...responses: Array<Response | Error>) {
  const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
    const next = responses.shift();
    if (!next) throw new Error("No more responses.");
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const scopeFor = (send: boolean) =>
  [
    "openid",
    EMAIL_ALIAS,
    FREEBUSY_SCOPE,
    ...(send ? [EVENTS_OWNED_SCOPE] : []),
  ].join(" ");

const tokens = (overrides: Record<string, unknown> = {}) => ({
  access_token: "ya29.synthetic-access",
  refresh_token: "1//synthetic-refresh",
  expires_in: 3599,
  token_type: "Bearer",
  scope: scopeFor(false),
  id_token: idToken(),
  ...overrides,
});

afterEach(() => vi.unstubAllGlobals());

describe("calendar scopes", () => {
  it("asks for the invitation scope only with the send opt-in", () => {
    expect(requestedScopes(false)).toEqual(["openid", "email", FREEBUSY_SCOPE]);
    expect(requestedScopes(true)).toEqual([
      "openid",
      "email",
      FREEBUSY_SCOPE,
      EVENTS_OWNED_SCOPE,
    ]);
  });

  it("accepts exactly the requested scopes, with Google's email alias", () => {
    const expected = ["email", FREEBUSY_SCOPE, "openid"].sort().join(" ");
    expect(grantedScope(`openid email ${FREEBUSY_SCOPE}`, false)).toBe(
      expected,
    );
    expect(grantedScope(scopeFor(false), false)).toBe(expected);
    expect(
      grantedScope(`openid email ${EMAIL_ALIAS} ${FREEBUSY_SCOPE}`, false),
    ).toBe(expected);
    expect(grantedScope(scopeFor(true), true)).toContain(EVENTS_OWNED_SCOPE);
    for (const [scope, send] of [
      [scopeFor(true), false],
      [scopeFor(false), true],
      [`openid ${EMAIL_ALIAS}`, false],
      [`${EMAIL_ALIAS} ${FREEBUSY_SCOPE}`, false],
      [
        `${scopeFor(false)} https://www.googleapis.com/auth/userinfo.profile`,
        false,
      ],
      [`${scopeFor(false)} https://www.googleapis.com/auth/calendar`, false],
      ["", false],
      [undefined, false],
    ] as const)
      expect(grantedScope(scope, send)).toBeNull();
  });
});

describe("calendar consent URL", () => {
  it("is Google's fixed endpoint with offline PKCE and no incremental scopes", () => {
    const url = new URL(
      authorizationUrl(credentials, "state-value", "challenge", true),
    );
    expect(url.origin + url.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: credentials.clientId,
      redirect_uri: credentials.redirectUri,
      response_type: "code",
      scope: `openid email ${FREEBUSY_SCOPE} ${EVENTS_OWNED_SCOPE}`,
      access_type: "offline",
      prompt: "select_account consent",
      state: "state-value",
      code_challenge: "challenge",
      code_challenge_method: "S256",
    });
  });
});

describe("ID tokens from the token endpoint", () => {
  it("checks issuer, audience, authorized party and expiry", () => {
    expect(idTokenSubject(idToken(), credentials.clientId)).toBe(
      "109876543210987654321",
    );
    expect(
      idTokenSubject(
        idToken({ iss: "accounts.google.com" }),
        credentials.clientId,
      ),
    ).toBe("109876543210987654321");
    for (const token of [
      idToken({ iss: "https://evil.example.test" }),
      idToken({ aud: "other-client" }),
      idToken({ aud: [credentials.clientId] }),
      idToken({ azp: "other-client" }),
      idToken({ exp: now() - 600 }),
      idToken({ sub: "" }),
      idToken({ sub: 42 }),
      "not.a.token",
      "a.b",
      undefined,
    ])
      expect(idTokenSubject(token, credentials.clientId)).toBeNull();
  });
});

describe("code exchange", () => {
  it("sends the code and PKCE verifier once to the fixed token endpoint", async () => {
    const fetch = mockFetch(reply(200, tokens()));
    const result = await exchangeCode(credentials, "4/code", "verifier", false);
    expect(result).toEqual({
      grant: {
        accessToken: "ya29.synthetic-access",
        refreshToken: "1//synthetic-refresh",
        expiresIn: 3599,
        scope: ["email", FREEBUSY_SCOPE, "openid"].sort().join(" "),
        subject: "109876543210987654321",
      },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      cache: "no-store",
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual(
      {
        grant_type: "authorization_code",
        code: "4/code",
        code_verifier: "verifier",
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        redirect_uri: credentials.redirectUri,
      },
    );
  });

  it("returns an issued token for revocation, and its account when a valid ID token names it", async () => {
    const subject = "109876543210987654321";
    for (const [body, issued, account] of [
      [tokens({ scope: scopeFor(true) }), "1//synthetic-refresh", subject],
      [
        tokens({ id_token: idToken({ aud: "other" }) }),
        "1//synthetic-refresh",
        null,
      ],
      [tokens({ id_token: undefined }), "1//synthetic-refresh", null],
      [tokens({ expires_in: 0 }), "1//synthetic-refresh", subject],
      [tokens({ token_type: "DPoP" }), "1//synthetic-refresh", subject],
      [tokens({ refresh_token: undefined }), "ya29.synthetic-access", subject],
      [{ error: "invalid_grant" }, null, null],
    ] as const) {
      mockFetch(reply("error" in body ? 400 : 200, body));
      expect(
        await exchangeCode(credentials, "4/code", "verifier", false),
      ).toEqual({
        grant: null,
        issued,
        subject: account,
      });
    }
  });

  it("fails without retrying on network errors, redirects and oversized bodies", async () => {
    for (const response of [
      new TypeError("fetch failed"),
      reply(200, "x".repeat(40_000)),
    ]) {
      const fetch = mockFetch(response);
      await expect(
        exchangeCode(credentials, "4/code", "verifier", false),
      ).rejects.toMatchObject({ code: "upstream" });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
});

describe("refresh", () => {
  it("maps only invalid_grant to a permanent revocation", async () => {
    mockFetch(reply(400, { error: "invalid_grant" }));
    await expect(
      refreshAccess(credentials, "1//r", false),
    ).rejects.toMatchObject({
      code: "revoked",
    });
    mockFetch(reply(401, { error: "invalid_client" }));
    await expect(
      refreshAccess(credentials, "1//r", false),
    ).rejects.toMatchObject({
      code: "unavailable",
    });
    const fetch = mockFetch(reply(503, { error: "backend_error" }));
    await expect(
      refreshAccess(credentials, "1//r", false),
    ).rejects.toMatchObject({
      code: "upstream",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("checks the scope and passes on a rotated refresh token", async () => {
    mockFetch(
      reply(200, tokens({ refresh_token: undefined, scope: scopeFor(true) })),
    );
    await expect(
      refreshAccess(credentials, "1//r", false),
    ).rejects.toMatchObject({
      code: "scope",
    });
    const fetch = mockFetch(
      reply(200, tokens({ refresh_token: "1//rotated" })),
    );
    expect(await refreshAccess(credentials, "1//r", false)).toEqual({
      accessToken: "ya29.synthetic-access",
      expiresIn: 3599,
      scope: ["email", FREEBUSY_SCOPE, "openid"].sort().join(" "),
      refreshToken: "1//rotated",
    });
    expect(
      Object.fromEntries(
        new URLSearchParams(String(fetch.mock.calls[0]![1]?.body)),
      ),
    ).toEqual({
      grant_type: "refresh_token",
      refresh_token: "1//r",
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
    });
  });
});

describe("identity", () => {
  it("reads a verified email and stable subject from Google's userinfo", async () => {
    const fetch = mockFetch(
      reply(200, {
        sub: "109876543210987654321",
        email: "Person@Example.test",
        email_verified: "true",
      }),
    );
    expect(await fetchIdentity("ya29.token")).toEqual({
      subject: "109876543210987654321",
      email: "person@example.test",
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://openidconnect.googleapis.com/v1/userinfo");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer ya29.token",
    );
    expect(init?.redirect).toBe("error");
  });

  it("refuses unverified or malformed identities and reports refused tokens", async () => {
    mockFetch(reply(401, { error: "invalid_token" }));
    expect(await fetchIdentity("ya29.token")).toBe("unauthorized");
    for (const body of [
      { sub: "1", email: "person@example.test", email_verified: false },
      { sub: "1", email: "person@example.test" },
      { sub: "1", email: "not an email", email_verified: true },
      { email: "person@example.test", email_verified: true },
    ]) {
      mockFetch(reply(200, body));
      const error = await fetchIdentity("ya29.token").catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(CalendarAccessError);
      expect((error as CalendarAccessError).code).toBe("identity");
    }
  });
});

describe("revocation", () => {
  it("is one bounded attempt that never throws", async () => {
    const fetch = mockFetch(reply(200, {}));
    expect(await revokeToken("1//r")).toBe(true);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://oauth2.googleapis.com/revoke");
    expect(String(init?.body)).toBe("token=1%2F%2Fr");
    mockFetch(reply(400, { error: "invalid_token" }));
    expect(await revokeToken("1//r")).toBe(true);
    for (const response of [
      reply(503, {}),
      reply(400, { error: "invalid_request" }),
      new TypeError("down"),
    ]) {
      const failing = mockFetch(response);
      expect(await revokeToken("1//r")).toBe(false);
      expect(failing).toHaveBeenCalledTimes(1);
    }
  });
});
