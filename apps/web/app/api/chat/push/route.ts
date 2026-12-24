import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUserId } from "@/lib/api-auth";
import { parseBoundedJsonRequest } from "@/lib/chat-policy";
import { taskJson } from "@/lib/chat-runs/http";
import { turnPushEnabled } from "@/lib/chat-runs/policy";
import { configuredVapidKeys, pushSubscriptionSchema } from "@/lib/push";
import { removePushSubscription, savePushSubscription } from "@/lib/push-store";

// Notifications in the browser that asks (Web Push). A refused permission never reaches the server.

const OFF = "Notifications are not available.";
const UNAVAILABLE = "Notifications could not be changed. Please try again.";

async function owned(
  request: Request | null,
  work: (userId: string, body: unknown) => Promise<Response>,
): Promise<Response> {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  let body: unknown;
  if (request) {
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      return taskJson({ error: "Send JSON." }, 415);
    const parsed = await parseBoundedJsonRequest<unknown>(request, 8 * 1024, request.signal);
    if (!parsed.ok) return taskJson({ error: parsed.error }, parsed.status);
    body = parsed.value;
  }
  try {
    return await work(authed.userId, body);
  } catch (error) {
    // The error may carry an endpoint, which is a credential.
    console.error("Push subscription failed", {
      name: error instanceof Error ? error.name : "unknown",
    });
    return taskJson({ error: UNAVAILABLE }, 503);
  }
}

/** The key a browser subscribes with. */
export const GET = () =>
  owned(null, async (userId) => {
    const keys = turnPushEnabled(userId) ? configuredVapidKeys() : null;
    return keys
      ? taskJson({ publicKey: keys.publicKey.toString("base64url") })
      : taskJson({ error: OFF }, 404);
  });

export const POST = (request: Request) =>
  owned(request, async (userId, body) => {
    if (!turnPushEnabled(userId) || !configuredVapidKeys()) return taskJson({ error: OFF }, 404);
    const subscription = pushSubscriptionSchema.safeParse(body);
    if (!subscription.success)
      return taskJson({ error: "This browser’s push service is not supported." }, 400);
    return (await savePushSubscription(userId, subscription.data))
      ? taskJson({ ok: true })
      : taskJson({ error: "Unauthorized" }, 401);
  });

const removal = z.object({ endpoint: z.string().max(2_048) });

/** Always possible, whatever the switches say. */
export const DELETE = (request: Request) =>
  owned(request, async (userId, body) => {
    const subscription = removal.safeParse(body);
    if (!subscription.success) return taskJson({ error: "Invalid request." }, 400);
    const { endpoint } = subscription.data;
    await removePushSubscription(
      userId,
      URL.canParse(endpoint) ? new URL(endpoint).href : endpoint,
    );
    return taskJson({ ok: true });
  });
