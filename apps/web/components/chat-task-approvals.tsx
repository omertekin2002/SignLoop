"use client";

import { useId } from "react";
import {
  Ban,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
} from "lucide-react";
import {
  ChatApprovalCard,
  type ChatApprovalRow,
} from "@/components/chat-approval-card";
import {
  CalendarApprovalCard,
  readCalendarApproval,
} from "@/components/chat-calendar-approval";
import { Button } from "@/components/ui/button";
import {
  isContractWriteToolName,
  type ContractTaskApproval,
  type ContractWriteToolName,
  type TaskApproval,
  type TaskEffect,
} from "@/lib/chat-approval";
import { cn } from "@/lib/utils";

/** The request whose answer is being sent. */
export type ApprovalChoice = { operationId: string; approved: boolean };

const destinations: Record<ContractWriteToolName, string> = {
  record_decision: "The contract's Before you sign checklist",
  save_notes: "The contract's notes",
  set_party: "The contract's confirmed party",
  set_jurisdiction: "The contract's confirmed jurisdiction",
};

function localTime(iso: string) {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? iso : new Date(time).toLocaleString();
}

/** Only a request the card can show in full may be approved. */
function describable(approval: TaskApproval): approval is ContractTaskApproval {
  return (
    approval.kind === "contract" &&
    isContractWriteToolName(approval.tool) &&
    approval.cost === 0
  );
}

function contractContext(
  approval: ContractTaskApproval,
  goalVersion: number,
): ChatApprovalRow[] {
  return [
    { label: "Account", value: "Your SignLoop account" },
    {
      label: "Destination",
      value: `${destinations[approval.tool]} in SignLoop. Nothing is signed or sent.`,
    },
    {
      label: "Expires",
      value: `${localTime(approval.expiresAt)}. If you don't answer by then, nothing is saved.`,
    },
    { label: "Cost", value: "No charge" },
    ...(approval.goalVersion !== goalVersion
      ? [
          {
            label: "Proposed",
            value: "Before your latest update",
            muted: true,
          },
        ]
      : []),
  ];
}

function decisionNote(approved: boolean, othersWaiting: boolean) {
  if (!approved) return "Denied. This change won't be made.";
  return othersWaiting
    ? "Approved. SignLoop makes this change after you answer the other requests."
    : "Approved. SignLoop is making this change.";
}

type CardProps = {
  approval: TaskApproval;
  position: { index: number; total: number };
  busy: ApprovalChoice | undefined;
  disabled: boolean;
  othersWaiting: boolean;
  onDecide: (choice: ApprovalChoice) => void;
  actionClassName?: string;
};

/** A request from a newer release than this page: it can be denied, never approved unseen. */
function UnsupportedApproval({
  approval,
  position,
  busy,
  disabled,
  othersWaiting,
  onDecide,
  actionClassName,
}: CardProps) {
  const headingId = useId();
  const { operationId, decision } = approval;
  const place =
    position.total > 1 ? `${position.index} of ${position.total}` : null;
  return (
    <section
      aria-labelledby={headingId}
      className="rounded-card border border-border bg-card p-4 text-card-foreground"
    >
      <p className="text-xs font-medium uppercase tracking-wide text-primary-text">
        {place ? <span aria-hidden="true">Change {place} · </span> : null}
        {decision ? "Answer recorded" : "Approval required"}
      </p>
      <h3
        id={headingId}
        tabIndex={-1}
        className="mt-1 rounded-sm text-base font-semibold leading-6 text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        A change this page can&apos;t show
        {place ? <span className="sr-only">, change {place}</span> : null}
      </h3>
      <p className="mt-2 text-sm text-muted-foreground">
        Reload the page to see the exact change before approving it. You can
        deny it now or stop the task.
      </p>
      {decision ? (
        <p className="mt-4 border-t border-border pt-3 text-sm text-muted-foreground">
          {decisionNote(decision.approved, othersWaiting)}
        </p>
      ) : (
        <div className="mt-4 border-t border-border pt-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={actionClassName}
            disabled={disabled || !!busy}
            onClick={() => onDecide({ operationId, approved: false })}
          >
            {busy?.operationId === operationId ? "Denying…" : "Deny"}
            {place ? (
              <>
                {" "}
                <span className="sr-only">change {place}</span>
              </>
            ) : null}
          </Button>
        </div>
      )}
    </section>
  );
}

type SnapshotClock = {
  /** When the server read the task's snapshot, by its clock. */
  asOf: string;
  /** When this device received that snapshot, by its own clock. */
  received: number;
};

