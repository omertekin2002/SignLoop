import { z } from "zod";
import type { VercelPoolClient } from "@vercel/postgres";
import {
  allowsInvitations,
  calendarAccount,
  calendarConfigured,
} from "./connection";
import { bindSelection, windowSchema } from "./intent";
import type { CalendarField } from "./slot";
import { sameAccount, type CalendarSelection, type CalendarTask } from "./types";
import { taskCalendarEnabled } from "../policy";
import type { RunRow } from "../types";
import { RunError } from "../store";

// Consent and use share one rule, defined beside the consent.
export { allowsInvitations };

const field = z.string().max(64);
/** The composer's taskCalendar: the connection, the permission, and the slot
 * and guests from its own fields. bindSelection checks what they say. */
export const calendarSelection = z.strictObject({
  accountId: z.uuid().toLowerCase(),
  mode: z.enum(["availability", "draft", "invite"]),
  slot: z.strictObject({ date: field, start: field, end: field, timeZone: field }),
  guests: z.array(z.string().max(254)).max(20),
}) satisfies z.ZodType<CalendarSelection>;

/** Binds a selection for a new task: the owner's current connection and
 * permission, then the exact window and sorted guests for this moment. */
export async function selectCalendar(db: VercelPoolClient, userId: string, requested: unknown): Promise<CalendarTask> {
  const parsed = calendarSelection.safeParse(requested);
  if (!parsed.success || !taskCalendarEnabled(userId) || !calendarConfigured()) throw new RunError("calendar");
  const { accountId, mode } = parsed.data;
  const account = await calendarAccount(userId,db);
  if (!account || account.id !== accountId ||
    (mode === "invite" && (!account.send || !allowsInvitations(userId)))) throw new RunError("calendar");
  const bound = bindSelection(parsed.data, { now: new Date(), ownEmail: account.email });
  if (!bound.ok) throw new RunError("calendar");
  return { account, mode, window: bound.window, guests: bound.guests };
}

/** The first problem with a selection's slot or guests for the owner's
 * connected account, for the composer to show beside its field once acceptance
 * (selectCalendar) has refused the selection, or null when the refusal lies
 * elsewhere: the connection, the permission or the switches. */
export async function calendarProblem(
  userId: string,
  selection: CalendarSelection,
): Promise<{ field: CalendarField; problem: string } | null> {
  const account = await calendarAccount(userId);
  const bound = bindSelection(selection, { now: new Date(), ownEmail: account?.email });
  return bound.ok ? null : { field: bound.field, problem: bound.problem };
}

export async function currentCalendar(run: RunRow, db?: VercelPoolClient) {
  const scope = run.input.calendar;
  if (!scope || run.runtimeVersion !== 3 || run.focus || run.input.focusContractId || run.input.compute || run.input.files.length ||
    !windowSchema.safeParse(scope.window).success || !Array.isArray(scope.guests) ||
    !taskCalendarEnabled(run.userId) || !calendarConfigured() ||
    !sameAccount(await calendarAccount(run.userId,db),scope.account) ||
    (scope.mode === "invite" && (!scope.account.send || !allowsInvitations(run.userId))))
    throw new RunError("calendar");
  return scope;
}
