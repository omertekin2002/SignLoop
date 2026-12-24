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
  /** A short chat reply continued as a background task (the escalated pair). */
  escalation?: { messageId: string };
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
  /** A browser session's steps that led to this capture. Set only for session captures. */
  browserSteps?: { label: string; url?: string }[];
  /** The address the page showed. Set only for session captures. */
  browserLocation?: string;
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
  requirements: {
    id: string;
    criterion: string;
    checked: boolean;
    state?: RequirementState;
    /** Catalogue text only (never checker or reviewer feedback). */
    note?: string;
    unblock?: string;
    interpretation?: string[];
    progress?: { done: number; total: number; unit: "verified" | "found" };
  }[];
  assumptions: string[];
  improvements?: string[];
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
  /** A unified turn this build cannot run or change. It has no controls. */
  parked?: true;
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
  /** The browser session that produced this capture. */
  browserSession?: string;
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
  ending?: {
    status: Exclude<EndStatus, "completed">;
    reason: string;
    kind?: EndingKind;
  };
  retries?: number;
  readRetries?: number;
  /** Check records: at most 64, one per (family, requirementId, subject, goalVersion). */
  records?: CheckRecord[];
  /** inputDigest → the sorted capture and selected-document version ids (≤ 8 sets × ≤ 64 ids). */
  inputSets?: Record<string, string[]>;
  /** Records that stopped counting, and why. The newest 40 are kept. */
  invalidations?: Invalidation[];
  /** Items that stay unmet at the current goal version (≤ 24). */
  blockers?: Blocker[];
  /** The request's interpretation, computed once per goal version (≤ 48). */
  coverage?: CoverageSignal[];
  /** Signal keys put to the reviewer for this candidate (≤ 48). */
  reviewPoints?: string[];
  /** Optional ideas beyond the request (≤ 5). Never requirements, checks or progress. */
  improvements?: string[];
  summary?: WorkingSummary;
  /** The TASK_POLICY_VERSION that computed coverage, records and digests. */
  policy?: number;
  /** checkSeq at the start of the latest verification (stamped before it writes any
   * record). Only records with a greater seq, the ones it wrote, count for publication. */
  verifiedSeq?: number;
  focus?: { requirementId: string | null; subject: string };
  /** Item key ("{requirementId ?? "reply"}|{subject}") → its equivalent failures (≤ 48). */
  strikes?: Record<string, Strike>;
  checkSeq?: number;
  /** Most satisfied check signals reached at this goal version. */
  best?: number;
  /** Items a Phase 2 delivery reports as not done. */
  gaps?: Blocker[];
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
/** How each requirement reads on the card: reviewer verdicts first, then
 * blockers, failing checks, satisfied check signals and kept records. */
export type RequirementState =
  | "checked"
  | "exception"
  | "provisional"
  | "failed"
  | "blocked"
  | "pending"
  | "kept";
export type CheckResult = "passed" | "failed" | "exception" | "unverified";
export type CheckFamily =
  "evidence" | "files" | "comparison" | "answer" | "review";
export type CheckRecord = {
  /** null: a check of the whole reply (citations, claims, identifiers). */
  requirementId: string | null;
  /** "found:<product>", "row:<product>", "table", "trial", "recommendation", "file:<f>", "exclude:<f>",
   * "pages:<f>", "sources", "document:<id>", "contract", "browser", "job", "quotation", "action",
   * "edit", "answer:<check>", "review". */
  subject: string;
  family: CheckFamily;
  goalVersion: number;
  /** Digest of the sorted capture and selected-document version ids the check read; the list is in inputSets. */
  inputDigest: string;
  /** Content digests judged: "<file name>@<sha256 first 16>", "answer@<sha256 first 16>" (≤ 8). */
  outputs: string[];
  outputDigest: string;
  /** "evidence-v1" | "files-v2" | "comparison-v2" | "answer-v2" | "review-v2" */
  verifier: string;
  result: CheckResult;
  /** Capture ids supporting the result (≤ 8; review ≤ 12). */
  evidence: string[];
  /** Model-facing: corrective text on failure (≤ 640), confirmation on pass (≤ 160). Never shown to the owner. */
  feedback: string;
  /** Normalized failure kind for equivalence, such as "row:basis", "file:missing". */
  kind?: string;
  /** Owner line from the catalogue, ≤ 200. */
  note?: string;
  row?: VerifiedRow;
  seq: number;
};
export type VerifiedRow = {
  product: string;
  plan: string | null;
  total: number;
  currency: string | null;
  basis: string;
  url: string;
  sourceId: string;
  seats: number | null;
  /** "table": the worker's row matched the page; "page": found on the page only. */
  stage: "table" | "page";
};
export type Invalidation = {
  seq: number;
  goalVersion: number;
  requirementId: string | null;
  subject: string;
  verifier: string;
  reason:
    | "goal_changed"
    | "affected_by_update"
    | "evidence_changed"
    | "output_changed"
    | "policy_changed";
  /** Catalogue text, ≤ 200. */
  detail: string;
};
export type BlockerKind =
  | "source_unreadable"
  | "price_unsupported"
  | "file_unproduced"
  | "page_limit"
  | "unsupported_action"
  | "review_failed"
  | "document_unread"
  | "stalled"
  | "generic";
export type Blocker = {
  requirementId: string;
  subject: string;
  goalVersion: number;
  seq: number;
  kind: BlockerKind;
  /** Catalogue text, ≤ 300 each. */
  reason: string;
  unblock: string;
};
export type CoverageSignal = {
  /** Stable: the kind plus its value, such as "format:pdf" or "seats:12". */
  key: string;
  kind: string;
  /** The owner's wording, ≤ 80. */
  words: string;
  /** Owner-facing check text. */
  check: string;
  requirementId: string;
  by: "check" | "review" | "menu";
};
export type WorkingSummary = { earlier: string[]; status?: string };
export type Strike = { kind: string; count: number; inputDigest: string };
export type EndingKind =
  | "time"
  | "verified_late"
  | "wait"
  | "budget"
  | "auth"
  | "model"
  | "review"
  | "compaction"
  | "timeout"
  | "unverified"
  | "publication"
  | "contract"
  | "calendar_declined"
  | "calendar_busy"
  | "calendar_failed"
  | "calendar_superseded"
  | "calendar_access"
  | "calendar_unknown"
  | "sandbox_limit"
  | "browser"
  | "stall"
  | "blocked_items"
  | "answer_rejected"
  | "failed"
  | "faults"
  | "cancelled"
  | "allowance";
/** The worker build that claims an operation: its contract number and deployment. */
export type ClaimIdentity = { contract: number; deployment: string };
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
  /** The worker that claimed this operation. */
  identity: ClaimIdentity;
};
