"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  MAX_CALENDAR_GUESTS,
  canonicalTimeZone,
  parseGuests,
  resolveCalendar,
  type CalendarField,
  type CalendarSlot,
} from "@/lib/chat-runs/calendar/slot";
import type {
  CalendarAccount,
  CalendarMode,
  CalendarSelection,
} from "@/lib/chat-runs/calendar/types";
import { useAuiState } from "@assistant-ui/react";
import {
  suggestedBudget,
  validChoice,
  type TaskAccess,
  type TaskChoice,
} from "@/lib/chat-runs/choice";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

export type SavedDraft = { text: string; budget: 30 | 60 };

export function TaskChoiceSelect({
  access,
  value,
  change,
}: {
  access: TaskAccess;
  value: TaskChoice;
  change: (choice: TaskChoice) => void;
}) {
  const hasImages = useAuiState((s) =>
    s.composer.attachments.some((file) => file.type === "image"),
  );
  const running = useAuiState((s) => s.thread.isRunning);
  const suggestion = useAuiState((s) =>
    value === "auto" ? suggestedBudget(s.composer.text) : null,
  );
  // The operator closed new starts, or today's Workflow allowance is used up; the panel sends
  // quick replies meanwhile.
  if (access.paused === "closed" || access.paused === "allowance")
    return (
      <p className="min-w-0 text-caption text-muted-foreground">
        {access.paused === "closed"
          ? "New background tasks are paused. Quick replies still work."
          : "Background tasks have used today’s allowance. Quick replies still work."}
      </p>
    );
  return (
    <select
      aria-label="Reply mode"
      // Clearing a calendar choice whose controls disappear returns focus here.
      data-task-choice=""
      disabled={running || hasImages}
      title={
        hasImages
          ? "Images need a quick reply"
          : "Background tasks continue after you close this chat"
      }
      className="h-9 min-w-0 max-w-[11.5rem] rounded-button border border-input bg-card px-1.5 text-[13px] text-subtle-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11"
      value={hasImages ? "short" : value}
      onChange={(event) => {
        const mode = event.target.value;
        const next = mode === "30" || mode === "60" ? Number(mode) : mode;
        if (validChoice(next)) change(next);
      }}
    >
      {access.automatic && (
        <option value="auto">
          {suggestion ? "Auto · " + suggestion + " min" : "Auto · quick"}
        </option>
      )}
      <option value="short">Quick reply</option>
      <option value="30">30 min task</option>
      <option value="60">60 min task</option>
    </select>
  );
}

const isMode = (mode: string): mode is CalendarMode =>
  mode === "availability" || mode === "draft" || mode === "invite";

/** A calendar field the server named with a refused slot or guest, if the value is one. */
export function calendarField(value: unknown): CalendarField | undefined {
  return value === "date" ||
    value === "start" ||
    value === "end" ||
    value === "timeZone" ||
    value === "guests"
    ? value
    : undefined;
}

/** Why a send was refused, and the field it belongs to. */
export type CalendarRefusal = { field: CalendarField; problem: string };

/** The browser's own time zone, else UTC. Read when a mode is chosen, never while rendering. */
function browserTimeZone() {
  try {
    return (
      canonicalTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ??
      "UTC"
    );
  } catch {
    return "UTC";
  }
}

