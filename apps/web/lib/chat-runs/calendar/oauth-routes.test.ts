// HTTP boundary of /api/calendar and its callback, with the database-backed
// connection module replaced. The PostgreSQL behaviour is covered by
// lib/chat-runs/calendar-oauth.integration.test.ts.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  allowsInvitations: vi.fn(),
  calendarAccount: vi.fn(),
  calendarConfigured: vi.fn(),
  disconnectCalendar: vi.fn(),
  startCalendarConnection: vi.fn(),
  completeCalendarConnection: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/chat-runs/calendar/connection", () => ({
  allowsInvitations: mocks.allowsInvitations,
  calendarAccount: mocks.calendarAccount,
  calendarConfigured: mocks.calendarConfigured,
  disconnectCalendar: mocks.disconnectCalendar,
  startCalendarConnection: mocks.startCalendarConnection,
  completeCalendarConnection: mocks.completeCalendarConnection,
}));

import { DELETE, GET, POST } from "@/app/api/calendar/route";
import { GET as callback } from "@/app/api/calendar/callback/route";

const ORIGIN = "https://app.example.test";
/** Another host serving the same deployment, such as a preview address. */
const ELSEWHERE = "https://preview.example.test";
const OWNER = "owner-route-test";
const ID = "8a1c6d1e-8f4b-4c55-9f0e-0c7e4a2b9d10";
const NONCE = randomBytes(32).toString("base64url");
const STATE = randomBytes(32).toString("base64url");
const COOKIE = "__Host-signloop-calendar";

function mutation(
  method: "POST" | "DELETE",
  body: unknown,
  headers: Record<string, string> = {},
  raw?: string,
  at = ORIGIN,
) {
  return new Request(at + "/api/calendar", {
    method,
    headers: { "content-type": "application/json", origin: at, ...headers },
    body: raw ?? JSON.stringify(body),
  });
}

const back = (query: string, cookie?: string) =>
  callback(
    new Request(ORIGIN + "/api/calendar/callback?" + query, {
      headers: cookie ? { cookie } : {},
    }),
  );

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("GOOGLE_CALENDAR_CLIENT_ID", "calendar-client.apps.example.test");
  vi.stubEnv("GOOGLE_CALENDAR_CLIENT_SECRET", "synthetic-client-secret");
  vi.stubEnv("GOOGLE_CALENDAR_REDIRECT_URI", ORIGIN + "/api/calendar/callback");
  vi.stubEnv(
    "GOOGLE_CALENDAR_ENCRYPTION_KEY",
    randomBytes(32).toString("base64"),
  );
  vi.stubEnv("CHAT_TASK_WORKERS", "1");
  vi.stubEnv("CHAT_TASK_OWNER_IDS", OWNER);
  vi.stubEnv("CHAT_TASK_CALENDAR", "1");
  vi.stubEnv("CHAT_TASK_CALENDAR_SEND", "1");
  vi.stubEnv("CHAT_TASK_APPROVALS", "1");
  mocks.auth.mockResolvedValue({ userId: OWNER });
  mocks.allowsInvitations.mockReturnValue(true);
  mocks.calendarConfigured.mockReturnValue(true);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  vi.unstubAllEnvs();
});

