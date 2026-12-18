import { setTimeout as pause } from "node:timers/promises";
import { isRecord } from "@/lib/utils";
import type { CalendarTaskApproval } from "@/lib/chat-approval";
import { checkApproval, claimApproved } from "../approvals";
import { lockedAttempt, type StepResult } from "../operations";
import { canonicalDigest, milestone, RunError, runTransaction } from "../store";
import type { TaskUsage } from "../budget";
import { nodeDraw } from "../retry-draw";
import { inlinePause } from "../retry-policy";
import type { RunRow, RunAction, Lease } from "../types";
import { currentCalendar, allowsInvitations } from "./access";
import { calendarAccess } from "./connection";
import { availableDraft, readCalendarActions } from "./evidence";
import { calendarFree, insertCalendarEvent, readCalendarEvent, type GoogleCalendar } from "./google";
import { slotOf } from "./intent";
import { CalendarAccessError } from "./oauth";
import {
  calendarAnswer, calendarCandidate, calendarEnding, calendarReceipt, deliveryMessage, exactReceipt,
} from "./result";

/** A short jittered pause before retrying a transient read, under the step's signal. */
const retryPause = (signal: AbortSignal) =>
  pause(inlinePause(nodeDraw), undefined, { signal });

/** A bearer token for the task's pinned connection. A definite access change
 * (disconnected, revoked, another identity or scope, missing configuration)
 * ends the task. A transient failure, from Google or the database, gets one
 * more attempt within the step and then returns null. */
async function prepareGoogle(run:RunRow,signal:AbortSignal,onRequest?:()=>void):Promise<GoogleCalendar|null> {
  const {account} = run.input.calendar!;
  for (let attempt = 0; ; attempt++) {
    try {
      const token = await calendarAccess(run.userId,account,signal,onRequest);
      signal.throwIfAborted();
      return {token,account,signal,onRequest};
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CalendarAccessError && error.code !== "upstream") throw new RunError("calendar");
      if (attempt >= 1) return null;
      await retryPause(signal);
    }
  }
}

/** The one authorization boundary for a calendar write. A lost acknowledgement
 * from this transaction is also uncertain. No caller may reconstruct a POST
 * from an executing/unknown action, including the original worker. */
async function claimDelivery(lease:Lease, expected:CalendarTaskApproval, signal:AbortSignal) {
  return runTransaction(async (db) => {
    const run = await lockedAttempt(db,lease);
    if (lease.operation!=="effect" || lease.actionId !== expected.operationId) throw new RunError("stale");
    await currentCalendar(run,db);
    const action = await claimApproved(db,run,expected.operationId,"external");
    const preview=action.approval?.preview;
    if (preview?.kind!=="calendar" || canonicalDigest(preview)!==canonicalDigest(expected)) throw new RunError("unverified");
    const actions = await readCalendarActions(db,run);
    const exact=availableDraft(run,actions,preview.draftId);
    if (!exact || canonicalDigest(exact)!==canonicalDigest(preview.input)) throw new RunError("unverified");
    const intent=calendarReceipt(run,preview,"unknown");
    const claimed = await db.query(
      `UPDATE chat_run_actions a SET receipt_json=$3::jsonb FROM chat_runs r
       WHERE a.run_id=$1 AND a.id=$2 AND r.id=a.run_id AND a.state='executing' AND a.receipt_json IS NULL
       AND r.lease_until>clock_timestamp() AND r.deadline_at>clock_timestamp()
       AND (a.approval_json#>>'{preview,expiresAt}')::timestamptz>clock_timestamp()`,
      [run.id,action.id,JSON.stringify(intent)]);
    if (!claimed.rowCount) throw new RunError("stale");
    // Followers re-read at once: the send is now unsettled, so Change direction
    // and Pause are refused until it is read back.
    await db.query("UPDATE chat_runs SET last_message=$2 WHERE id=$1",
      [run.id,"Sending the approved invitation. SignLoop checks Google Calendar before anything else."]);
    await milestone(db,run.id);
    signal.throwIfAborted();
    return preview;
  },signal);
}

