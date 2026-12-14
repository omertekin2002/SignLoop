"use client";

import { useId } from "react";
import { Button } from "@/components/ui/button";
import type { PendingToolApproval } from "@/lib/chat-approval";
import {
  CLARIFY_DECISION_STATE_LABELS,
  isClarifyDecisionState,
} from "@/lib/clarify-decision-constants";

export type ChatApprovalCardProps = {
  request: PendingToolApproval;
  busyDecision?: "approve" | "deny" | null;
  disabled?: boolean;
  error?: string | null;
  onApprove: (request: PendingToolApproval) => void;
  onDeny: (request: PendingToolApproval) => void;
};

type ApprovalRow = {
  label: string;
  value: string;
  muted?: boolean;
};

type ApprovalDetails = {
  heading: string;
  rows: readonly ApprovalRow[];
};

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.trim() ? value : null;
}

function describeApproval(request: PendingToolApproval): ApprovalDetails {
  const { input } = request;

  switch (request.tool) {
    case "record_decision": {
      const itemLabel =
        readNonEmptyString(input.itemLabel) ?? "Unspecified item";
      const stateLabel = isClarifyDecisionState(input.state)
        ? CLARIFY_DECISION_STATE_LABELS[input.state]
        : (readNonEmptyString(input.state) ?? "Unknown state");
      const reason = readNonEmptyString(input.reason);
      return {
        heading: "Approve checklist decision",
        rows: [
          { label: "Item", value: itemLabel },
          { label: "New state", value: stateLabel },
          {
            label: "Reason",
            value: reason ?? "No reason provided",
            muted: !reason,
          },
        ],
      };
    }
    case "save_notes": {
      const acceptanceReasons = readNonEmptyString(input.acceptanceReasons);
      const openQuestions = readNonEmptyString(input.openQuestions);
      return {
        heading: "Approve contract notes update",
        rows: [
          {
            label: "Acceptance reasons",
            value: acceptanceReasons ?? "Cleared",
            muted: !acceptanceReasons,
          },
          {
            label: "Open questions",
            value: openQuestions ?? "Cleared",
            muted: !openQuestions,
          },
        ],
      };
    }
    case "set_party": {
      const party = readNonEmptyString(input.party);
      return {
        heading: "Approve confirmed party",
        rows: [
          {
            label: "Confirmed party",
            value: party ?? "Clear confirmed party",
            muted: !party,
          },
        ],
      };
    }
    case "set_jurisdiction": {
      const jurisdiction = readNonEmptyString(input.jurisdiction);
      return {
        heading: "Approve confirmed jurisdiction",
        rows: [
          {
            label: "Confirmed jurisdiction",
            value: jurisdiction ?? "Clear confirmed jurisdiction",
            muted: !jurisdiction,
          },
        ],
      };
    }
  }
}

/**
 * Explicit owner-approval card for pending chat write tools. Displays the exact fields that will
 * be saved or cleared before running a workspace mutation.
 */
export function ChatApprovalCard({
  request,
  busyDecision = null,
  disabled = false,
  error = null,
  onApprove,
  onDeny,
}: ChatApprovalCardProps) {
  const headingId = useId();
  const details = describeApproval(request);
  const isDisabled = disabled || Boolean(busyDecision);
  const errorMessage = readNonEmptyString(error);
  const contract =
    request.contractTitle ?? readNonEmptyString(request.input.contractId);
  const rows: readonly ApprovalRow[] = contract
    ? [{ label: "Contract", value: contract }, ...details.rows]
    : details.rows;
  const decision = request.decision;

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-card border border-border bg-card p-4 text-card-foreground"
    >
      <p className="text-xs font-medium uppercase tracking-wide text-primary-text">
        {decision ? "Answer recorded" : "Approval required"}
      </p>
      <h3
        id={headingId}
        className="mt-1 text-base font-semibold leading-6 text-foreground"
      >
        {details.heading}
      </h3>

      <dl className="mt-3 space-y-2.5 border-t border-border pt-3 text-sm">
        {rows.map((row) => (
          <div
            key={row.label}
            className="grid min-w-0 grid-cols-1 gap-1 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-3"
          >
            <dt className="text-[13px] font-medium text-subtle-foreground">
              {row.label}
            </dt>
            <dd
              className={
                row.muted
                  ? "whitespace-pre-wrap break-words text-sm text-muted-foreground"
                  : "whitespace-pre-wrap break-words text-sm text-foreground"
              }
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>

      {errorMessage ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {errorMessage}
        </p>
      ) : null}

      {decision ? (
        <p className="mt-4 border-t border-border pt-3 text-sm text-muted-foreground">
          {decision.approved
            ? "Approved. It runs once you answer the other requests."
            : "Denied. Answer the other requests to continue."}
        </p>
      ) : (
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <Button
            type="button"
            size="sm"
            disabled={isDisabled}
            onClick={() => onApprove(request)}
          >
            {busyDecision === "approve" ? "Approving…" : "Approve"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isDisabled}
            onClick={() => onDeny(request)}
          >
            {busyDecision === "deny" ? "Denying…" : "Deny"}
          </Button>
        </div>
      )}
    </section>
  );
}
