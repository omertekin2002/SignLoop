"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import type { CalendarTaskApproval, TaskApproval } from "@/lib/chat-approval";
import { cn, isRecord } from "@/lib/utils";
import type { ApprovalChoice } from "./chat-task-approvals";

// RFC 3339 date-time with seconds and an explicit offset, as Google Calendar takes it.
const RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
// A literal address with one @ and a dotted domain. Invisible characters are refused separately.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Control characters other than line breaks and tabs, and the bidirectional overrides and
 * isolates that can make text read differently from what is sent. */
function disguised(text: string) {
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (
      (code < 0x20 && char !== "\n" && char !== "\r" && char !== "\t") ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    )
      return true;
  }
  return false;
}

function isAddress(value: unknown): value is string {
  return (
    typeof value === "string" && EMAIL.test(value) && !/\p{C}/u.test(value)
  );
}

function isInstant(value: unknown): value is string {
  return (
    typeof value === "string" &&
    RFC3339.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || /\p{C}/u.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The start and end in the event's own time zone, or null when the browser can't format them. */
function describeWindow(start: string, end: string, timeZone: string) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
      timeZone,
    }).formatRange(new Date(start), new Date(end));
  } catch {
    return null;
  }
}

/**
 * The invitation exactly as the server stored it, or null when any part is missing, malformed
 * or could read differently from what Google would send. A null answer leaves only Deny.
 */
export function readCalendarApproval(
  approval: TaskApproval,
): CalendarTaskApproval | null {
  const value: unknown = approval;
  if (
    !isRecord(value) ||
    value.kind !== "calendar" ||
    value.tool !== "send_invitation" ||
    value.cost !== 0 ||
    typeof value.operationId !== "string" ||
    !value.operationId ||
    typeof value.draftId !== "string" ||
    !value.draftId ||
    typeof value.goalVersion !== "number" ||
    typeof value.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(value.expiresAt))
  )
    return null;
  const { account, input } = value;
  // Sending needs the invitation permission; an account without it can't be the sender.
  if (
    !isRecord(account) ||
    typeof account.id !== "string" ||
    !account.id ||
    !isAddress(account.email) ||
    account.send !== true
  )
    return null;
  if (
    !isRecord(input) ||
    typeof input.title !== "string" ||
    !input.title.trim() ||
    disguised(input.title) ||
    typeof input.description !== "string" ||
    disguised(input.description) ||
    !isInstant(input.start) ||
    !isInstant(input.end) ||
    Date.parse(input.end) <= Date.parse(input.start) ||
    !isTimeZone(input.timeZone) ||
    !describeWindow(input.start, input.end, input.timeZone) ||
    !Array.isArray(input.attendees) ||
    !input.attendees.length ||
    !input.attendees.every(isAddress)
  )
    return null;
  const attendees: string[] = input.attendees;
  // Google sends one invitation per address, so a repeated guest would misstate the list.
  const unique = new Set(attendees.map((address) => address.toLowerCase()));
  if (unique.size !== attendees.length) return null;
  return approval as CalendarTaskApproval;
}

// A setTimeout delay longer than this runs at once, so a later expiry is awaited in steps.
const LONGEST_TIMEOUT = 2_147_483_647;

/**
 * Whether the approval's expiry has passed by the server's clock: checked on mount and again
 * when it comes. This device's clock may be off, so it measures only the time since the snapshot
 * the server read at `asOf` was received here.
 */
function useExpired(expiresAt: string, asOf: string, received: number) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const read = Date.parse(asOf);
    const deadline =
      Date.parse(expiresAt) + (Number.isFinite(read) ? received - read : 0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const remaining = deadline - Date.now();
      setExpired(remaining <= 0);
      if (remaining > 0)
        timer = setTimeout(check, Math.min(remaining, LONGEST_TIMEOUT));
    };
    check();
    return () => clearTimeout(timer);
  }, [expiresAt, asOf, received]);
  return expired;
}

