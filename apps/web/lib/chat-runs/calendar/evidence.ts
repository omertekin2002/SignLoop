import type { VercelPoolClient } from "@vercel/postgres";
import { isRecord } from "@/lib/utils";
import { canonicalDigest } from "../store";
import type { RunAction, RunRow } from "../types";
import { calendarMode, composeInvitation, validInvitation, validWindow, slotOf, sendRequested } from "./intent";
import type { CalendarInvitation } from "./types";

export const CALENDAR_TOOLS = ["calendar_free_busy", "draft_invitation","send_invitation"];
export const calendarDigest = (actions:RunAction[]) => canonicalDigest(actions.filter(a => CALENDAR_TOOLS.includes(a.tool)));

export async function readCalendarActions(db:VercelPoolClient,run:RunRow) {
  // Read only under the owner, thread and run locks. The same proof is checked
  // before dispatch and at publication, including the original read and draft.
  const { ACTION_COLUMNS } = await import("../approvals");
  return (await db.query<RunAction>(`SELECT ${ACTION_COLUMNS} FROM chat_run_actions a
    WHERE a.run_id=$1 AND a.tool=ANY($2::text[]) ORDER BY a.batch,a.ordinal FOR SHARE`, [run.id,CALENDAR_TOOLS])).rows;
}

const verified = (a:RunAction,run:RunRow) => a.goalVersion === run.goalVersion &&
  a.state === "succeeded" && a.digest === canonicalDigest([a.tool,a.input]);

// The lookup takes no input. Its saved result must name the task's own window
// and connection, so it can only be evidence for this task's fixed slot.
export function freeBusyEvidence(run:RunRow,actions:RunAction[]) {
  const read = [...actions].reverse().find(a => a.tool === "calendar_free_busy" && a.goalVersion === run.goalVersion);
  if (!read || read.effect !== "read" || !verified(read,run) || !isRecord(read.input) || Object.keys(read.input).length ||
    !isRecord(read.result) || typeof read.result.free !== "boolean" || !validWindow(run,read.result.window,false) ||
    read.result.accountId !== run.input.calendar?.account.id) return null;
  return { id:read.id, window:slotOf(read.result.window), free:read.result.free, batch:read.batch };
}

// The saved invitation must be exactly what the draft's own title and
// description compose with the task's window and guests.
export function currentDraft(run:RunRow, actions:RunAction[]) {
  const draft = [...actions].reverse().find(a => a.tool==="draft_invitation" && a.goalVersion===run.goalVersion);
  const read = freeBusyEvidence(run,actions);
  const invitation = draft ? composeInvitation(run,draft.input) : null;
  if (!draft || !invitation || draft.effect!=="draft" || !verified(draft,run) || !isRecord(draft.result) ||
    draft.id !== draft.result.draftId || !validInvitation(run,invitation,false) ||
    canonicalDigest(draft.result.invitation) !== canonicalDigest(invitation)) return null;
  if (calendarMode(run)!=="draft" && (!read || draft.batch<=read.batch || read.id!==draft.result.readId)) return null;
  return { id:draft.id, invitation, free:read?.free };
}

export function availableDraft(run:RunRow,actions:RunAction[], draftId:unknown) {
  const draft = currentDraft(run,actions);
  if (!draft?.free || draft.id !== draftId || !sendRequested(run) || !validInvitation(run,draft.invitation)) return null;
  return draft.invitation;
}

export function deliveryDigest(run:RunRow, operationId:string, draftId:string, invitation:CalendarInvitation) {
  return canonicalDigest({owner:run.userId,run:run.id,account:run.input.calendar?.account,operationId,draftId,invitation});
}
