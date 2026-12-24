import type { ChatPlanItem } from "@/lib/chat-plan";
import { runTransaction } from "@/lib/chat-runs/store";
import {
  saveChatThreadPlanForUser,
  type SaveChatThreadPlanResult,
} from "@/lib/server-db";
import { lockHeldTurn } from "./lease";
import { TurnError, TurnFencedError, type TurnLease } from "./types";

/** update_plan for a turn: a host that was stopped or replaced must not change the chat's plan. */
export async function savePlanUnderLease(
  lease: TurnLease,
  items: ChatPlanItem[],
): Promise<SaveChatThreadPlanResult> {
  try {
    return await runTransaction(async (db) => {
      await lockHeldTurn(db, lease);
      return saveChatThreadPlanForUser({ ...lease, items, client: db });
    });
  } catch (error) {
    if (error instanceof TurnFencedError || error instanceof TurnError)
      return { status: "not_found" };
    throw error;
  }
}
