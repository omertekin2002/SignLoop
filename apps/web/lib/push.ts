import {
  createCipheriv,
  createECDH,
  createHash,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";
import { z } from "zod";

// Web Push from Node's own crypto: a message is encrypted for one browser (RFC 8291, with the
// aes128gcm coding of RFC 8188) and signed as SignLoop's (VAPID, RFC 8292). Node only.

const CURVE = "prime256v1";
const RECORD_SIZE = 4096;
/** RFC 8292 allows a token at most 24 hours. */
const TOKEN_SECONDS = 12 * 3_600;

const bytes = (text: string) => Buffer.from(text, "base64url");
const text = (data: Uint8Array) => Buffer.from(data).toString("base64url");

/** The services behind the browsers' own subscriptions, by exact host or by the domain they are under. */
const SERVICES = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"];
const SERVICE_DOMAINS = [".push.apple.com", ".notify.windows.com"];

/** Whether an address is one of a known push service. The server sends requests nowhere else. */
export function isPushEndpoint(endpoint: string): boolean {
  if (endpoint.length > 2_048 || !URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    (SERVICES.includes(url.hostname) ||
      SERVICE_DOMAINS.some((domain) => url.hostname.endsWith(domain)))
  );
}

/** The address as requests go to it: without a fragment, which no request carries, and written as the
 * URL parser writes it. One browser then has one address. */
export function pushAddress(endpoint: string): string {
  const url = new URL(endpoint);
  url.hash = "";
  // Also drops a "?" with nothing behind it.
  if (!url.search) url.search = "";
  return url.href;
}

/** A point on the curve, uncompressed, as browsers give it. */
function isPublicKey(key: string): boolean {
  const point = bytes(key);
  if (point.length !== 65 || point[0] !== 4) return false;
  try {
    const own = createECDH(CURVE);
    own.generateKeys();
    own.computeSecret(point);
    return true;
  } catch {
    return false;
  }
}

/** What `PushSubscription.toJSON()` holds that a server needs. */
export const pushSubscriptionSchema = z.object({
  endpoint: z
    .string()
    .refine(isPushEndpoint)
    .transform(pushAddress),
  keys: z.object({
    p256dh: z.string().max(100).refine(isPublicKey),
    auth: z.string().max(40).refine((key) => bytes(key).length === 16),
  }),
});
export type PushSubscriptionKeys = z.output<typeof pushSubscriptionSchema>;

export type VapidKeys = { privateKey: Buffer; publicKey: Buffer; subject: string };

export function vapidKeys(privateKey: string, subject: string): VapidKeys | null {
  const scalar = bytes(privateKey);
  if (!scalar.length || scalar.length > 32) return null;
  if (!/^(?:mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(subject)) return null;
  try {
    const pair = createECDH(CURVE);
    pair.setPrivateKey(scalar);
    return {
      privateKey: Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]),
      publicKey: pair.getPublicKey(),
      subject,
    };
  } catch {
    return null;
  }
}

/** SignLoop's key, or null when this deployment has none and so cannot send. */
export const configuredVapidKeys = () =>
  vapidKeys(
    process.env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim() ?? "",
    process.env.WEB_PUSH_SUBJECT?.trim() ?? "",
  );

/** The Authorization header that names SignLoop to the push service of `endpoint`. */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  now = Date.now(),
): string {
  const json = (value: object) => text(Buffer.from(JSON.stringify(value)));
  const claims = [
    json({ typ: "JWT", alg: "ES256" }),
    json({
      aud: new URL(endpoint).origin,
      exp: Math.floor(now / 1_000) + TOKEN_SECONDS,
      sub: keys.subject,
    }),
  ].join(".");
  const { privateKey, publicKey } = keys;
  const key = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: text(privateKey),
      x: text(publicKey.subarray(1, 33)),
      y: text(publicKey.subarray(33)),
    },
  });
  const signature = sign("sha256", Buffer.from(claims), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${claims}.${text(signature)}, k=${text(publicKey)}`;
}

const derive = (secret: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) =>
  Buffer.from(hkdfSync("sha256", secret, salt, info, length));

/** One message for one browser, as the body of the request. `fixed` is for the RFC's example. */
export function encryptPush(
  payload: string,
  { p256dh, auth }: PushSubscriptionKeys["keys"],
  fixed?: { privateKey: Buffer; salt: Buffer },
): Buffer {
  const own = createECDH(CURVE);
  if (fixed) own.setPrivateKey(fixed.privateKey);
  else own.generateKeys();
  const salt = fixed?.salt ?? randomBytes(16);
  const publicKey = own.getPublicKey();
  const receiver = bytes(p256dh);
  const secret = derive(
    own.computeSecret(receiver),
    bytes(auth),
    Buffer.concat([Buffer.from("WebPush: info\0"), receiver, publicKey]),
    32,
  );
  const key = derive(secret, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = derive(secret, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  // 2 marks the last record, and here the only one.
  const body = [cipher.update(payload, "utf8"), cipher.update(Buffer.from([2])), cipher.final()];
  const size = Buffer.alloc(4);
  size.writeUInt32BE(RECORD_SIZE);
  return Buffer.concat([
    salt,
    size,
    Buffer.from([publicKey.length]),
    publicKey,
    ...body,
    cipher.getAuthTag(),
  ]);
}

export type PushOutcome =
  | "sent"
  /** The browser has ended this subscription. */
  | "gone"
  | "failed";

/** Send one message once. Never throws, and logs nothing about the message or its receiver. */
export async function sendPush(
  subscription: PushSubscriptionKeys,
  payload: string,
  options: { keys: VapidKeys; ttlSeconds: number; topic: string; timeoutMs: number },
): Promise<PushOutcome> {
  const { endpoint } = subscription;
  if (!isPushEndpoint(endpoint)) return "failed";
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: vapidAuthorization(endpoint, options.keys),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(options.ttlSeconds),
        // A newer message about the same chat takes the place of one not delivered yet.
        Topic: createHash("sha256").update(options.topic).digest("base64url").slice(0, 32),
      },
      body: new Uint8Array(encryptPush(payload, subscription.keys)),
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    await response.body?.cancel().catch(() => {});
    if (response.ok) return "sent";
    if (response.status === 404 || response.status === 410) return "gone";
    console.error("Push message refused", { status: response.status });
  } catch {
    console.error("Push service unavailable");
  }
  return "failed";
}
