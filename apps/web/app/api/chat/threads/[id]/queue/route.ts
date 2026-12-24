import { parseBoundedJsonRequest } from "@/lib/chat-policy";
import { ownedTask, taskJson, type RunParams } from "@/lib/chat-runs/http";
import { turnsEnabled } from "@/lib/chat-runs/policy";
import { queueCommandSchema } from "@/lib/chat-turns/queue";

// The messages waiting in a chat. Sending one answers in this request, like a chat message.
export const maxDuration = 300;

export async function POST(request: Request, context: RunParams) {
  const startedAt = Date.now();
  return ownedTask(context, async (userId, threadId) => {
    if (
      request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json"
    )
      return taskJson({ error: "Send a JSON command." }, 415);
    const body = await parseBoundedJsonRequest<unknown>(
      request,
      64 * 1024,
      request.signal,
    );
    if (!body.ok) return taskJson({ error: body.error }, body.status);
    const command = queueCommandSchema.safeParse(body.value);
    if (!command.success) return taskJson({ error: "Invalid command." }, 400);
    // Without turns nothing new waits, but what does can still be removed.
    if (command.data.command.type !== "queue_delete" && !turnsEnabled(userId))
      return taskJson({ error: "Messages can't wait in this chat.", code: "closed" }, 409);
    const { runQueueCommand } = await import("@/lib/chat-turns/request");
    return runQueueCommand({ userId, threadId }, command.data, { startedAt });
  });
}
