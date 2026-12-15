// HTTP boundary helpers for the calendar connection routes.
import { NextResponse } from "next/server";
import { parseBoundedJsonRequest } from "@/lib/chat-policy";
import { isRecord } from "@/lib/utils";
import { calendarCredentials, TOKEN_PATTERN } from "./credential";

/** Short-lived browser nonce for one consent. `__Host-` pins it to this exact
 * origin (Secure, Path=/, no Domain); Lax still sends it on Google's
 * top-level redirect back to the callback. */
export const NONCE_COOKIE = "__Host-signloop-calendar";
export const NONCE_MAX_AGE_SECONDS = 600;

export const calendarHeaders = {
  "Cache-Control": "private, no-store, no-transform",
  "X-Content-Type-Options": "nosniff",
};

export const calendarJson = (value: unknown, status = 200) =>
  NextResponse.json(value, { status, headers: calendarHeaders });

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: "lax" as const,
  path: "/",
};

export function setNonceCookie(response: NextResponse, nonce: string) {
  response.cookies.set({
    name: NONCE_COOKIE,
    value: nonce,
    maxAge: NONCE_MAX_AGE_SECONDS,
    ...COOKIE_OPTIONS,
  });
}

export function clearNonceCookie(response: NextResponse) {
  response.cookies.set({
    name: NONCE_COOKIE,
    value: "",
    maxAge: 0,
    ...COOKIE_OPTIONS,
  });
}

/** The nonce from the request's cookies, or null when absent, repeated or malformed. */
export function readNonceCookie(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  const values = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(NONCE_COOKIE + "="))
    .map((part) => part.slice(NONCE_COOKIE.length + 1));
  return values.length === 1 && TOKEN_PATTERN.test(values[0]!)
    ? values[0]!
    : null;
}

/** Mutations must come from this application's own pages: an exact Origin
 * (the request's own, or the configured callback's) and no cross-site fetch. */
export function sameOriginMutation(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return false;
  const allowed = new Set<string>();
  try {
    allowed.add(new URL(request.url).origin);
  } catch {
    return false;
  }
  const configured = calendarCredentials();
  if (configured) allowed.add(configured.origin);
  return allowed.has(origin);
}

/** A consent can start only on the callback's own origin: the browser nonce is
 * a `__Host-` cookie, so Google's redirect brings it back only to the host that
 * set it. Returns the origin to open instead, or null when the request's Origin
 * is that one or nothing is configured (the start then refuses on its own). */
export function otherConsentOrigin(request: Request): string | null {
  const configured = calendarCredentials();
  if (!configured || request.headers.get("origin") === configured.origin)
    return null;
  return configured.origin;
}

/** A small JSON object with exactly the given keys, or an error response. */
export async function readStrictBody(
  request: Request,
  keys: readonly string[],
): Promise<Record<string, unknown> | NextResponse> {
  const type = request.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (type !== "application/json")
    return calendarJson({ error: "Send a JSON body." }, 415);
  const body = await parseBoundedJsonRequest<unknown>(
    request,
    1024,
    request.signal,
  );
  if (!body.ok) return calendarJson({ error: "Invalid request." }, body.status);
  const value = body.value;
  if (
    !isRecord(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  )
    return calendarJson({ error: "Invalid request." }, 400);
  return value;
}

/** The callback only ever sends the browser to this application's settings.
 * `in-use`: the Google account is connected to another SignLoop account.
 * `keepNonce`: the callback matched no consent of this browser's (an unknown or
 * malformed state), so the nonce cookie may belong to a newer consent started
 * in another tab and must survive. It expires on its own. */
export function settingsRedirect(
  outcome: "connected" | "failed" | "in-use",
  keepNonce = false,
) {
  const path = "/settings?calendar=" + outcome;
  const configured = calendarCredentials();
  const response = new NextResponse(null, {
    status: 303,
    headers: {
      ...calendarHeaders,
      Location: configured ? new URL(path, configured.origin).href : path,
      "Referrer-Policy": "no-referrer",
    },
  });
  if (!keepNonce) clearNonceCookie(response);
  return response;
}
