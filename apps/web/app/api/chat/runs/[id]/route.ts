import { getRunSnapshot } from "@/lib/chat-runs/store";
import {
  ownedTask,
  taskJson,
  missingRun,
  type RunParams,
} from "@/lib/chat-runs/http";

export async function GET(_request: Request, context: RunParams) {
  return ownedTask(context, async (userId, id) => {
    const data = await getRunSnapshot(userId, id);
    return data ? taskJson({ data }) : missingRun();
  });
}