let knownZones: readonly string[] | undefined;
/** Every zone this browser knows, and UTC, once each and sorted. */
function timeZones() {
  if (!knownZones) {
    let zones: string[] = [];
    try {
      zones = Intl.supportedValuesOf("timeZone");
    } catch {
      // A browser that can't list its zones still offers UTC and its own.
    }
    knownZones = [...new Set([...zones, "UTC"])].sort();
  }
  return knownZones;
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

// The shared Input's look, for the native select that lists every time zone.
const SELECT_CLASS =
  "block h-10 w-full min-w-0 rounded-button border border-input bg-background px-3 py-1 text-base transition-colors focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:text-[14px]";
const FIELD_CLASS = "mt-1 min-w-0 aria-[invalid=true]:border-destructive";

/** A field's first problem. The live region stays in place, so a new problem is announced. */
function FieldProblem({ id, problem }: { id: string; problem?: string }) {
  return (
    <p
      id={id}
      aria-live="polite"
      className="text-xs leading-5 text-destructive [overflow-wrap:anywhere]"
    >
      {problem}
    </p>
  );
}

/**
 * The calendar access for one task: off, or a mode with the slot and guests from these fields.
 * The message never sets them; it only describes the meeting. Connecting the account never opts
 * a message into calendar access.
 */
export function CalendarChoice({
  account,
  value,
  change,
  disabled,
  refused,
  onRefusedShown,
}: {
  account?: CalendarAccount;
  value?: CalendarSelection;
  change: (choice?: CalendarSelection) => void;
  disabled: boolean;
  /** A send refused for a field: its problem shows there, and the field takes focus once enabled. */
  refused?: CalendarRefusal;
  /** Called once a refusal has been handled, so the next one moves focus again. */
  onRefusedShown?: () => void;
}) {
  const id = useId();
  const help = id + "-help";
  const picker = useRef<HTMLSelectElement>(null);
  const fields = useRef<Partial<Record<CalendarField, HTMLElement | null>>>(
    {},
  );
  const unavailable = value && (value.accountId !== account?.id || (value.mode === "invite" && !account?.send));
  const busy = useAuiState((s) => s.thread.isRunning);
  const attachments = useAuiState((s) => s.composer.attachments.length);
  const locked = busy || disabled;
  // The clock is read in handlers and effects only. While a slot is chosen, a timer keeps it
  // current, so a start time that passes shows its problem.
  const [now, setNow] = useState<Date>();
  const open = !!value;
  useEffect(() => {
    if (!open) return;
    const tick = () => setNow(new Date());
    tick();
    const timer = setInterval(tick, 30_000);
    return () => clearInterval(timer);
  }, [open]);
  // The guest field's own text, so separators survive typing; the selection holds what it reads as.
  const [guestText, setGuestText] = useState("");
  // A problem shows once its field was changed or left, or once a send was refused.
  const [touched, setTouched] = useState<
    Partial<Record<CalendarField, true>>
  >({});
  const [revealed, setRevealed] = useState(false);
  // The last refusal stays on its field until the owner changes something: the server can refuse
  // what the check here allows, such as an address its stricter rule turns down.
  const [refusal, setRefusal] = useState<CalendarRefusal>();
  useEffect(() => {
    // Fields are disabled while the refused message runs; focus waits until they are enabled.
    if (!refused || locked) return;
    if (value) {
      setRevealed(true);
      setRefusal(refused);
      fields.current[refused.field]?.focus();
    }
    onRefusedShown?.();
  }, [refused, locked, value, onRefusedShown]);
  const ownEmail = account?.email;
  const resolved = useMemo(
    () =>
      value && now
        ? resolveCalendar(value.mode, value.slot, value.guests, {
            now,
            ownEmail,
          })
        : undefined,
    [value, now, ownEmail],
  );
  const zone = value?.slot.timeZone;
  const zones = useMemo(() => {
    const list = timeZones();
    return zone && !list.includes(zone) ? [...list, zone].sort() : list;
  }, [zone]);
  const problem =
    (resolved && !resolved.ok && (revealed || refused || touched[resolved.field])
      ? resolved
      : undefined) ??
    refused ??
    refusal;
  const touch = (field: CalendarField) =>
    setTouched((done) => (done[field] ? done : { ...done, [field]: true }));
  const forget = () => {
    setGuestText("");
    setTouched({});
    setRevealed(false);
    setRefusal(undefined);
  };
  if (!value && (!account || attachments)) return null;
  if (unavailable) return (
    <div className="px-2 pb-2 text-sm">
      <p role="alert">Your calendar connection has changed. Clear this selection and choose again before sending.</p>
      <Button type="button" size="sm" variant="outline" disabled={locked} onClick={(event) => {
        const composer = event.currentTarget.form;
        // The button leaves with the selection. Render that now, then move focus to the calendar
        // picker that replaces it, else to the reply mode, else to the message.
        flushSync(() => change());
        (picker.current ??
          composer?.querySelector<HTMLElement>("[data-task-choice]:enabled") ??
          composer?.querySelector<HTMLElement>("textarea:enabled"))?.focus();
      }}>Clear calendar</Button>
    </div>
  );
  const editSlot = (field: keyof CalendarSlot, text: string) => {
    if (!value) return;
    touch(field);
    setNow(new Date());
    setRefusal(undefined);
    change({ ...value, slot: { ...value.slot, [field]: text } });
  };
  const editGuests = (text: string) => {
    if (!value) return;
    setGuestText(text);
    setNow(new Date());
    const guests = parseGuests(text);
    if (sameList(guests, value.guests)) return;
    setRefusal(undefined);
    change({ ...value, guests });
  };
  // The text as typed while it still reads as the selection's guests, else the guests themselves.
  const guestValue =
    value && sameList(parseGuests(guestText), value.guests)
      ? guestText
      : (value?.guests.join(", ") ?? "");
  const field = (name: CalendarField, ...hints: string[]) => {
    const invalid = problem?.field === name;
    const describedBy = [invalid ? `${id}-${name}-problem` : "", ...hints]
      .filter(Boolean)
      .join(" ");
    return {
      id: `${id}-${name}`,
      ref: (node: HTMLElement | null) => {
        fields.current[name] = node;
      },
      "aria-invalid": invalid || undefined,
      "aria-describedby": describedBy || undefined,
      onBlur: () => touch(name),
    };
  };
  const problemOf = (name: CalendarField) => (
    <FieldProblem
      id={`${id}-${name}-problem`}
      problem={problem?.field === name ? problem.problem : undefined}
    />
  );
  const guestCount = value?.guests.length ?? 0;
  return (
    <div className="space-y-2 px-2 pb-2 text-sm">
      <label className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1">
        Google Calendar
        <select
          ref={picker}
          className="h-9 min-w-0 max-w-full rounded-button border border-input bg-card px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11"
          disabled={locked}
          aria-describedby={value ? help : undefined}
          value={value?.mode ?? ""}
          onChange={(event) => {
            const mode = event.target.value;
            setNow(new Date());
            if (!mode) {
              forget();
              change();
              return;
            }
            if (!account || !isMode(mode) || (mode === "invite" && !account.send)) return;
            if (value) {
              // The slot carries over. A draft and an invitation share their guests; checking
              // availability takes none.
              setRefusal(undefined);
              change({ ...value, mode, guests: mode === "availability" ? [] : value.guests });
              return;
            }
            forget();
            change({
              accountId: account.id,
              mode,
              slot: { date: "", start: "", end: "", timeZone: browserTimeZone() },
              guests: [],
            });
          }}
        >
          <option value="">Off for this task</option>
          <option value="availability">Check availability</option>
          <option value="draft">Private draft</option>
          {account?.send && <option value="invite">Invite after approval</option>}
        </select>
      </label>
      {value && <p id={help} className="text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
        {value.mode==="draft" ? "Saved in SignLoop only. Google won’t be contacted." :
          value.mode==="availability" ? "Check only your primary calendar. No invitations will be sent." :
          "Check your primary calendar and review the invitation before sending."}
        {" "}<bdi>{account?.email}</bdi>
        <span className="block">
          {value.mode === "availability"
            ? "Your message can be a short question, such as “Am I free?”"
            : "Describe the meeting in your message. SignLoop writes the invitation’s title and description from it."}
        </span>
      </p>}
      {/* On a phone these fields can make the composer taller than the chat column. The marker
          lets that column scroll while they are open (chat-panel.tsx), so Send stays reachable. */}
      {value && (
        <fieldset data-calendar-fields="" disabled={locked} className="min-w-0">
          <legend className="sr-only">
            {value.mode === "availability" ? "Time to check" : "Meeting time and guests"}
          </legend>
          {/* Phones stack the date, the two times side by side, the zone and the guests. */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="col-span-2 min-w-0 sm:col-span-1">
              <Label htmlFor={`${id}-date`}>Date</Label>
              <Input
                {...field("date")}
                type="date"
                required
                className={FIELD_CLASS}
                value={value.slot.date}
                onChange={(event) => editSlot("date", event.target.value)}
              />
              {problemOf("date")}
            </div>
            <div className="min-w-0">
              <Label htmlFor={`${id}-start`}>Start</Label>
              <Input
                {...field("start")}
                type="time"
                required
                className={FIELD_CLASS}
                value={value.slot.start}
                onChange={(event) => editSlot("start", event.target.value)}
              />
              {problemOf("start")}
            </div>
            <div className="min-w-0">
              <Label htmlFor={`${id}-end`}>End</Label>
              <Input
                {...field("end")}
                type="time"
                required
                className={FIELD_CLASS}
                value={value.slot.end}
                onChange={(event) => editSlot("end", event.target.value)}
              />
              {problemOf("end")}
            </div>
            <div className="col-span-2 min-w-0 sm:col-span-1">
              <Label htmlFor={`${id}-timeZone`}>Time zone</Label>
              {/* Always set, so not marked required: a required select must start with an empty option. */}
              <select
                {...field("timeZone")}
                className={cn(SELECT_CLASS, FIELD_CLASS)}
                value={value.slot.timeZone}
                onChange={(event) => editSlot("timeZone", event.target.value)}
              >
                {zones.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
              {problemOf("timeZone")}
            </div>
            {value.mode !== "availability" && (
              <div className="col-span-2 min-w-0 sm:col-span-4">
                <Label htmlFor={`${id}-guests`}>Guests</Label>
                <Input
                  {...field("guests", `${id}-guests-hint`)}
                  type="text"
                  inputMode="email"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  className={FIELD_CLASS}
                  value={guestValue}
                  onChange={(event) => editGuests(event.target.value)}
                />
                {problemOf("guests")}
                <p
                  id={`${id}-guests-hint`}
                  className="text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]"
                >
                  Up to {MAX_CALENDAR_GUESTS} email addresses, separated by commas or spaces.
                  {/* How the field was read, so a split or merged address shows before sending. */}
                  {guestCount > 0 &&
                    ` Read as ${guestCount === 1 ? "1 guest" : `${guestCount} guests`}: ${value.guests.join(", ")}`}
                </p>
              </div>
            )}
          </div>
        </fieldset>
      )}
    </div>
  );
}

export function ComputeChoice({
  checked,
  change,
  disabled,
}: {
  checked: boolean;
  change: (checked: boolean) => void;
  disabled: boolean;
}) {
  const images = useAuiState((s) =>
    s.composer.attachments.some((file) => file.type === "image"),
  );
  const running = useAuiState((s) => s.thread.isRunning);
  if (images) return null;
  return (
    <label className="flex min-h-11 cursor-pointer items-start gap-2 px-2 pb-2 text-sm">
      <input
        type="checkbox"
        className="mt-1 size-4 shrink-0 accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        checked={checked}
        disabled={running || disabled}
        onChange={(event) => change(event.target.checked)}
      />
      <span>
        Run and test Python or JavaScript for this task
        <span className="block text-xs text-muted-foreground">
          Code runs offline in a temporary Vercel Sandbox with copies of the
          files you select. Web research is off.
        </span>
      </span>
    </label>
  );
}

export function TemporaryTaskOffer({
  onCopy,
  onPromote,
  promoting = false,
  promoteError = null,
  turns = false,
}: {
  onCopy: (draft: SavedDraft) => void;
  onPromote?: (draft: SavedDraft) => void;
  promoting?: boolean;
  promoteError?: string | null;
  /** Saved chats choose nothing before sending, so the offer names no limit. */
  turns?: boolean;
}) {
  const text = useAuiState((s) => s.composer.text);
  const hasMessages = useAuiState((s) => s.thread.messages.length > 0);
  const running = useAuiState((s) => s.thread.isRunning);
  const moveButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Disabling a focused button during a save can leave focus on the page.
    if (promoteError && !promoting && document.activeElement === document.body)
      moveButton.current?.focus();
  }, [promoteError, promoting]);
  if (!text.trim()) return null;
  const suggestion = suggestedBudget(text);
  const budget = suggestion ?? 30;
  const canPromote = Boolean(onPromote && hasMessages);
  const offer = (
    <div data-task-offer="" className="mx-auto mb-2 max-w-3xl space-y-2 rounded-card border bg-card px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 basis-60">
          {canPromote
            ? "Copy just the draft, or save the messages and web excerpts too. Files can’t move."
            : turns
              ? "Long work needs a saved chat. Copy just the draft text."
              : "Background work needs a saved chat. Copy just the draft text."}
          {" "}
          {turns
            ? "You can edit the draft before sending."
            : `You can edit the draft and the ${budget}-minute limit before sending.`}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={canPromote ? "ghost" : "outline"}
            className="[@media(pointer:coarse)]:min-h-11"
            disabled={promoting}
            onClick={() => onCopy({ text, budget })}
          >
            Copy to saved chat
          </Button>
          {canPromote && (
            <Button
              ref={moveButton}
              type="button"
              size="sm"
              variant="outline"
              className="h-auto max-w-full whitespace-normal py-2 [@media(pointer:coarse)]:min-h-11"
              disabled={promoting || running}
              onClick={() => onPromote?.({ text, budget })}
            >
              {promoting ? "Moving…" : "Move conversation to saved chat"}
            </Button>
          )}
        </div>
      </div>
      {promoteError ? (
        <p className="text-xs text-destructive" role="alert">
          {promoteError}
        </p>
      ) : null}
    </div>
  );
  // A missed suggestion must still leave a way to request background work.
  if (suggestion && !turns) return offer;
  return (
    <details className="mx-auto mb-2 max-w-3xl text-sm">
      <summary className="cursor-pointer rounded-button py-2 text-subtle-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11">
        {turns ? "Continue in a saved chat" : "Background task options"}
      </summary>
      {offer}
    </details>
  );
}
