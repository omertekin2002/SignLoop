import type { CalendarTask } from "./calendar/types";
import type { TaskApproval, TaskEffect } from "@/lib/chat-approval";
import type { ChatQuoteChecks } from "@/lib/chat-quote-checks";
import type { StoredApproval } from "./approvals";
import type { ContractTarget } from "./focus";
import type { ModelMessage } from "ai";
import type { ChatDecisionProposal } from "@repo/chat-engine/chat-decision";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import type { ChatPlanItem } from "@/lib/chat-plan";
import type { ProgressEntry, TaskBudgetMinutes, TaskUsage } from "./budget";

// The browser imports only these wire types. Private checkpoints never cross the boundary.
export const FINISHED = [
  "completed",
  "partial",
  "blocked",
  "cancelled",
  "failed",
] as const;
export type EndStatus = (typeof FINISHED)[number];
export type RunStatus =
  | EndStatus
  | "queued"
  | "starting"
  | "working"
  | "verifying"
  | "waiting"
  | "paused"
  | "needs_input"
  | "stopping";
export function isFinished(status: RunStatus): status is EndStatus {
  return (FINISHED as readonly string[]).includes(status);
}
export function isRunStatus(value: unknown): value is RunStatus {
  return (
    typeof value === "string" &&
    [
      ...FINISHED,
      "queued",
      "starting",
      "working",
      "verifying",
      "waiting",
      "paused",
      "needs_input",
      "stopping",
    ].includes(value)
  );
}
export type RunReceipt = {
  id: string;
  threadId: string;
  turnId: string;
  status: RunStatus;
};
export type RunInput = {
  text: string;
  files: ChatFileInfo[];
  budgetMinutes: TaskBudgetMinutes;
  focusContractId?: string;
  compute?: true;
  calendar?: CalendarTask;
};
export type RunCommand =
  | { type: "pause" | "resume" | "stop" }
  | { type: "approval"; operationId: string; approved: boolean }
  | { type: "reconcile"; operationId: string }
  | { type: "cancel_job"; jobId: string }
  | { type: "steer" | "queue_next"; text: string };
export type RunEvent = {
  seq: number;
  version: number;
  status: RunStatus;
  message: string;
  createdAt: string;
};
export type Requirement = {
  id: string;
  instruction: number;
  criterion: string;
  evidence: string;
  dependsOn: string[];
  exception?: string;
};
export type Verdict = {
  requirementId: string;
  goalVersion: number;
  verifier: string;
  candidateDigest: string;
  status: "passed" | "failed" | "exception" | "unverified";
  feedback: string;
  sourceIds: string[];
};
export type FileRef = {
  id: string;
  fileId: string;
  revision: number;
  digest: string;
  name: string;
  mediaType: string;
  size: number;
};
export type SourceRef = {
  id: string;
  url: string;
  title: string;
  status: number;
  browserState?: string;
};
export type RunSnapshot = {
  id: string;
  threadId: string;
  turnId: string;
  version: number;
  goalVersion: number;
  lastSeq: number;
  status: RunStatus;
  message: string;
  input: RunInput;
  amendments: string[];
  requirements: { id: string; criterion: string; checked: boolean }[];
  assumptions: string[];
  files: Pick<FileRef, "name" | "size" | "id" | "revision">[];
  sources: SourceRef[];
  approvals?: TaskApproval[];
  effects?: TaskEffect[];
  queued: string | null;
  jobs?: {
    id: string;
    tool: "run_code" | "run_tests";
    revision: number;
    goalVersion: number;
    name: string;
    status: "running" | "passed" | "failed" | "interrupted";
    summary: string;
    exitCode: number | null;
    stdout: string;
    stderr: string;
  }[];
  /** The latest research delegation's app-written projection, by label only. */
  researchers?: {
    label: "Researcher 1" | "Researcher 2";
    status: "working" | "reported" | "stopped" | "superseded";
    products: number;
    pagesRead: number;
    unreadable: string[];
  }[];
  remainingMs: number;
  asOf: string;
  expiresAt: string | null;
};

export type Proposal = {
  callId: string;
  tool: string;
  input: unknown;
  effect: "read" | "draft" | "local" | "external";
  approval?: StoredApproval;
  approved?: boolean | null;
};
export type RunAction = Proposal & {
  id: string;
  batch: number;
  ordinal: number;
  goalVersion: number;
  state:
    | "pending"
    | "executing"
    | "proposed"
    | "denied"
    | "succeeded"
    | "failed"
    | "obsolete"
    | "unknown";
  result: unknown;
  receipt: unknown;
  digest: string;
};
export type SourceCapture = SourceRef & {
  screenshotDigest?: string;
  passage: string;
  digest: string;
  actionId: string;
};
export type RunCandidate = {
  text: string;
  files: FileRef[];
  goalVersion: number;
};
/** No authorization is ever inferred from model-authored plan items or message text. */
export type RunWork = {
  amendments: string[];
  requirements: Requirement[];
  checks: Verdict[];
  assumptions: string[];
  history: ModelMessage[];
  progress: ProgressEntry[];
  next: "plan" | "decide" | "act" | "verify" | "review" | "publish" | "finish";
  batch?: number;
  pending?: ModelMessage[];
  pendingCalls?: ChatDecisionProposal[];
  exceptions?: string[];
  provider?: string;
  model?: string;
  candidate?: RunCandidate;
  verifiedDigest?: string;
  evidenceDigest?: string;
  effectDigest?: string;
  calendarDigest?: string;
  quoteChecks?: ChatQuoteChecks;
  computeProof?: {
    digest: string;
    script: Pick<FileRef, "id" | "digest">;
  };
  reviewBytes?: number;
  discardedDrafts?: string[];
  deliveryIds?: string[];
  reviewedDigest?: string;
  feedback?: string;
  plan?: ChatPlanItem[];
  question?: string;
  ending?: { status: Exclude<EndStatus, "completed">; reason: string };
  retries?: number;
  readRetries?: number;
};
export const initialWork = (): RunWork => ({
  amendments: [],
  requirements: [],
  checks: [],
  assumptions: [],
  history: [],
  progress: [],
  next: "plan",
});
export type RunRow = {
  id: string;
  threadId: string;
  userId: string;
  turnId: string;
  input: RunInput;
  inputDigest: string;
  version: number;
  goalVersion: number;
  status: RunStatus;
  lastSeq: number;
  commandSeq: number;
  message: string;
  work: RunWork;
  usage: TaskUsage;
  generation: number;
  slot: string | null;
  leaseLive: boolean;
  dispatchKey: string;
  workflowId: string | null;
  remainingMs: number;
  wakeInMs: number;
  asOf: Date;
  expiresAt: Date | null;
  runtimeVersion: number;
  focus?: ContractTarget | null;
};
export type Dispatch = { id: string; dispatchKey: string };
export type WorkerIdentity = Dispatch & { workflowId: string };
export type Lease = WorkerIdentity & {
  userId: string;
  threadId: string;
  version: number;
  generation: number;
  goalVersion: number;
  operation: string;
  actionId?: string;
  /** A read group in ordinal order. Never set together with actionId. */
  actionIds?: string[];
  /** commitLeased may write captures and member results before saveStep. */
  streamed?: true;
  /** A calendar read-back that uses the last of its send's allowance. */
  lastReadback?: boolean;
};
