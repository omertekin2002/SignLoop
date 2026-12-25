import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { isUuid } from "@/lib/utils";
import { admissionRejectedResponse } from "@/lib/chat-admission";
import { rateLimitHeaders, type AccountQuota } from "@/lib/inference-policy";
import type { RunReceipt } from "./types";
import { RunError } from "./store";

export const privateHeaders = {
  "Cache-Control": "private, no-store, no-transform",
};
export const eventHeaders = {
  ...privateHeaders,
  "Content-Type": "application/x-ndjson; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
};
export const taskJson = (value: unknown, status = 200) =>
  NextResponse.json(value, { status, headers: privateHeaders });
export const missingRun = () => taskJson({ error: "Task not found." }, 404);

export type RunParams = { params: Promise<{ id: string }> };

export async function ownedTask(
  { params }: RunParams,
  handler: (userId: string, id: string) => Promise<Response>,
) {
  const owner = await requireUserId();
  if (owner instanceof NextResponse) return owner;
  const { id } = await params;
  if (!isUuid(id)) return missingRun();
  try {
    return await handler(owner.userId, id.toLowerCase());
  } catch (error) {
    return taskFailure(error);
  }
}

export function taskFailure(error: unknown) {
  if (error instanceof RunError) {
    if (error.rejection)
      return admissionRejectedResponse(
        error.rejection,
        "The request limit has been reached.",
      );
    switch (error.code) {
      case "calendar":
        return taskJson({error:"Check your Google Calendar connection and the permission selected for this task."},409);
      case "unsettled":
        return taskJson(
          {
            error:
              "An invitation is being sent or checked. Wait for its result, check Google Calendar, or stop the task.",
            code: "unsettled",
          },
          409,
        );
      case "decided":
        return taskJson(
          {
            error:
              "This task's invitation was already sent, declined or refused. Start a new task for a different invitation.",
            code: "decided",
          },
          409,
        );
      case "gone":
        return missingRun();
      case "invalid":
        return taskJson(
          {
            error:
              "Check the task instructions and attached documents. Images need a quick reply.",
          },
          400,
        );
      case "stale":
        return taskJson(
          {
            error:
              "The task changed. Review the latest progress and try again.",
            code: "stale",
          },
          409,
        );
      case "capacity":
        return taskJson(
          { error: "This chat has reached its file or task limit." },
          409,
        );
      case "conflict":
        return taskJson(
          {
            error:
              "This task conflicts with the current chat. Check its latest progress.",
            code: "conflict",
          },
          409,
        );
      case "closed":
        return taskJson(
          {
            error:
              "New background tasks are paused. Choose a quick reply, or try again later.",
            code: "closed",
          },
          409,
        );
      case "ineligible":
        return taskJson(
          {
            error: "This request can't start a background task.",
            code: "ineligible",
          },
          409,
        );
      case "unavailable":
        return taskJson(
          {
            error: "Background tasks aren't available for this chat.",
            code: "unavailable",
          },
          409,
        );
      case "parked":
        return taskJson(
          {
            error:
              "This reply is parked until SignLoop's next update. Its question is saved.",
            code: "parked",
          },
          409,
        );
      case "exhausted":
        return taskJson(
          {
            error:
              "Background tasks have used today's allowance. Choose a quick reply, or try again after 00:00 UTC.",
            code: "exhausted",
          },
          429,
        );
    }
  }
  // Never serialize an upstream, validation or database error into the reply.
  return taskJson(
    { error: "Unable to check the task right now. Please retry." },
    503,
  );
}

/** Acknowledgement terminates this HTTP exchange only. The observer will
 * load any final turn from the owner-scoped saved thread. */
export function taskReceipt(run: RunReceipt, quota?: AccountQuota) {
  return new Response(JSON.stringify({ type: "task", run, quota }) + "\n", {
    status: 202,
    headers: { ...eventHeaders, ...rateLimitHeaders(quota) },
  });
}
