import { isRecord } from "@/lib/utils";
import type { CalendarTaskApproval } from "@/lib/chat-approval";
import type { RunAction, RunRow, RunWork } from "../types";
import { canonicalDigest } from "../store";
import { calendarEventId } from "./google";
import { currentDraft, freeBusyEvidence, deliveryDigest } from "./evidence";
import { calendarMode, sendRequested } from "./intent";
import { sameAccount, type CalendarTask, type CalendarWindow } from "./types";

export const deliveryMessage = {
  confirmed: "Google Calendar confirmed the event and was asked to notify the approved guests.",
  rejected: "Google Calendar refused the invitation. No event was created.",
  busy: "Your calendar was no longer free. The invitation was not sent.",
  unavailable: "Your availability could not be confirmed. The invitation was not sent.",
  withdrawn: "Google Calendar access, the invitation permission or the approval ended before sending. The invitation was not sent.",
  unknown: "Outcome unknown. Check Google Calendar before trying again.",
};

export function calendarReceipt(run:RunRow, preview: CalendarTaskApproval, status: keyof typeof deliveryMessage) {
  return {
    kind:"calendar-v1", operationId:preview.operationId, eventId:calendarEventId(preview.operationId),
    digest:deliveryDigest(run,preview.operationId,preview.draftId,preview.input),
    status, summary:deliveryMessage[status],
  };
}

export function exactReceipt(run:RunRow, action:RunAction) {
  const preview = action.approval?.preview;
  const state = action.state;
  if (action.effect!=="external" || action.tool!=="send_invitation" || !action.approved ||
      preview?.kind!=="calendar" || preview.tool!==action.tool || !run.input.calendar ||
      !sameAccount(run.input.calendar.account,preview.account) || preview.operationId!==action.id ||
      !isRecord(action.input) || action.input.draftId!==preview.draftId ||
      action.digest!==canonicalDigest([action.tool,action.input]) || !isRecord(action.receipt) ||
      !["succeeded","executing","unknown"].includes(state) ||
      canonicalDigest(action.receipt) !== canonicalDigest(calendarReceipt(run,preview,state==="succeeded"?"confirmed":"unknown"))) return null;
  return preview;
}

const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const WEEKDAYS = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];

// The local date as written in the instant, without Intl or locale data, so
// the same evidence always yields the same answer.
function localDay(instant: string) {
  const [year, month, day] = [instant.slice(0,4), instant.slice(5,7), instant.slice(8,10)].map(Number) as [number, number, number];
  return WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] + " " + day + " " + MONTHS[month - 1] + " " + year;
}

/** "Tuesday 29 December 2026, 10:00 to 10:30 (Europe/Istanbul)". */
function localWhen({ start, end, timeZone }: CalendarWindow) {
  const until = (end.slice(0,10) === start.slice(0,10) ? "" : localDay(end) + ", ") + end.slice(11,16);
  return localDay(start) + ", " + start.slice(11,16) + " to " + until + " (" + timeZone + ")";
}

/** The slot and guests the owner chose, in one line for the model and the reviewer. */
export function chosenSlot({ window, guests }: Pick<CalendarTask, "window" | "guests">) {
  return localWhen(window) + ", from " + window.start + " to " + window.end +
    (guests.length ? "; guests: " + guests.join(", ") : "; no guests");
}

function details(start: string, end: string, timeZone: string) {
  return ["When · " + localWhen({ start, end, timeZone }), "From " + start, "To " + end, "Time zone " + timeZone];
}

/** An address as inline code, so Markdown can't turn "www.x@…" or "o'brien@…" into
 * a link. The fence outruns any backtick inside, as CommonMark allows. */
function literal(text: string) {
  const longest = Math.max(0, ...(text.match(/\x60+/g) ?? []).map((run) => run.length));
  const fence = "\x60".repeat(longest + 1);
  const pad = text.startsWith("\x60") || text.endsWith("\x60") ? " " : "";
  return fence + pad + text + pad + fence;
}

// The model prepares the draft, but it cannot author an event receipt. Show
// the same fields that the owner saw, even after a restart or lost response.
export function calendarAnswer(run: RunRow, actions:RunAction[]) {
  const scope = run.input.calendar;
  if (!scope) return null;
  const mode=calendarMode(run);
  const observed = freeBusyEvidence(run,actions);
  const account = "Primary calendar · " + literal(scope.account.email);
  const writes=actions.filter(a=>a.effect==="external" && a.state!=="obsolete");
  if (mode==="availability") {
    if (!observed || writes.length) return null;
    const {start,end,timeZone} = observed.window;
    return ["**"+(observed.free ? "Free" : "Busy")+" when checked.**",account,...details(start,end,timeZone),
      "Only your calendar was checked. No invitations were sent."].join("\n\n");
  }
  const draft = currentDraft(run,actions);
  if (!draft) return null;
  const invite = draft.invitation;
  let headline="**Private draft.** This invitation is saved in SignLoop. No event was created or sent.";
  if (mode==="invite") {
    const action = writes[0];
    if (writes.length!==1 || !action || action.goalVersion!==run.goalVersion || action.state!=="succeeded" ||
      !draft.free || !sendRequested(run)) return null;
    const preview = exactReceipt(run,action);
    if(!preview || preview.draftId!==draft.id || canonicalDigest(preview.input)!==canonicalDigest(invite)) return null;
    headline="**Event created.** "+deliveryMessage.confirmed+" Delivery to each inbox is unverified.";
  } else if (writes.length) return null;
  // A fenced literal keeps Markdown in a proposed title or description inert.
  const text = [invite.title,invite.description].filter(Boolean).join("\n\n");
  return [headline,account,...details(invite.start,invite.end,invite.timeZone),"Guests · "+invite.attendees.map(literal).join(", "),
    "\u0060\u0060\u0060text\n"+text+"\n\u0060\u0060\u0060"].join("\n\n");
}

export function calendarCandidate(run:RunRow, work:RunWork, text:string):RunWork {
  return {...work, next:"verify", pending:undefined, pendingCalls:undefined, batch:undefined,
    checks:[],reviewedDigest:undefined,verifiedDigest:undefined,question:undefined,
    candidate:{text,goalVersion:run.goalVersion,files:[]}};
}

export function calendarEnding(work: RunWork,reason:string):RunWork {
  return {...work, next:"finish", pending:undefined, pendingCalls:undefined, batch:undefined, question:undefined,
    candidate:undefined, ending:{status:"blocked",reason}};
}
