import type { CalendarSlot } from "./slot";

export type { CalendarSlot };
/** Public connection metadata. Each new grant receives a new local ID. */
export type CalendarAccount = { id: string; email: string; send: boolean };
export type CalendarWindow = { start: string; end: string; timeZone: string };
export type CalendarInvitation = CalendarWindow & {
  title: string;
  description: string;
  attendees: string[];
};
export type CalendarMode = "availability" | "draft" | "invite";
/** What the composer submits: the connection, the permission, and the slot and
 * guests from the composer's own fields (no guests for availability). */
export type CalendarSelection = {
  accountId: string;
  mode: CalendarMode;
  slot: CalendarSlot;
  guests: string[];
};
/** What a task stores once accepted: the bound connection and permission, the
 * exact window resolved from the slot, and the sorted lowercase guests. Request
 * text never changes the window or the guests. */
export type CalendarTask = {
  account: CalendarAccount;
  mode: CalendarMode;
  window: CalendarWindow;
  guests: string[];
};

export function sameAccount(a: CalendarAccount | null, b: CalendarAccount) {
  return !!a && a.id === b.id && a.email === b.email && a.send === b.send;
}
