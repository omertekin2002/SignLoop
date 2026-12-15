import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import {
  allowsInvitations,
  calendarAccount,
  calendarConfigured,
  disconnectCalendar,
  startCalendarConnection,
} from "@/lib/chat-runs/calendar/connection";
import {
  calendarJson,
  otherConsentOrigin,
  readStrictBody,
  sameOriginMutation,
  setNonceCookie,
} from "@/lib/chat-runs/calendar/oauth-http";
import { taskCalendarEnabled } from "@/lib/chat-runs/policy";
import { isUuid } from "@/lib/utils";

const unauthorized = () => calendarJson({ error: "Unauthorized" }, 401);
const crossSite = () =>
  calendarJson({ error: "This request must come from SignLoop." }, 403);
const unavailable = () =>
  calendarJson(
    {
      error: "Unable to reach the calendar connection right now. Please retry.",
    },
    503,
  );

/** Whether the owner may connect, and their current connection. The account is
 * read even when the feature is off, so an existing connection can be removed. */
export async function GET() {
  const owner = await requireUserId();
  if (owner instanceof NextResponse) return unauthorized();
  const { userId } = owner;
  const enabled = calendarConfigured() && taskCalendarEnabled(userId);
  // The invitation permission is offered only when an invitation could be sent.
  const sendEnabled = enabled && allowsInvitations(userId);
  try {
    const account = await calendarAccount(userId);
    return calendarJson({ data: { enabled, sendEnabled, account } });
  } catch {
    return unavailable();
  }
}

/** Starts a consent: `{ "send": boolean }` returns Google's consent URL and sets
 * the browser nonce the callback checks. Only from the callback's own origin,
 * the one host the nonce cookie returns to. */
export async function POST(request: Request) {
  const owner = await requireUserId();
  if (owner instanceof NextResponse) return unauthorized();
  if (!sameOriginMutation(request)) return crossSite();
  const origin = otherConsentOrigin(request);
  if (origin)
    return calendarJson(
      { error: `Open SignLoop at ${origin} to connect Google Calendar.` },
      403,
    );
  const body = await readStrictBody(request, ["send"]);
  if (body instanceof NextResponse) return body;
  if (typeof body.send !== "boolean")
    return calendarJson({ error: "Invalid request." }, 400);
  let start: Awaited<ReturnType<typeof startCalendarConnection>>;
  try {
    start = await startCalendarConnection(owner.userId, body.send);
  } catch {
    return unavailable();
  }
  if (!start.ok) {
    switch (start.reason) {
      case "connected":
        return calendarJson(
          {
            error: "Disconnect the current Google Calendar first.",
            code: "connected",
          },
          409,
        );
      case "missing":
        return unauthorized();
      default:
        return calendarJson(
          { error: "Google Calendar isn't available for this account." },
          403,
        );
    }
  }
  const response = calendarJson({ data: { url: start.url } });
  setNonceCookie(response, start.nonce);
  return response;
}

/** Disconnects `{ "id": connectionId }` whatever the feature switches say. The
 * local removal stands even if Google cannot confirm revocation. */
export async function DELETE(request: Request) {
  const owner = await requireUserId();
  if (owner instanceof NextResponse) return unauthorized();
  if (!sameOriginMutation(request)) return crossSite();
  const body = await readStrictBody(request, ["id"]);
  if (body instanceof NextResponse) return body;
  if (!isUuid(body.id)) return calendarJson({ error: "Invalid request." }, 400);
  let result: Awaited<ReturnType<typeof disconnectCalendar>>;
  try {
    result = await disconnectCalendar(owner.userId, body.id.toLowerCase());
  } catch {
    return unavailable();
  }
  if (!result)
    return calendarJson(
      { error: "This calendar connection no longer exists." },
      404,
    );
  return calendarJson({ data: { revoked: result.revoked } });
}
