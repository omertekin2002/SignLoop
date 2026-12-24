import { createPublicKey, verify } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  configuredVapidKeys,
  encryptPush,
  isPushEndpoint,
  pushSubscriptionSchema,
  sendPush,
  vapidAuthorization,
  vapidKeys,
} from "./push";

// RFC 8291, section 5 and appendix A.
const RFC_BODY =
  "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";
const RECEIVER = {
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};
// RFC 8292, section 2.4.
const RFC_TOKEN =
  "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_HLGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA";
const RFC_KEY = "BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs";

const bytes = (text: string) => Buffer.from(text, "base64url");
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";
const keys = vapidKeys("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "mailto:push@example.com")!;
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** As a push service checks the token of an Authorization header. */
function readVapid(header: string) {
  const [, token, key] = /^vapid t=(\S+), k=(\S+)$/.exec(header)!;
  const [head, claims, signature] = token!.split(".");
  const point = bytes(key!);
  const publicKey = createPublicKey({
    format: "jwk",
    key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") },
  });
  return {
    head: JSON.parse(bytes(head!).toString()),
    claims: JSON.parse(bytes(claims!).toString()),
    key,
    valid: verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, bytes(signature!)),
  };
}

it("encrypts the example of RFC 8291 to the same bytes", () => {
  const body = encryptPush("When I grow up, I want to be a watermelon", RECEIVER, {
    privateKey: bytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
    salt: bytes("DGv6ra1nlYgDCS1FRnbzlw"),
  });
  expect(body.toString("base64url")).toBe(RFC_BODY);
});

it("never encrypts two messages with the same key or salt", () => {
  const [one, two] = [encryptPush("Hi", RECEIVER), encryptPush("Hi", RECEIVER)];
  expect(one.subarray(0, 16)).not.toEqual(two.subarray(0, 16));
  expect(one.subarray(21, 86)).not.toEqual(two.subarray(21, 86));
});

it("signs tokens as the example of RFC 8292 is signed", () => {
  // The check itself is right: it accepts the RFC's own token.
  expect(readVapid(`vapid t=${RFC_TOKEN}, k=${RFC_KEY}`)).toEqual({
    head: { typ: "JWT", alg: "ES256" },
    claims: { aud: "https://push.example.net", exp: 1453523768, sub: "mailto:push@example.com" },
    key: RFC_KEY,
    valid: true,
  });
  const now = Date.now();
  const ours = readVapid(vapidAuthorization(ENDPOINT, keys, now));
  expect(ours).toMatchObject({
    head: { typ: "JWT", alg: "ES256" },
    claims: { aud: "https://fcm.googleapis.com", sub: "mailto:push@example.com" },
    key: keys.publicKey.toString("base64url"),
    valid: true,
  });
  expect(ours.claims.exp * 1000 - now).toBeGreaterThan(3_600_000);
  expect(ours.claims.exp * 1000 - now).toBeLessThanOrEqual(24 * 3_600_000);
});