function TaskApprovalCard(
  props: CardProps & SnapshotClock & { goalVersion: number },
) {
  const { approval, position, busy, disabled, othersWaiting, onDecide } = props;
  if (approval.kind === "calendar") {
    // An invitation is always the only request of its step; anything else is shown as unknown.
    const invitation =
      position.total === 1 ? readCalendarApproval(approval) : null;
    return invitation ? (
      <CalendarApprovalCard
        approval={invitation}
        goalVersion={props.goalVersion}
        asOf={props.asOf}
        received={props.received}
        busy={busy}
        disabled={disabled}
        onDecide={onDecide}
        actionClassName={props.actionClassName}
      />
    ) : (
      <UnsupportedApproval {...props} />
    );
  }
  if (!describable(approval)) return <UnsupportedApproval {...props} />;
  const { operationId, decision } = approval;
  return (
    <ChatApprovalCard
      request={{
        approvalId: operationId,
        tool: approval.tool,
        input: approval.input,
        contractTitle: approval.contractTitle,
        ...(decision ? { decision: { approved: decision.approved } } : {}),
      }}
      context={contractContext(approval, props.goalVersion)}
      decisionNote={
        decision ? decisionNote(decision.approved, othersWaiting) : undefined
      }
      position={position}
      busyDecision={
        busy?.operationId === operationId
          ? busy.approved
            ? "approve"
            : "deny"
          : null
      }
      disabled={disabled}
      actionClassName={props.actionClassName}
      onApprove={() => onDecide({ operationId, approved: true })}
      onDeny={() => onDecide({ operationId, approved: false })}
    />
  );
}

/**
 * The exact changes a paused task asks the owner to approve, answered ones included while
 * their siblings wait. Each card's container carries `data-operation-id` for focus handling.
 * `asOf` and `received` let an expiry be measured by the server's clock, not this device's.
 */
export function TaskApprovals({
  approvals,
  goalVersion,
  asOf,
  received,
  busy,
  disabled,
  onDecide,
  actionClassName,
}: SnapshotClock & {
  approvals: readonly TaskApproval[];
  goalVersion: number;
  busy: ApprovalChoice | undefined;
  disabled: boolean;
  onDecide: (choice: ApprovalChoice) => void;
  actionClassName?: string;
}) {
  const headingId = useId();
  const total = approvals.length;
  const answered = approvals.filter((approval) => approval.decision).length;
  const contractOnly = approvals.every(
    (approval) => approval.kind === "contract",
  );
  const [first] = approvals;
  const invitation =
    total === 1 && first?.kind === "calendar"
      ? readCalendarApproval(first)
      : null;
  return (
    <div role="group" aria-labelledby={headingId} className="space-y-2">
      <h2 id={headingId} className="font-medium">
        {invitation
          ? "An invitation needs your approval"
          : total === 1
            ? "A change needs your approval"
            : `${total} changes need your approval`}
      </h2>
      {/* An approved invitation is sent only if the send's own recheck of free/busy, the
          connection and the expiry passes. Google, not SignLoop, may add a Meet link. */}
      <p className="text-subtle-foreground">
        {contractOnly
          ? "SignLoop saves only the changes you approve, exactly as shown. Approving doesn't sign the contract or send anything to anyone."
          : invitation
            ? "SignLoop checks your primary calendar again just before sending. If the slot is still free and the connection hasn't changed, approving adds this event and asks Google to email each guest. Otherwise nothing is sent. Google may add a Meet link if your Google Calendar settings add one automatically."
            : "SignLoop makes only the changes you approve, exactly as shown."}
      </p>
      {total > 1 && (
        <p
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="text-muted-foreground"
        >
          {answered} of {total} answered. The task continues once you answer
          them all.
        </p>
      )}
      <ol className="space-y-2">
        {approvals.map((approval, index) => (
          <li
            key={approval.operationId}
            data-operation-id={approval.operationId}
          >
            <TaskApprovalCard
              approval={approval}
              goalVersion={goalVersion}
              asOf={asOf}
              received={received}
              position={{ index: index + 1, total }}
              busy={busy}
              disabled={disabled}
              othersWaiting={answered < total}
              onDecide={onDecide}
              actionClassName={actionClassName}
            />
          </li>
        ))}
      </ol>
    </div>
  );
}

const outcomes: Record<
  TaskEffect["state"],
  { icon: typeof CircleCheck; tone: string }
> = {
  succeeded: { icon: CircleCheck, tone: "text-success" },
  denied: { icon: Ban, tone: "text-muted-foreground" },
  obsolete: { icon: Ban, tone: "text-muted-foreground" },
  failed: { icon: CircleX, tone: "text-destructive" },
  unknown: { icon: CircleAlert, tone: "text-highlight" },
  // A calendar send that may be in flight: neither made nor failed until it is read back.
  executing: { icon: CircleDashed, tone: "text-subtle-foreground" },
};

function outcomeLabel(effect: TaskEffect) {
  switch (effect.state) {
    case "succeeded":
      return isContractWriteToolName(effect.tool) ? "Saved" : "Done";
    case "obsolete":
      return "Cancelled · not made";
    case "denied":
      return "Denied · not made";
    case "failed":
      return "Failed · not made";
    case "unknown":
      return "Outcome unknown · check it before trying again";
    case "executing":
      return "Sending · checking the result";
  }
}

/** What the task changed or declined to change, spelled out rather than shown by colour. */
export function TaskEffects({ effects }: { effects: readonly TaskEffect[] }) {
  if (!effects.length) return null;
  return (
    <div>
      <h2 className="font-medium">Changes</h2>
      <ul className="mt-1 space-y-1.5">
        {effects.map((effect) => {
          const { icon: Icon, tone } =
            outcomes[effect.state] ?? outcomes.unknown;
          return (
            <li key={effect.operationId} className="flex items-start gap-2">
              <Icon aria-hidden className={cn("mt-1 size-4 shrink-0", tone)} />
              <span>
                <span className={cn("font-medium", tone)}>
                  {outcomeLabel(effect) ?? "Outcome unknown"}
                </span>{" "}
                · {effect.summary}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