describe("GET /api/calendar", () => {
  it("reports the switches and the account privately", async () => {
    const account = { id: ID, email: "person@example.test", send: false };
    mocks.calendarAccount.mockResolvedValue(account);
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-store, no-transform",
    );
    expect(await response.json()).toEqual({
      data: { enabled: true, sendEnabled: true, account },
    });
    expect(mocks.calendarAccount).toHaveBeenCalledWith(OWNER);
  });

  it("still shows an existing account when the feature is off", async () => {
    const account = { id: ID, email: "person@example.test", send: true };
    mocks.calendarAccount.mockResolvedValue(account);
    mocks.calendarConfigured.mockReturnValue(false);
    expect(await (await GET()).json()).toEqual({
      data: { enabled: false, sendEnabled: false, account },
    });
    mocks.calendarConfigured.mockReturnValue(true);
    vi.stubEnv("CHAT_TASK_OWNER_IDS", "someone-else");
    mocks.calendarAccount.mockResolvedValue(null);
    expect(await (await GET()).json()).toEqual({
      data: { enabled: false, sendEnabled: false, account: null },
    });
  });

  it("offers the invitation permission only when an invitation could be sent", async () => {
    mocks.calendarAccount.mockResolvedValue(null);
    mocks.allowsInvitations.mockReturnValue(false);
    expect(await (await GET()).json()).toEqual({
      data: { enabled: true, sendEnabled: false, account: null },
    });
    expect(mocks.allowsInvitations).toHaveBeenCalledWith(OWNER);
  });

  it("refuses anonymous requests and hides database errors", async () => {
    mocks.auth.mockResolvedValue({ userId: null });
    const anonymous = await GET();
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("cache-control")).toContain("no-store");
    expect(mocks.calendarAccount).not.toHaveBeenCalled();
    mocks.auth.mockResolvedValue({ userId: OWNER });
    mocks.calendarAccount.mockRejectedValue(
      new Error("connection to 10.0.0.1 refused"),
    );
    const failed = await GET();
    expect(failed.status).toBe(503);
    expect(JSON.stringify(await failed.json())).not.toContain("10.0.0.1");
  });
});

