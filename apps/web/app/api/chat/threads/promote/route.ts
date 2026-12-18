import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { parseBoundedJsonRequest } from "@/lib/chat-policy";
import { canStartTask } from "@/lib/chat-runs/policy";
import {
  promoteTemporaryThreadForUser,
  validatePromotedTranscript,
} from "@/lib/chat-runs/promote";
import { RunError } from "@/lib/chat-runs/store";

const headers = { "Cache-Control": "private, no-store" };
const refuse = (error: string, status: number) =>
  NextResponse.json({ error }, { status, headers });

export async function POST(request: Request) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;
  if (!canStartTask(userId))
    return refuse("Saving temporary conversations is unavailable.", 403);
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
    "application/json"
  )
    return refuse("Send a JSON request.", 415);

  const body = await parseBoundedJsonRequest<unknown>(request);
  if (!body.ok) return refuse(body.error, body.status);
  const validated = validatePromotedTranscript(body.value);
  if (!validated.ok) return refuse(validated.error, validated.status);
  const { promotionId, title, messages } = validated;
  try {
    const data = await promoteTemporaryThreadForUser({
      userId,
      promotionId,
      title,
      messages,
      signal: request.signal,
    });
    return NextResponse.json({ data }, { status: 201, headers });
  } catch (error) {
    if (error instanceof RunError && error.code === "conflict")
      return refuse("This save request has already been used.", 409);
    // Database exceptions may include user text.
    return refuse("Could not save this conversation. Please try again.", 503);
  }
}
