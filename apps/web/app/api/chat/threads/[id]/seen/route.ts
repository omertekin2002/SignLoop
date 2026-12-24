import { z } from "zod";
import { parseBoundedJsonRequest } from "@/lib/chat-policy";
import { ownedTask, taskJson, type RunParams } from "@/lib/chat-runs/http";
import { markSeen } from "@/lib/chat-turns/seen";

const id = z.uuid().toLowerCase();
/** What was on screen: a reply that had ended, or the open requests of one that waited. */
const seen = z.discriminatedUnion("showing", [
  z.strictObject({ runId: id, showing: z.literal("reply") }),
  z.strictObject({ runId: id, showing: z.literal("requests"), requests: z.array(id).min(1).max(50) }),
]);

/** The owner looks at this reply now, so its chat has nothing unread up to there. */
export async function POST(request: Request, context: RunParams) {
  return ownedTask(context, async (userId, threadId) => {
    const body = await parseBoundedJsonRequest<unknown>(request, 8 * 1024, request.signal);
    if (!body.ok) return taskJson({ error: body.error }, body.status);
    const parsed = seen.safeParse(body.value);
    if (!parsed.success) return taskJson({ error: "Invalid request." }, 400);
    const { runId, ...what } = parsed.data;
    const news = await markSeen(
      userId,
      threadId,
      runId,
      what.showing === "requests" ? what.requests : null,
    );
    return news
      ? taskJson({ data: news })
      : taskJson({ error: "Thread not found" }, 404);
  });
}