it("takes its key from the environment, and does without one", () => {
  vi.stubEnv("WEB_PUSH_VAPID_PRIVATE_KEY", "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw");
  vi.stubEnv("WEB_PUSH_SUBJECT", "mailto:push@example.com");
  expect(configuredVapidKeys()).toEqual(keys);
  for (const [key, subject] of [
    ["", "mailto:push@example.com"],
    ["AAAA", "mailto:push@example.com".replace("mailto:", "")],
    [Buffer.alloc(32).toString("base64url"), "mailto:push@example.com"],
    [Buffer.alloc(33, 1).toString("base64url"), "mailto:push@example.com"],
    ["yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", ""],
    ["yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "http://signloop.example"],
  ]) {
    vi.stubEnv("WEB_PUSH_VAPID_PRIVATE_KEY", key);
    vi.stubEnv("WEB_PUSH_SUBJECT", subject);
    expect(configuredVapidKeys(), `${key} ${subject}`).toBeNull();
  }
  // Node writes a key whose first byte is zero one byte shorter.
  expect(vapidKeys(Buffer.alloc(31, 7).toString("base64url"), "https://signloop.example")!.privateKey).toHaveLength(32);
});

it.each([
  ENDPOINT,
  "https://updates.push.services.mozilla.com/wpush/v2/abc",
  "https://web.push.apple.com/abc",
  "https://api.push.apple.com/abc",
  "https://wns2-par02p.notify.windows.com/w/?token=abc",
])("sends to %s", (endpoint) => expect(isPushEndpoint(endpoint)).toBe(true));

it.each([
  "http://fcm.googleapis.com/fcm/send/abc",
  "https://fcm.googleapis.com:8443/abc",
  "https://user@fcm.googleapis.com/abc",
  "https://fcm.googleapis.com.evil.example/abc",
  "https://evilpush.apple.com/abc",
  "https://notify.windows.com/abc",
  "https://127.0.0.1/abc",
  "https://localhost/abc",
  "https://push.example.net/abc",
  "https://fcm.googleapis.com@evil.example/",
  "nonsense",
  `https://fcm.googleapis.com/${"a".repeat(2_100)}`,
])("refuses %s", async (endpoint) => {
  expect(isPushEndpoint(endpoint)).toBe(false);
  expect(pushSubscriptionSchema.safeParse({ endpoint, keys: RECEIVER }).success).toBe(false);
  // Also one that a row should never have held.
  expect(await sendPush({ endpoint, keys: RECEIVER }, "Hi", { keys, ttlSeconds: 60, topic: "t", timeoutMs: 1_000 })).toBe("failed");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("accepts what a browser gives, and refuses keys that encrypt nothing", () => {
  const given = { endpoint: ENDPOINT, expirationTime: null, keys: RECEIVER };
  expect(pushSubscriptionSchema.parse(given)).toEqual({ endpoint: ENDPOINT, keys: RECEIVER });
  const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
  for (const bad of [{ ...RECEIVER, p256dh: offCurve }, { ...RECEIVER, p256dh: "abc" }, { ...RECEIVER, auth: "abc" }, {}])
    expect(pushSubscriptionSchema.safeParse({ endpoint: ENDPOINT, keys: bad }).success).toBe(false);
});

it("sends one encrypted request, follows no redirect and says what came of it", async () => {
  const options = { keys, ttlSeconds: 86_400, topic: "11e3e947-f71f-4ecd-a901-adbf24edbb8a", timeoutMs: 5_000 };
  const send = () => sendPush({ endpoint: ENDPOINT, keys: RECEIVER }, '{"body":"Your reply is ready"}', options);
  expect(await send()).toBe("sent");
  expect(fetchMock).toHaveBeenCalledOnce();
  const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit & { headers: Record<string, string> }];
  expect(url).toBe(ENDPOINT);
  expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { TTL: "86400", "Content-Encoding": "aes128gcm" } });
  expect(init.signal).toBeInstanceOf(AbortSignal);
  expect(readVapid(init.headers.Authorization!).valid).toBe(true);
  // The service learns neither the words nor which chat they are about.
  expect(init.headers.Topic).toMatch(/^[\w-]{32}$/);
  expect(JSON.stringify(init.headers)).not.toContain("11e3e947");
  expect(Buffer.from(init.body as Uint8Array).toString("latin1")).not.toContain("ready");

  for (const [status, outcome] of [[404, "gone"], [410, "gone"], [403, "failed"], [500, "failed"]] as const) {
    fetchMock.mockResolvedValueOnce(new Response(null, { status }));
    expect(await send(), String(status)).toBe(outcome);
  }
  fetchMock.mockRejectedValueOnce(new TypeError("redirect"));
  expect(await send()).toBe("failed");
  const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
  expect(logged).not.toContain("googleapis");
  expect(logged).not.toContain("ready");
});
