import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { completeCalendarConnection } from "@/lib/chat-runs/calendar/connection";
import {
  readNonceCookie,
  settingsRedirect,
} from "@/lib/chat-runs/calendar/oauth-http";

/** Upper bound for the whole callback, including any cleanup revocation. */
const CALLBACK_DEADLINE_MS = 30_000;

/** Google's redirect after consent. It only ever answers with a redirect to
 * this application's settings page, and never logs codes, state, identities,
 * upstream bodies or exceptions. */
export async function GET(request: Request) {
  let userId: string;
  // Without a session nothing here matched a consent, so a nonce stays for its own flow.
  try {
    const owner = await requireUserId();
    if (owner instanceof NextResponse) return settingsRedirect("failed", true);
    userId = owner.userId;
  } catch {
    return settingsRedirect("failed", true);
  }
  const params = new URL(request.url).searchParams;
  // Exactly zero or one of each; a repeated parameter is refused.
  const single = (name: string) => {
    const values = params.getAll(name);
    return values.length === 1 ? values[0]! : values.length ? undefined : null;
  };
  const state = single("state");
  const code = single("code");
  const error = single("error");
  let reason: string;
  try {
    reason = await completeCalendarConnection(
      {
        userId,
        state: state ?? null,
        code: code ?? null,
        error: error !== null || code === undefined,
        nonce: readNonceCookie(request),
      },
      // Not the request's signal: cleanup must finish even if the browser leaves.
      AbortSignal.timeout(CALLBACK_DEADLINE_MS),
    );
  } catch {
    reason = "error";
  }
  if (reason === "connected") return settingsRedirect("connected");
  // `reason` comes from a fixed set of words; nothing request-derived is logged.
  console.warn("Google Calendar connection not completed:", reason);
  // An older or forged redirect must not clear a newer consent's nonce.
  return settingsRedirect(
    reason === "in_use" ? "in-use" : "failed",
    reason === "unknown" || reason === "invalid",
  );
}
