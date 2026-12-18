import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  calendarCredentials,
  calendarEmail,
  calendarEncryptionKey,
  digest,
  openSecret,
  pkceChallenge,
  randomToken,
  sealSecret,
  subjectDigest,
  TOKEN_PATTERN,
  tokenBinding,
  validRedirectUri,
  verifierBinding,
} from "./credential";

const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const KEY = randomBytes(32).toString("base64");

/** Same bytes, but with non-zero padding bits in the last character. */
function nonCanonical(key: string) {
  const index = ALPHABET.indexOf(key[42]!);
  return key.slice(0, 42) + ALPHABET[index | 1]! + "=";
}

function configure(overrides: Record<string, string> = {}) {
  const values = {
    GOOGLE_CALENDAR_CLIENT_ID: "calendar-client.apps.example.test",
    GOOGLE_CALENDAR_CLIENT_SECRET: "synthetic-client-secret",
    GOOGLE_CALENDAR_REDIRECT_URI:
      "https://app.example.test/api/calendar/callback",
    GOOGLE_CALENDAR_ENCRYPTION_KEY: KEY,
    ...overrides,
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
}

const binding = {
  userId: "owner-1",
  connectionId: "8a1c6d1e-8f4b-4c55-9f0e-0c7e4a2b9d10",
  subjectDigest: Buffer.alloc(32, 7),
  email: "person@example.test",
  scope: "email openid",
  send: false,
};

afterEach(() => vi.unstubAllEnvs());

describe("calendar configuration", () => {
  it("accepts only the canonical standard base64 of 32 random bytes", () => {
    configure();
    expect(calendarEncryptionKey()).toHaveLength(32);
    const rejected = [
      "",
      KEY.slice(0, -1),
      KEY + "=",
      " " + KEY,
      nonCanonical(KEY) === KEY ? "" : nonCanonical(KEY),
      randomBytes(31).toString("base64"),
      randomBytes(33).toString("base64"),
      randomBytes(32).toString("base64url"),
      randomBytes(32).toString("hex"),
      Buffer.alloc(32).toString("base64"),
      Buffer.alloc(32, 0x41).toString("base64"),
    ];
    for (const value of rejected) {
      vi.stubEnv("GOOGLE_CALENDAR_ENCRYPTION_KEY", value);
      expect(calendarEncryptionKey()).toBeNull();
      expect(calendarCredentials()).toBeNull();
    }
  });

  it("accepts an exact HTTPS callback, or HTTP on a loopback host", () => {
    for (const uri of [
      "https://app.example.test/api/calendar/callback",
      "https://app.example.test:8443/api/calendar/callback",
      "http://localhost:3000/api/calendar/callback",
      "http://127.0.0.1:3000/api/calendar/callback",
    ])
      expect(validRedirectUri(uri)?.href).toBe(uri);
    for (const uri of [
      "",
      "http://app.example.test/api/calendar/callback",
      "https://app.example.test/api/calendar/callback/",
      "https://app.example.test/api/calendar/other",
      "https://app.example.test/api/calendar/callback?next=/",
      "https://app.example.test/api/calendar/callback#x",
      "https://user:pass@app.example.test/api/calendar/callback",
      "https://App.example.test/api/calendar/callback",
      " https://app.example.test/api/calendar/callback",
      "javascript:alert(1)",
    ])
      expect(validRedirectUri(uri)).toBeNull();
  });

  it("is complete only with every variable well formed", () => {
    configure();
    expect(calendarCredentials()).toMatchObject({
      clientId: "calendar-client.apps.example.test",
      redirectUri: "https://app.example.test/api/calendar/callback",
      origin: "https://app.example.test",
    });
    for (const [name, value] of [
      ["GOOGLE_CALENDAR_CLIENT_ID", ""],
      ["GOOGLE_CALENDAR_CLIENT_ID", "client id"],
      ["GOOGLE_CALENDAR_CLIENT_SECRET", ""],
      ["GOOGLE_CALENDAR_CLIENT_SECRET", "has a space"],
      ["GOOGLE_CALENDAR_REDIRECT_URI", "https://app.example.test/settings"],
    ] as const) {
      configure({ [name]: value });
      expect(calendarCredentials()).toBeNull();
    }
  });
});

describe("calendar account address", () => {
  it("accepts, lowercased, only an address the Calendar adapter can send from", () => {
    expect(calendarEmail("person@example.test")).toBe("person@example.test");
    expect(calendarEmail("Person.Name+tag@Mail.Example.COM")).toBe(
      "person.name+tag@mail.example.com",
    );
    // 64 characters before the @ and 254 in all are the limits.
    const longest = "a".repeat(64) + "@" + "b".repeat(184) + ".test";
    expect(longest).toHaveLength(254);
    expect(calendarEmail(longest)).toBe(longest);
    for (const value of [
      longest.replace("@", "b@"),
      "a".repeat(64) + "@" + "b".repeat(185) + ".test",
      "a".repeat(65) + "@example.test",
      "person@localhost",
      "person@[192.0.2.1]",
      '"quoted"@example.test',
      "a,b@example.test",
      "per son@example.test",
      "person@@example.test",
      "person@exa_mple.test",
      "person@bücher.example",
      "person@example.test.",
      "@example.test",
      "",
    ])
      expect(calendarEmail(value)).toBeNull();
  });
});

describe("calendar secrets", () => {
  const key = Buffer.from(KEY, "base64");

  it("round-trips through AES-256-GCM without exposing the plaintext", () => {
    const aad = tokenBinding("refresh", binding);
    const sealed = sealSecret(key, "1//synthetic-refresh-token", aad);
    expect(sealed[0]).toBe(1);
    expect(sealed.toString("latin1")).not.toContain("synthetic-refresh-token");
    expect(openSecret(key, sealed, aad)).toBe("1//synthetic-refresh-token");
    // A fresh IV each time.
    expect(sealSecret(key, "1//synthetic-refresh-token", aad)).not.toEqual(
      sealed,
    );
  });

  it("refuses another binding, key, version or any changed byte", () => {
    const aad = tokenBinding("refresh", binding);
    const sealed = sealSecret(key, "secret", aad);
    expect(openSecret(key, sealed, tokenBinding("access", binding))).toBeNull();
    for (const changed of [
      { ...binding, userId: "owner-2" },
      { ...binding, connectionId: "9a1c6d1e-8f4b-4c55-9f0e-0c7e4a2b9d10" },
      { ...binding, subjectDigest: Buffer.alloc(32, 8) },
      { ...binding, email: "other@example.test" },
      { ...binding, scope: "email openid extra" },
      { ...binding, send: true },
    ])
      expect(
        openSecret(key, sealed, tokenBinding("refresh", changed)),
      ).toBeNull();
    expect(openSecret(randomBytes(32), sealed, aad)).toBeNull();
    for (let index = 0; index < sealed.length; index++) {
      const tampered = Buffer.from(sealed);
      tampered[index] = (tampered[index] ?? 0) ^ 1;
      expect(openSecret(key, tampered, aad)).toBeNull();
    }
    expect(openSecret(key, sealed.subarray(0, 29), aad)).toBeNull();
    expect(openSecret(key, null, aad)).toBeNull();
  });

  it("binds a PKCE verifier to its owner, state and permission", () => {
    const state = digest(randomToken());
    const aad = verifierBinding("owner-1", state, false);
    const sealed = sealSecret(key, "verifier", aad);
    expect(
      openSecret(key, sealed, verifierBinding("owner-2", state, false)),
    ).toBeNull();
    expect(
      openSecret(key, sealed, verifierBinding("owner-1", state, true)),
    ).toBeNull();
    expect(
      openSecret(
        key,
        sealed,
        verifierBinding("owner-1", digest(randomToken()), false),
      ),
    ).toBeNull();
    expect(openSecret(key, sealed, aad)).toBe("verifier");
  });

  it("keeps only a keyed digest of the Google subject", () => {
    const first = subjectDigest(key, "109876543210987654321");
    expect(first).toHaveLength(32);
    expect(subjectDigest(key, "109876543210987654321")).toEqual(first);
    expect(subjectDigest(randomBytes(32), "109876543210987654321")).not.toEqual(
      first,
    );
    expect(subjectDigest(key, "109876543210987654322")).not.toEqual(first);
  });

  it("makes 256-bit tokens and S256 challenges", () => {
    const token = randomToken();
    expect(token).toMatch(TOKEN_PATTERN);
    expect(randomToken()).not.toBe(token);
    // RFC 7636 appendix B.
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
});
