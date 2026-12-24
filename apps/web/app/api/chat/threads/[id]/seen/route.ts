import { z } from "zod";
import { parseBoundedJsonRequest } from "@/lib/chat-policy";
import { ownedTask, taskJson, type RunParams } from "@/lib/chat-runs/http";
import { markSeen } from "@/lib/chat-turns/seen";

const seen = z.strictObject({ runId: z.uuid().toLowerCase() });

/** The owner looks at this reply now, so its chat has nothing unread up to there. */
export async function POST(request: Request, context: RunParams) {
  return ownedTask(context, async (userId, threadId) => {
    const body = await parseBoundedJsonRequest<unknown>(request, 1024, request.signal);
    if (!body.ok) return taskJson({ error: body.error }, body.status);
    const parsed = seen.safeParse(body.value);
    if (!parsed.success) return taskJson({ error: "Invalid request." }, 400);
    return (await markSeen(userId, threadId, parsed.data.runId))
      ? taskJson({ ok: true })
      : taskJson({ error: "Thread not found" }, 404);
  });
}