describe("POST /api/calendar", () => {
  it("returns Google's URL and sets a short-lived, host-only nonce cookie", async () => {
    mocks.startCalendarConnection.mockResolvedValue({
      ok: true,
      url: "https://accounts.google.com/o/oauth2/v2/auth?state=x",
      nonce: NONCE,
    });
    const response = await POST(
      mutation("POST", { send: true }, { "sec-fetch-site": "same-origin" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({
      data: { url: "https://accounts.google.com/o/oauth2/v2/auth?state=x" },
    });
    expect(mocks.startCalendarConnection).toHaveBeenCalledWith(OWNER, true);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${COOKIE}=${NONCE}`);
    for (const attribute of [
      /Path=\/(;|$)/,
      /Max-Age=600/,
      /Secure/,
      /HttpOnly/,
      /SameSite=lax/i,
    ])
      expect(cookie).toMatch(attribute);
    expect(cookie).not.toMatch(/Domain=/i);
  });

  it("refuses cross-site, malformed and oversized requests before starting", async () => {
    const statuses = await Promise.all(
      [
        mutation("POST", { send: false }, { origin: "" }),
        mutation(
          "POST",
          { send: false },
          { origin: "https://evil.example.test" },
        ),
        mutation("POST", { send: false }, { origin: "null" }),
        mutation("POST", { send: false }, { "sec-fetch-site": "cross-site" }),
        mutation("POST", { send: false }, { "content-type": "text/plain" }),
        mutation(
          "POST",
          { send: false },
          { "content-type": "application/x-www-form-urlencoded" },
        ),
        mutation("POST", null, {}, "{"),
        mutation(
          "POST",
          null,
          {},
          JSON.stringify({ send: false, pad: "x".repeat(2000) }),
        ),
        mutation("POST", { send: 1 }),
        mutation("POST", { send: false, extra: true }),
        mutation("POST", {}),
        mutation("POST", null),
      ].map(async (request) => (await POST(request)).status),
    );
    expect(statuses).toEqual([
      403, 403, 403, 403, 415, 415, 400, 413, 400, 400, 400, 400,
    ]);
    expect(mocks.startCalendarConnection).not.toHaveBeenCalled();
  });

  it("starts only on the callback's origin, where the nonce cookie comes back", async () => {
    const elsewhere = () =>
      POST(mutation("POST", { send: false }, {}, undefined, ELSEWHERE));
    const refused = await elsewhere();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: `Open SignLoop at ${ORIGIN} to connect Google Calendar.`,
    });
    expect(refused.headers.get("cache-control")).toContain("no-store");
    expect(refused.headers.get("set-cookie")).toBeNull();
    expect(mocks.startCalendarConnection).not.toHaveBeenCalled();

    // Without a configuration there is no other origin to name: the start refuses on its own.
    vi.stubEnv("GOOGLE_CALENDAR_REDIRECT_URI", "");
    mocks.startCalendarConnection.mockResolvedValue({
      ok: false,
      reason: "unavailable",
    });
    const unconfigured = await elsewhere();
    expect(unconfigured.status).toBe(403);
    expect(await unconfigured.json()).toEqual({
      error: "Google Calendar isn't available for this account.",
    });
    expect(mocks.startCalendarConnection).toHaveBeenCalledTimes(1);
  });

  it("maps refusals without detail", async () => {
    for (const [reason, status] of [
      ["connected", 409],
      ["unavailable", 403],
      ["missing", 401],
    ] as const) {
      mocks.startCalendarConnection.mockResolvedValue({ ok: false, reason });
      const response = await POST(mutation("POST", { send: false }));
      expect(response.status).toBe(status);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    mocks.startCalendarConnection.mockRejectedValue(new Error("secret detail"));
    const failed = await POST(mutation("POST", { send: false }));
    expect(failed.status).toBe(503);
    expect(JSON.stringify(await failed.json())).not.toContain("secret detail");
  });

  it("refuses anonymous requests", async () => {
    mocks.auth.mockResolvedValue({ userId: null });
    expect((await POST(mutation("POST", { send: false }))).status).toBe(401);
    expect(mocks.startCalendarConnection).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/calendar", () => {
  it("disconnects the named connection and reports remote revocation", async () => {
    mocks.disconnectCalendar.mockResolvedValue({ revoked: false });
    const response = await DELETE(mutation("DELETE", { id: ID.toUpperCase() }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ data: { revoked: false } });
    expect(mocks.disconnectCalendar).toHaveBeenCalledWith(OWNER, ID);
  });

  it("disconnects from the application's own origin, not only the callback's", async () => {
    mocks.disconnectCalendar.mockResolvedValue({ revoked: true });
    const response = await DELETE(
      mutation("DELETE", { id: ID }, {}, undefined, ELSEWHERE),
    );
    expect(response.status).toBe(200);
    expect(mocks.disconnectCalendar).toHaveBeenCalledWith(OWNER, ID);
  });

  it("works whatever the switches say, and 404s a stale id", async () => {
    vi.stubEnv("CHAT_TASK_CALENDAR", "0");
    mocks.calendarConfigured.mockReturnValue(false);
    vi.stubEnv("GOOGLE_CALENDAR_CLIENT_ID", "");
    mocks.disconnectCalendar.mockResolvedValue(null);
    expect((await DELETE(mutation("DELETE", { id: ID }))).status).toBe(404);
    expect(mocks.disconnectCalendar).toHaveBeenCalledTimes(1);
  });

  it("refuses cross-site and malformed requests", async () => {
    for (const request of [
      mutation("DELETE", { id: ID }, { origin: "https://evil.example.test" }),
      mutation("DELETE", { id: ID }, { "sec-fetch-site": "same-site" }),
    ])
      expect((await DELETE(request)).status).toBe(403);
    for (const body of [
      { id: "x" },
      { id: ID, all: true },
      { connection: ID },
      { id: 7 },
    ])
      expect((await DELETE(mutation("DELETE", body))).status).toBe(400);
    expect(mocks.disconnectCalendar).not.toHaveBeenCalled();
  });
});

describe("GET /api/calendar/callback", () => {
  const location = (response: Response) => response.headers.get("location");

  it("passes the state, code and browser nonce and redirects to settings", async () => {
    mocks.completeCalendarConnection.mockResolvedValue("connected");
    const response = await back(
      `state=${STATE}&code=4%2Fcode&scope=openid`,
      `other=1; ${COOKIE}=${NONCE}`,
    );
    expect(response.status).toBe(303);
    expect(location(response)).toBe(ORIGIN + "/settings?calendar=connected");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("set-cookie")).toMatch(
      new RegExp(`${COOKIE}=;.*Max-Age=0`),
    );
    const [input, signal] = mocks.completeCalendarConnection.mock.calls[0]!;
    expect(input).toEqual({
      userId: OWNER,
      state: STATE,
      code: "4/code",
      error: false,
      nonce: NONCE,
    });
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(warn).not.toHaveBeenCalled();
  });

  it("answers a Google account connected to another owner with its own result", async () => {
    mocks.completeCalendarConnection.mockResolvedValue("in_use");
    const response = await back(`state=${STATE}&code=c`, `${COOKIE}=${NONCE}`);
    expect(response.status).toBe(303);
    expect(location(response)).toBe(ORIGIN + "/settings?calendar=in-use");
    expect(response.headers.get("set-cookie")).toMatch(
      new RegExp(`${COOKIE}=;.*Max-Age=0`),
    );
    expect(warn).toHaveBeenCalledWith(
      "Google Calendar connection not completed:",
      "in_use",
    );
  });

  it("treats errors, repeated parameters and bad cookies as failures without logging them", async () => {
    mocks.completeCalendarConnection.mockResolvedValue("denied");
    const response = await back(
      `state=${STATE}&error=access_denied`,
      `${COOKIE}=${NONCE}`,
    );
    expect(location(response)).toBe(ORIGIN + "/settings?calendar=failed");
    expect(mocks.completeCalendarConnection.mock.calls[0]![0]).toMatchObject({
      error: true,
      code: null,
    });

    await back(
      `state=${STATE}&code=a&code=b`,
      `${COOKIE}=${NONCE}; ${COOKIE}=${NONCE}`,
    );
    expect(mocks.completeCalendarConnection.mock.calls[1]![0]).toMatchObject({
      state: STATE,
      code: null,
      error: true,
      nonce: null,
    });
    await back(`state=${STATE}&state=${STATE}&code=c`, `${COOKIE}=short`);
    expect(mocks.completeCalendarConnection.mock.calls[2]![0]).toMatchObject({
      state: null,
      nonce: null,
    });
    mocks.completeCalendarConnection.mockRejectedValue(
      new Error(`boom ${STATE}`),
    );
    expect(
      location(await back(`state=${STATE}&code=c`, `${COOKIE}=${NONCE}`)),
    ).toBe(ORIGIN + "/settings?calendar=failed");
    const logged = JSON.stringify(warn.mock.calls);
    for (const secret of [STATE, NONCE, "4/code", "access_denied", "boom"])
      expect(logged).not.toContain(secret);
  });

  // Consent A, superseded by consent B in another tab, returns first: its state is
  // unknown, and clearing the shared nonce would make B's callback fail.
  it("leaves the nonce cookie alone when the callback matched no consent of this browser", async () => {
    for (const reason of ["unknown", "invalid"]) {
      mocks.completeCalendarConnection.mockResolvedValue(reason);
      const response = await back(`state=${STATE}&code=c`, `${COOKIE}=${NONCE}`);
      expect(location(response)).toBe(ORIGIN + "/settings?calendar=failed");
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    mocks.auth.mockResolvedValue({ userId: null });
    expect((await back(`state=${STATE}&code=c`, `${COOKIE}=${NONCE}`)).headers.get("set-cookie")).toBeNull();
    // A matched consent that failed still clears its own nonce.
    mocks.auth.mockResolvedValue({ userId: OWNER });
    mocks.completeCalendarConnection.mockResolvedValue("nonce");
    expect((await back(`state=${STATE}&code=c`, `${COOKIE}=${NONCE}`)).headers.get("set-cookie")).toMatch(
      new RegExp(`${COOKIE}=;.*Max-Age=0`),
    );
  });

  it("redirects anonymous or unconfigured callbacks only to this site", async () => {
    mocks.auth.mockResolvedValue({ userId: null });
    expect(location(await back(`state=${STATE}&code=c`))).toBe(
      ORIGIN + "/settings?calendar=failed",
    );
    mocks.auth.mockRejectedValue(new Error("session store down"));
    expect(location(await back(`state=${STATE}&code=c`))).toBe(
      ORIGIN + "/settings?calendar=failed",
    );
    expect(mocks.completeCalendarConnection).not.toHaveBeenCalled();

    mocks.auth.mockResolvedValue({ userId: OWNER });
    vi.stubEnv("GOOGLE_CALENDAR_REDIRECT_URI", "");
    mocks.completeCalendarConnection.mockResolvedValue("unavailable");
    expect(location(await back(`state=${STATE}&code=c`))).toBe(
      "/settings?calendar=failed",
    );
  });
});