function Row({
  label,
  muted,
  children,
}: {
  label: string;
  muted?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-3">
      <dt className="text-[13px] font-medium text-subtle-foreground">
        {label}
      </dt>
      <dd
        className={cn(
          "whitespace-pre-wrap text-sm [overflow-wrap:anywhere]",
          muted ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {children}
      </dd>
    </div>
  );
}

/**
 * One calendar invitation the task asks to send. It is always the only request of its step,
 * so it carries no numbering. Its `<h3>` takes focus as other approval headings do.
 */
export function CalendarApprovalCard({
  approval,
  goalVersion,
  asOf,
  received,
  busy,
  disabled,
  onDecide,
  actionClassName,
}: {
  approval: CalendarTaskApproval;
  goalVersion: number;
  /** When the server read the task's snapshot, by its clock. */
  asOf: string;
  /** When this device received that snapshot, by its own clock. */
  received: number;
  busy: ApprovalChoice | undefined;
  disabled: boolean;
  onDecide: (choice: ApprovalChoice) => void;
  actionClassName?: string;
}) {
  const headingId = useId();
  const cautionId = useId();
  const { operationId, decision, account, input } = approval;
  const when = describeWindow(input.start, input.end, input.timeZone);
  const answering = busy?.operationId === operationId ? busy : undefined;
  // Past its expiry the invitation can no longer be sent, so the card stops offering an answer.
  const expired = useExpired(approval.expiresAt, asOf, received);
  const heading = useRef<HTMLHeadingElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  // An answer disabled while it has focus would drop it to the page, so focus stays on the request.
  useLayoutEffect(() => {
    if (expired && actions.current?.contains(document.activeElement))
      heading.current?.focus();
  }, [expired]);
  return (
    <section
      aria-labelledby={headingId}
      className="rounded-card border border-border bg-card p-4 text-card-foreground"
    >
      <p className="text-xs font-medium uppercase tracking-wide text-primary-text">
        {decision ? "Answer recorded" : "Approval required"}
      </p>
      <h3
        ref={heading}
        id={headingId}
        // A task moves focus here when an answer is refused and focus was dropped.
        tabIndex={-1}
        className="mt-1 rounded-sm text-base font-semibold leading-6 text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        Send calendar invitation
      </h3>

      <dl className="mt-3 space-y-2.5 border-t border-border pt-3 text-sm">
        <Row label="Title">{input.title}</Row>
        <Row label="Description" muted={!input.description}>
          {input.description || "No description"}
        </Row>
        <Row label="Guests">
          <ul className="space-y-0.5">
            {input.attendees.map((address) => (
              <li key={address}>{address}</li>
            ))}
          </ul>
        </Row>
        <Row label="When">{when}</Row>
        <Row label="Start">{input.start}</Row>
        <Row label="End">{input.end}</Row>
        <Row label="Time zone">{input.timeZone}</Row>
        <Row label="Google account">{account.email}</Row>
        <Row label="Calendar">Primary calendar</Row>
        <Row label="Guest access">
          SignLoop asks Google to email this invitation to each guest. Guests can&apos;t invite
          others, change the event or see the guest list.
        </Row>
        <Row label="Expires">
          {new Date(approval.expiresAt).toLocaleString()}. If you don&apos;t
          answer by then, nothing is sent.
        </Row>
        <Row label="Cost">No charge</Row>
        {approval.goalVersion !== goalVersion ? (
          <Row label="Proposed" muted>
            Before your latest update
          </Row>
        ) : null}
      </dl>

      {decision ? (
        <p className="mt-4 border-t border-border pt-3 text-sm text-muted-foreground">
          {decision.approved
            ? "Approved. SignLoop checks your calendar again before sending."
            : "Denied. This invitation won't be sent."}
        </p>
      ) : (
        <div className="mt-4 space-y-3 border-t border-border pt-3">
          {/* Polite, so an expiry while the card is open is announced. Once expired, the card
              offers no answer, so it names the task's own controls as the way on. */}
          <p
            id={cautionId}
            aria-live="polite"
            className="text-sm text-muted-foreground"
          >
            {expired ? (
              "The approval window has ended. Refresh to see this task's latest state, then stop it or change its direction."
            ) : (
              <>
                Once sent, SignLoop can&apos;t take it back. To call the meeting
                off, cancel it in Google Calendar.
              </>
            )}
          </p>
          <div ref={actions} className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className={actionClassName}
              disabled={disabled || !!busy || expired}
              aria-describedby={cautionId}
              onClick={() => onDecide({ operationId, approved: true })}
            >
              {answering?.approved ? "Approving…" : "Send invitation"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={actionClassName}
              disabled={disabled || !!busy || expired}
              onClick={() => onDecide({ operationId, approved: false })}
            >
              {answering && !answering.approved ? "Denying…" : "Deny"}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
