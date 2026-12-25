import type { CalendarAccount, CalendarInvitation } from "./chat-runs/calendar/types";
import { isRecord } from "@/lib/utils";

// Browser-safe (no `ai` or `zod` runtime imports) so chat UI components, client stream parsing,
// and server persistence share the exact same pending-approval contract.

export const CONTRACT_WRITE_TOOL_NAMES = [
  "record_decision",
  "save_notes",
  "set_party",
  "set_jurisdiction",
] as const;

export type ContractWriteToolName = (typeof CONTRACT_WRITE_TOOL_NAMES)[number];

const WRITE_TOOL_SET: ReadonlySet<string> = new Set(CONTRACT_WRITE_TOOL_NAMES);

export function isContractWriteToolName(
  value: unknown,
): value is ContractWriteToolName {
  return typeof value === "string" && WRITE_TOOL_SET.has(value);
}

export const MAX_APPROVAL_REASON_CHARACTERS = 500;
const MAX_CONTRACT_TITLE_CHARACTERS = 300;

/** The owner's answer to one request, kept until every request of the paused step has one. */
export type ToolApprovalDecision = { approved: boolean; reason?: string };

/** One owner-approval request surfaced to the chat client and stored until approved or denied. */
export type PendingToolApproval = {
  approvalId: string;
  tool: ContractWriteToolName;
  input: Record<string, unknown>;
  /** The owner's title for `input.contractId`, read on the server so the card names the contract. */
  contractTitle?: string;
  /** Set once the owner answered while other requests of the same step still wait. */
  decision?: ToolApprovalDecision;
};

export const MAX_PENDING_APPROVALS = 8;

function parseDecision(value: unknown): ToolApprovalDecision | undefined {
  if (!isRecord(value) || typeof value.approved !== "boolean") return undefined;
  const reason =
    typeof value.reason === "string"
      ? value.reason.slice(0, MAX_APPROVAL_REASON_CHARACTERS)
      : "";
  return { approved: value.approved, ...(reason ? { reason } : {}) };
}

export function parsePendingToolApproval(
  value: unknown,
): PendingToolApproval | null {
  if (
    !isRecord(value) ||
    typeof value.approvalId !== "string" ||
    !value.approvalId.trim() ||
    value.approvalId.length > 200 ||
    !isContractWriteToolName(value.tool) ||
    !isRecord(value.input)
  ) {
    return null;
  }
  const contractTitle =
    typeof value.contractTitle === "string" && value.contractTitle.trim()
      ? value.contractTitle.slice(0, MAX_CONTRACT_TITLE_CHARACTERS)
      : undefined;
  const decision = parseDecision(value.decision);
  return {
    approvalId: value.approvalId,
    tool: value.tool,
    input: value.input,
    ...(contractTitle ? { contractTitle } : {}),
    ...(decision ? { decision } : {}),
  };
}

export function parsePendingToolApprovals(
  value: unknown,
): PendingToolApproval[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: PendingToolApproval[] = [];
  for (const item of value) {
    const approval = parsePendingToolApproval(item);
    if (approval) parsed.push(approval);
    if (parsed.length === MAX_PENDING_APPROVALS) break;
  }
  return parsed.length ? parsed : undefined;
}

/** True while at least one request of a paused step still waits for the owner. */
export function hasUndecidedApproval(
  approvals: readonly PendingToolApproval[] | undefined,
): boolean {
  return Boolean(approvals?.some((approval) => !approval.decision));
}

/** Timed tasks address an immutable operation, never a client-supplied change.
 * Only the original contract card above is accepted by the legacy chat stream. */
export type TaskApprovalBase = {
  operationId: string;
  goalVersion: number;
  expiresAt: string;
  cost: 0;
  decision?: Pick<ToolApprovalDecision, "approved">;
};

export type ContractTaskApproval = TaskApprovalBase & {
  kind: "contract";
  tool: ContractWriteToolName;
  contractTitle: string;
  input: Record<string, unknown>;
};
export type CalendarTaskApproval = TaskApprovalBase & {
  kind: "calendar";
  tool: "send_invitation";
  account: CalendarAccount;
  input: CalendarInvitation;
  draftId: string;
};
export type TaskApproval = ContractTaskApproval | CalendarTaskApproval;

export type TaskEffect = {
  operationId: string;
  tool: string;
  /** "executing": a calendar send was claimed and may be in flight. Only read-back resolves it. */
  state: "succeeded" | "failed" | "denied" | "unknown" | "obsolete" | "executing";
  summary: string;
};

const changeNames: Record<ContractWriteToolName, string> = {
  save_notes: "Contract notes",
  set_party: "Confirmed party",
  set_jurisdiction: "Confirmed jurisdiction",
  record_decision: "Checklist decision",
};

/** Shared by the active card and saved reply. Only the owner sees this projection. */
export function describeTaskEffect(
  tool: string,
  state: string,
  summary: string,
) {
  if (tool === "send_invitation") {
    if (state === "denied")
      return "Calendar invitation — you declined it. Nothing was sent.";
    if (state === "obsolete")
      return "Calendar invitation — you approved it, but it was not sent.";
    if (state === "executing")
      return "Calendar invitation — sending now. SignLoop checks Google Calendar before doing anything else.";
    if (state === "unknown")
      return "Outcome unknown. Check Google Calendar before trying again.";
  }
  const label = isContractWriteToolName(tool) ? changeNames[tool] : "Change";
  if (state === "denied")
    return label + " — you declined this change. It was not made.";
  if (state === "obsolete")
    return label + " — you approved this change, but it was not made.";
  if (state === "unknown")
    return "Outcome unknown. Check the destination before trying again.";
  return summary.slice(0, 500);
}

/** What a unified turn asks its owner to approve. Built on the server from the saved operation; the
 * browser only sends back its id. Text a model wrote has its invisible characters spelled out. */
export type TurnContractApproval = ContractTaskApproval & {
  /** What the change replaces, as it is now. */
  replaces?: string;
  /** Fields of the input that already hold what they would be set to. */
  unchanged?: string[];
};
export type OutboundTurnApproval = TaskApprovalBase & {
  kind: "outbound";
  tool: "search_web" | "read_url" | "http_get" | "generate_image" | "download_to_workspace";
  /** Exactly what would be sent. */
  text: string;
  destination: string;
  reason: "private" | "address";
};
export type PlanTurnApproval = TaskApprovalBase & {
  kind: "plan";
  tool: "start_plan";
  items: string[];
};
/** The first Python cell of a reply. The answer counts for every cell of it. */
export type PythonTurnApproval = TaskApprovalBase & {
  kind: "python";
  tool: "python";
  code: string;
  description?: string;
};
export type TurnApproval =
  | PythonTurnApproval
  | TurnContractApproval
  | OutboundTurnApproval
  | PlanTurnApproval;

/** One approved, declined or cancelled operation of a unified turn, in words. */
export type TurnEffect = {
  operationId: string;
  tool: string;
  state: "succeeded" | "failed" | "denied" | "unknown" | "obsolete";
  summary: string;
};