function settle(run:RunRow, actions:RunAction[], action:RunAction, preview:CalendarTaskApproval,
  status:keyof typeof deliveryMessage, usage?:Partial<TaskUsage>, canCheckAgain=true): StepResult {
  const receipt = calendarReceipt(run,preview,status);
  const message = receipt.summary;
  const result={receipt,result:{status,summary:message}};
  if (status==="unknown") {
    // Freeze only an active task that can still be checked. Stop, an expired
    // task and a used-up read-back allowance settle without waiting for the owner.
    const park = canCheckAgain && run.status!=="stopping" && run.remainingMs>0;
    return {work:run.work, message, failure:true, status:park ? "needs_input" : "working",
      action:{...result,uncertain:true}, usage};
  }
  if (status!=="confirmed") return {work:calendarEnding(run.work,"The requested invitation could not be sent."),
    message, failure:true, action:result, usage};
  const next = actions.map((a):RunAction=>a.id===action.id?{...action,state:"succeeded",...result}:a);
  const text = calendarAnswer(run,next);
  const work = text ? calendarCandidate(run,run.work,text) : calendarEnding(run.work,"The invitation was confirmed for an earlier version of this task.");
  return {work,action:result,message, status:"verifying", usage};
}

/** The send step's worst case: two token attempts of up to three requests each
 * (identity, refresh, identity), two free/busy lookups, the insert and the
 * read-back. The step reports what it actually used and the rest is refunded. */
export const SEND_FETCHES = 10;

export function prepareCalendarSend(run:RunRow,actions:RunAction[],action:RunAction,signal:AbortSignal) {
  return {
    operation:{kind:"effect" as const,actionId:action.id,amount:{storedBytes:4096,httpFetches:SEND_FETCHES}},
    async execute(lease:Lease) {
      let requests = 0;
      const count = () => { requests++; };
      const outcome = (preview:CalendarTaskApproval, status:keyof typeof deliveryMessage) =>
        settle(run,actions,action,preview,status,{httpFetches:Math.min(requests,SEND_FETCHES)});
      const preview=action.approval?.preview;
      if (preview?.kind!=="calendar" || action.state!=="pending" || !action.approved ||
          !await checkApproval(run,action) || !isRecord(action.input))
        throw new RunError("unverified");
      const draft=availableDraft(run,actions,action.input.draftId);
      if(!draft || canonicalDigest(draft)!==canonicalDigest(preview.input)) throw new RunError("unverified");
      // Free/busy runs immediately before the binding claim. An earlier free
      // result is only evidence for the draft, never permission to dispatch.
      // Nothing has been sent yet, so a transient failure gets one retry here.
      const google=await prepareGoogle(run,signal,count);
      if (!google) return outcome(preview,"unavailable");
      let free=await calendarFree(google,slotOf(draft));
      if (free===null) {
        await retryPause(signal);
        free=await calendarFree(google,slotOf(draft));
      }
      signal.throwIfAborted();
      if (free!==true) return outcome(preview,free===false?"busy":"unavailable");
      const exact = await claimDelivery(lease,preview,signal);
      signal.throwIfAborted();
      // The claim released its locks. Right before the request, check the
      // connection, the switches and the approval's expiry once more, so a
      // disconnect or a switch turned off in between stops it. Nothing is sent yet.
      const current = await currentCalendar(run).then(()=>true,()=>false);
      signal.throwIfAborted();
      if (!current || !allowsInvitations(run.userId) || Date.now()>=Date.parse(exact.expiresAt))
        return outcome(exact,"withdrawn");
      const sent = await insertCalendarEvent(google,action.id,exact.input);
      if (sent==="rejected") return outcome(exact,"rejected");
      // A normal 200 and a lost connection have the same verification rule.
      const confirmed=await readCalendarEvent(google,action.id,exact.input);
      return outcome(exact,confirmed?"confirmed":"unknown");
    },
  };
}

/** Recovery never opens a write path. An already dispatched event may be
 * checked after Stop, steering or a feature shutdown, with the original
 * consent only. A replaced or disconnected account yields no evidence. */
export function prepareReadback(run:RunRow,actions:RunAction[],action:RunAction,signal:AbortSignal) {
  return {
    // Checking a dispatched send is never optional work, so it does not draw on
    // the run's fetch budget. claimOperation caps read-backs per send instead.
    operation:{kind:"reconcile" as const,actionId:action.id,amount:{storedBytes:4096}},
    async execute(lease:Lease) {
      const preview=exactReceipt(run,action);
      if (!preview || action.id!==lease.actionId || lease.operation!=="reconcile")
        throw new RunError("unverified");
      const google=await prepareGoogle(run,signal).catch(()=>null);
      const confirmed=!!google && await readCalendarEvent(google,action.id,preview.input);
      return settle(run,actions,action,preview,confirmed?"confirmed":"unknown",undefined,!lease.lastReadback);
    },
  };
}
