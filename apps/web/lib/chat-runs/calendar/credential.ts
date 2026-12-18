// Server configuration and secret handling for the Google Calendar pilot.
// Nothing here logs, and no plaintext secret or Google subject leaves the server.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const CALLBACK_PATH = "/api/calendar/callback";

export type CalendarCredentials = {
  clientId: string;
  clientSecret: string;
  /** The exact registered redirect URI, sent unchanged to Google. */
  redirectUri: string;
  /** Origin of the redirect URI; the only place the callback sends a browser. */
  origin: string;
  key: Buffer;
};

const KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

/** GOOGLE_CALENDAR_ENCRYPTION_KEY must be the canonical standard base64 of 32
 * random bytes. Placeholders such as a run of one character are refused. */
export function calendarEncryptionKey(): Buffer | null {
  const encoded = process.env.GOOGLE_CALENDAR_ENCRYPTION_KEY ?? "";
  if (!KEY_PATTERN.test(encoded)) return null;
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded) return null;
  // 32 random bytes virtually always hold far more than 16 distinct values.
  if (new Set(key).size < 16) return null;
  return key;
}

function isLoopback(hostname: string) {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

/** HTTPS everywhere; plain HTTP only on a loopback host for local development. */
export function validRedirectUri(value: string): URL | null {
  if (!value || value.length > 512 || value.trim() !== value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  // Only a canonical URI: Google compares it byte for byte with the registration.
  const httpsOk = url.protocol === "https:";
  const devOk = url.protocol === "http:" && isLoopback(url.hostname);
  if (!httpsOk && !devOk) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== CALLBACK_PATH || url.href !== value) return null;
  return url;
}

const CLIENT_ID = /^[A-Za-z0-9._-]{8,256}$/;

/** The full configuration, or null if any part is missing or malformed. */
export function calendarCredentials(): CalendarCredentials | null {
  const clientId = process.env.GOOGLE_CALENDAR_CLIENT_ID ?? "";
  const clientSecret = process.env.GOOGLE_CALENDAR_CLIENT_SECRET ?? "";
  const redirect = validRedirectUri(
    process.env.GOOGLE_CALENDAR_REDIRECT_URI ?? "",
  );
  const key = calendarEncryptionKey();
  if (!CLIENT_ID.test(clientId) || !redirect || !key) return null;
  if (
    clientSecret.length < 8 ||
    clientSecret.length > 256 ||
    /\s/.test(clientSecret)
  )
    return null;
  return {
    clientId,
    clientSecret,
    redirectUri: redirect.href,
    origin: redirect.origin,
    key,
  };
}

function subkey(key: Buffer, purpose: string) {
  return Buffer.from(
    hkdfSync(
      "sha256",
      key,
      Buffer.alloc(0),
      "signloop/calendar/" + purpose,
      32,
    ),
  );
}

const SEALED_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** AES-256-GCM with a random IV: version byte, IV, tag, ciphertext. */
export function sealSecret(key: Buffer, plaintext: string, aad: string) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", subkey(key, "aes-gcm/v1"), iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([
    Buffer.from([SEALED_VERSION]),
    iv,
    cipher.getAuthTag(),
    data,
  ]);
}

/** Returns null for a wrong key, binding, version or any tampering. */
export function openSecret(
  key: Buffer,
  sealed: Buffer | Uint8Array | null | undefined,
  aad: string,
): string | null {
  if (!sealed) return null;
  const bytes = Buffer.from(sealed);
  if (bytes.length <= 1 + IV_BYTES + TAG_BYTES || bytes[0] !== SEALED_VERSION)
    return null;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      subkey(key, "aes-gcm/v1"),
      bytes.subarray(1, 1 + IV_BYTES),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(bytes.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES));
    return Buffer.concat([
      decipher.update(bytes.subarray(1 + IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

/** The organizer rule of the Calendar adapter (google.ts), which refuses any other
 * account address. Keep the two in step. */
const CALENDAR_EMAIL = /^[^\s@<>()[\]",;:\\]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** The lowercased address when the Calendar adapter can use it, else null. A
 * connection is stored only for such an address. */
export function calendarEmail(value: string): string | null {
  const email = value.toLowerCase();
  return email.length <= 254 && CALENDAR_EMAIL.test(email) ? email : null;
}

/** A keyed digest, so the stored value reveals nothing about the Google account. */
export function subjectDigest(key: Buffer, subject: string) {
  return createHmac("sha256", subkey(key, "subject/v1"))
    .update("google:" + subject, "utf8")
    .digest();
}

export function sameDigest(
  a: Buffer | Uint8Array | null | undefined,
  b: Buffer | Uint8Array | null | undefined,
) {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** 256 random bits, unpadded base64url (43 characters). */
export const randomToken = () => randomBytes(32).toString("base64url");
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Unkeyed digest for 256-bit random values (state and browser nonce). */
export const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest();

export const pkceChallenge = (verifier: string) =>
  digest(verifier).toString("base64url");

/** Associated data for a stored token. Changing any bound field makes it unreadable. */
export function tokenBinding(
  field: "access" | "refresh",
  binding: {
    userId: string;
    connectionId: string;
    subjectDigest: Buffer | Uint8Array;
    email: string;
    scope: string;
    send: boolean;
  },
) {
  return JSON.stringify([
    "signloop.calendar.token.v1",
    field,
    binding.userId,
    binding.connectionId,
    Buffer.from(binding.subjectDigest).toString("hex"),
    binding.email,
    binding.scope,
    binding.send,
  ]);
}

export function verifierBinding(
  userId: string,
  stateDigest: Buffer | Uint8Array,
  send: boolean,
) {
  return JSON.stringify([
    "signloop.calendar.verifier.v1",
    userId,
    Buffer.from(stateDigest).toString("hex"),
    send,
  ]);
}
