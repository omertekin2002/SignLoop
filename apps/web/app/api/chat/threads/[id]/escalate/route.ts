import { z } from "zod";
import { dispatchTask } from "@/lib/chat-runs/dispatch";
import { escalateTurn } from "@/lib/chat-runs/escalation";
import {
  missingRun,
  ownedTask,
  taskJson,
  type RunParams,
} from "@/lib/chat-runs/http";
import { getRunSnapshot } from "@/lib/chat-runs/store";
import { parseBoundedJsonRequest } from "@/lib/chat-policy";

const escalationSchema = z.strictObject({
  messageId: z.uuid(),
  turnId: z.uuid(),
  budgetMinutes: z.union([z.literal(30), z.literal(60)]),
});

/** Continue this chat's newest reply, paused for time, as a background task. */
export async function POST(request: Request, context: RunParams) {
  return ownedTask(context, async (userId, threadId) => {
    if (
      request.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    )
      return taskJson({ error: "Send a JSON request." }, 415);
    const body = await parseBoundedJsonRequest<unknown>(
      request,
      1024,
      request.signal,
    );
    if (!body.ok) return taskJson({ error: body.error }, body.status);
    const parsed = escalationSchema.safeParse(body.value);
    if (!parsed.success) return taskJson({ error: "Invalid request." }, 400);
    const { id } = await escalateTurn(
      { userId, threadId },
      parsed.data,
      request.signal,
    );
    // Dispatch after commit even if the caller has gone away; the outbox stays due after an
    // unavailable or ambiguous start.
    await dispatchTask(id);
    const snapshot = await getRunSnapshot(userId, id);
    if (!snapshot) return missingRun();
    return taskJson(
      {
        run: {
          id: snapshot.id,
          threadId: snapshot.threadId,
          turnId: snapshot.turnId,
          status: snapshot.status,
        },
      },
      202,
    );
  });
}
