import type { VercelPoolClient } from "@vercel/postgres";
import { parseContractEvidence } from "@/lib/contract-evidence";
import { CONTRACT_TEXT_REVISION } from "@/lib/server-db";
import { cancelOpenActions } from "./approvals";
import { isOutboundTool } from "@repo/chat-engine/outbound-policy";
import { deferrableTools } from "@/lib/turn-tools/deferrable";
import { uncertainCalls } from "./lease";
import type { TurnRow, TurnWork } from "./types";

// What a new host starts from: the saved work, less what can no longer be used, plus what the last
// host may have spent without saving it.

/** Calls that count as long work (long-work.ts). */
const isLongWork = (tool: string) =>
  isOutboundTool(tool) ||
  tool === "create_file" ||
  tool === "python" ||
  deferrableTools().some(({ name }) => name === tool);

/** Whether every contract the saved work quotes still has the text it was read from. */
async function evidenceIsCurrent(db: VercelPoolClient, row: TurnRow) {
  const refs = parseContractEvidence(
    row.work.checkpoint?.state.contractEvidence ?? [],
  );
  if (!refs) return false;
  if (!refs.length) return true;
  const { rows } = await db.query<{ id: string; revision: string }>(
    `SELECT id, ${CONTRACT_TEXT_REVISION} AS revision FROM contracts
     WHERE user_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE`,
    [row.userId, refs.map(({ id }) => id)],
  );
  const current = new Map(rows.map((item) => [item.id, item.revision]));
  return refs.every(({ id, revision }) => current.get(id) === revision);
}

/** A host that was lost used up a fault, the model call it was making, and every tool call it made
 * since its last save. One that stopped by itself saved what it had spent. */
export async function chargeLoss(
  db: VercelPoolClient,
  row: TurnRow,
): Promise<TurnWork> {
  const { work } = row;
  if (!row.lost) return work;
  const spent = await uncertainCalls(db, row);
  const call = (tool: string) => spent[tool] ?? 0;
  const { usage, longWork } = work;
  return {
    ...work,
    faults: work.faults + 1,
    // A refused call counts too: an owner who wants to be asked is asked early rather than late.
    longWork: {
      ...longWork,
      calls: Object.entries(spent).reduce(
        (total, [tool, n]) => total + (isLongWork(tool) ? n : 0),
        longWork.calls,
      ),
    },
    usage: {
      ...usage,
      modelCalls: usage.modelCalls + (work.next === "segment" ? 1 : 0),
      searches: usage.searches + call("search_web"),
      pageReads: usage.pageReads + call("read_url") + call("download_to_workspace"),
      httpFetches: usage.httpFetches + call("http_get"),
      images: usage.images + call("generate_image"),
      ...(usage.viewedImages || call("view_image")
        ? { viewedImages: (usage.viewedImages ?? 0) + call("view_image") }
        : {}),
      ...(call("download_to_workspace")
        ? { downloads: (usage.downloads ?? 0) + call("download_to_workspace") }
        : {}),
    },
  };
}

/** Begin again from the question, with everything the owner has said since. What they approved and saw
 * done stays done (recapNote); requests made from the old text are withdrawn. */
async function restart(
  db: VercelPoolClient,
  row: TurnRow,
  work: TurnWork,
): Promise<TurnWork> {
  await cancelOpenActions(db, row.id);
  return {
    ...work,
    next: "segment",
    checkpoint: null,
    setup: null,
    consumedInbox: 0,
    steerSteps: {},
    // The reason of an offer can quote the old text.
    effort: { ...work.effort, offer: undefined },
  };
}

/** The caller holds the turn's lock and is about to claim it (claimTurn). */
export async function workToResume(
  db: VercelPoolClient,
  row: TurnRow,
): Promise<TurnWork> {
  const work = await chargeLoss(db, row);
  // Saved work that quotes a contract's old text cannot be used. Answer again from the question.
  return (await evidenceIsCurrent(db, row))
    ? work
    : restart(db, row, work);
}
