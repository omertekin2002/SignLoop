import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { taskJson } from "@/lib/chat-runs/http";
import { readActivity } from "@/lib/chat-turns/seen";

/** Which chats are at work, wait for their owner or hold something new. The list's page asks again
 * and again (components/use-thread-activity.ts), so this reads far less than the list. */
export async function GET() {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  try {
    return taskJson({ data: await readActivity(authed.userId) });
  } catch (error) {
    console.error("Chat activity failed", {
      name: error instanceof Error ? error.name : "unknown",
    });
    return taskJson({ error: "Chat activity is temporarily unavailable." }, 503);
  }
}
