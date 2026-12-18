import { commandSchema, submitCommand } from "@/lib/chat-runs/commands";
import { wakeTask } from "@/lib/chat-runs/dispatch";
import { ownedTask, taskJson, type RunParams } from "@/lib/chat-runs/http";
import { parseBoundedJsonRequest } from "@/lib/chat-policy";

export async function POST(request: Request, context: RunParams) {
  return ownedTask(context, async (userId, id) => {
    if (
      request.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    )
      return taskJson({ error: "Send a JSON command." }, 415);
    const body = await parseBoundedJsonRequest<unknown>(
      request,
      32 * 1024,
      request.signal,
    );
    if (!body.ok) return taskJson({ error: body.error }, body.status);
    const command = commandSchema.safeParse(body.value);
    if (!command.success)
      return taskJson({ error: "Invalid task command." }, 400);
    const receipt = await submitCommand(userId, id, command.data);
    // The owner change and its receipt commit together. Never make the
    // acknowledgement depend on the worker receiving its optional wake.
    if (command.data.action.type !== "queue_next") await wakeTask(id);
    return taskJson({
      acknowledged: true,
      commandId: command.data.commandId,
      ...receipt,
    });
  });
}
