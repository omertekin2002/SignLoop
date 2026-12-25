import type { ChatResumeState } from "@repo/chat-engine/chat";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import type { ChatPlan } from "@/lib/chat-plan";
import type { TurnCell, TurnWorkspace } from "@/lib/chat-cells";
import type { TurnVisual } from "@/lib/chat-visuals";
import type { PythonConsent } from "@/lib/python-workspace/tools";
import type { ClaimIdentity, RunStatus } from "@/lib/chat-runs/types";
import type { AdmissionRejection } from "@/lib/inference-policy";
import type { ChatFocusContractRecord } from "@/lib/server-db";
import type { RefusedContent } from "@/lib/turn-files/share";
import { newEffort, type TurnEffort } from "./effort";
import type {
  EffortChoice,
  EffortEntry,
  EffortLevel,
  TurnCommentary,
  TurnToolActivity,
  WaitReason,
} from "@/lib/chat-turn-events";

export type TurnOwner = { userId: string; threadId: string };

/** chat_runs.input_json of a unified turn. */
export type TurnInput = {
  text: string;
  files: ChatFileInfo[];
  focusContractId?: string;
  level: EffortChoice;
  /** Exact versions of files from this chat that the message is about. */
  refs?: ChatFileInfo[];
  /** The run whose "Keep working" or offer to think longer started this turn. */
  continues?: string;
  /** With an accepted offer: the level it starts at, though the message's own level is Auto. */
  start?: EffortLevel;
};

/**
 * What the first segment's prompt and tool menu were built from. Later segments reuse it, so the
 * instructions and tools stay the same for the whole turn whatever the owner changes meanwhile.
 */
export type TurnSetup = {
  personality: string;
  primaryModel: string | null;
  imageInput: boolean;
  images: boolean;
  plan: ChatPlan | null;
  focus: ChatFocusContractRecord | null;
  /** Private material had already reached this chat when the turn started. */
  privateThread: boolean;
  /** Protected calls can be put to the owner. Without a signing secret they are refused. */
  approvals: boolean;
  /** The owner starts long work (user_settings.long_work_ask). */
  longWorkAsk: boolean;
  /** The model may raise the level by itself (user_settings.effort_auto). */
  effortAuto: boolean;
  /** The chat's Python workspace. Absent without it: then the turn has none of its tools. */
  python?: {
    /** Whether the owner is asked before the first cell (user_settings.code_execution). */
    mode: "auto" | "ask";
    /** What the model is told about it, kept so that a new image changes no turn under way. */
    note: string;
  };
  /** Public files can be fetched into the workspace. Only with `python`. */
  downloads?: true;
  /** Files are shared, versioned, and checked before the reply ends. */
  files?: true;
  /** Small pages are shown inside the answer (lib/visuals/). */
  visuals?: true;
};

export type TurnUsage = {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  searches: number;
  pageReads: number;
  httpFetches: number;
  images: number;
  /** Workspace pictures the model looked at. Absent in turns without a workspace. */
  viewedImages?: number;
  /** Files fetched into it. Each is one of `pageReads` too. */
  downloads?: number;
};
export const NO_USAGE: TurnUsage = {
  modelCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  searches: 0,
  pageReads: 0,
  httpFetches: 0,
  images: 0,
};

/** The turn's state without what grows with every step, which is stored in chat_turn_bodies. */
export type TurnState = Omit<ChatResumeState, "figureEvidence" | "shownUrls">;

export type TurnCheckpoint = {
  /** Steps finished in the whole turn. */
  step: number;
  /**
   * Each finished step's messages and evidence (StepBody), as the digests of its stored parts.
   * Text, so a resumed segment repeats the same bytes; jsonb would reorder keys.
   */
  steps: string[][];
  /** Text of the step in progress when it was saved: generated images carried into the answer. */
  answerText: string;
  commentary: TurnCommentary[];
  toolActivity: TurnToolActivity[];
  effortTrail: EffortEntry[];
  files: ChatFileInfo[];
  plan: ChatPlan | null;
  visuals?: TurnVisual[];
  /** Python cells, and how the workspace stands. */
  cells?: TurnCell[];
  workspace?: TurnWorkspace;
  state: TurnState;
  model: string;
  provider: string;
  /** The last event this checkpoint includes. */
  throughSeq: number;
  /** Calls of the last step that did not fit its host, in order. They run before the next model call
   * and take the place of their placeholder results. */
  deferred?: DeferredCall[];
  /** What the last step asked its owner. The turn goes on once each has an answer. */
  pending?: PendingBatch;
};

/** One call, or the plan, that waits for the owner. Its operation is the chat_run_actions row `id`. */
export type PendingCall = {
  id: string;
  kind: "write" | "outbound" | "question" | "plan" | "python";
  tool: string;
  /** Absent for a plan, which no call waits for. */
  callId?: string;
  /** The engine's own approval request, for an outside request. */
  approvalId?: string;
};
export type PendingBatch = { batch: number; calls: PendingCall[] };

export type DeferredCall = {
  callId: string;
  tool: string;
  input: unknown;
  /** How many calls of its step before it do the same (DeferrableTool.same). Absent when that does not
   * matter to its tool, and in checkpoints of earlier builds. */
  occurrence?: number;
  /** An outside request its owner approved, by its chat_run_actions row. It is claimed right before it is
   * sent, on a host that has the time for it. */
  approved?: string;
};

/** The second reader's part in the answer `key` stands for. Without `problems` it was asked, and its
 * host has not said what came of it. */
export type TurnReview = { key: string; problems?: string[] | null };

/** chat_runs.work_json of a unified turn. */
export type TurnWork = {
  kind: "turn-v1";
  /** `publish`: the answer is saved and only has to be settled. No model call is needed. */
  next: "segment" | "publish";
  checkpoint: TurnCheckpoint | null;
  setup: TurnSetup | null;
  /** The last message the owner added that a saved step has read, and the step that read each. */
  consumedInbox: number;
  steerSteps: Record<string, number>;
  usage: TurnUsage;
  effort: TurnEffort;
  progress: { lastDigest: string; flatSteps: number };
  /** How often each of SignLoop's own tools was called with the same input, by digest. */
  calls: Record<string, number>;
  /** Hosts lost and steps given up since the last saved step. */
  faults: number;
  /** Batches of requests to the owner so far. */
  batch: number;
  /** Answers sent back because they claimed something that was not done. */
  repairs: number;
  /** Only with setup.longWorkAsk. `declined`: the digest of a plan the owner did not start. */
  longWork: { calls: number; started: boolean; refused: boolean; declined?: string };
  /** What the owner answered about Python in this reply, for all of it. */
  python?: PythonConsent;
  /** Files that were refused because of the version they were made from. */
  refusedContent?: (RefusedContent & {
    /** The last message its owner had added then. A later one may have made the file needless. */
    inbox: number;
  })[];
  /** Files that were not shared in this reply, and how many it had delivered by then. The answer may not
   * say that one of them is there (file-claims.ts). Nothing else is held against it. */
  refusedFiles?: { name: string; after: number }[];
  review?: TurnReview;
  /** A ceiling was reached: the answer that follows is the turn's last, and it is partial. */
  limited?: true;
  /** Lowercase ids of the contracts this turn read. Kept after it ends, for deletion. */
  contracts: string[];
  /** The last thing its owner was sent a notification about (notices.ts): its end, or a batch of
   * requests. Absent until then. */
  notice?: string;
  /** After the end: what the account export lists. */
  settled?: { workedMs: number; effortTrail: EffortEntry[] };
};

export const newTurnWork = (level: EffortLevel = "instant"): TurnWork => ({
  kind: "turn-v1",
  next: "segment",
  checkpoint: null,
  setup: null,
  consumedInbox: 0,
  steerSteps: {},
  batch: 0,
  repairs: 0,
  longWork: { calls: 0, started: false, refused: false },
  // The first model call is counted before it is made, as every later one is.
  usage: { ...NO_USAGE, modelCalls: 1 },
  effort: newEffort(level),
  progress: { lastDigest: "", flatSteps: 0 },
  calls: {},
  faults: 0,
  contracts: [],
});

/** The right to advance one turn: every write names its generation and needs it unexpired. */
export type TurnLease = TurnOwner & {
  id: string;
  turnId: string;
  generation: number;
  segment: number;
  slot: string;
  host: TurnHost;
  identity: ClaimIdentity;
};

/** Where a turn's segment runs: in the request that sent or continued it, or in a Workflow step. */
export type TurnHost = "request" | "background";

/** A turn as loaded under its lock or for its owner. */
export type TurnRow = TurnOwner & {
  id: string;
  turnId: string;
  userMessageId: string;
  input: TurnInput;
  digest: string;
  status: RunStatus;
  work: TurnWork;
  level: EffortLevel;
  segment: number;
  generation: number;
  slot: string | null;
  leaseLive: boolean;
  host: TurnHost;
  /** The last host stopped without saying so: its lease ran out before it saved, paused or ended. */
  lost: boolean;
  dispatchKey: string;
  workflowId: string | null;
  lastSeq: number;
  commandSeq: number;
  inboxSeq: number;
  authorityVersion: number;
  /** It has waited for its owner as long as it may. */
  expired: boolean;
  waitReason: WaitReason | null;
  startedAt: Date;
  /** Active time used, frozen while the turn waits. */
  activeMs: number;
};

export type TurnErrorCode =
  | "gone"
  | "conflict"
  /** The account or the service has as many unfinished turns as it may. */
  | "too_many"
  /** No slot is free, or the hourly or daily allowance is spent (`rejection`). */
  | "busy"
  | "quota"
  | "invalid"
  /** A version its owner chose was deleted, with a contract it may have quoted. */
  | "version_gone"
  /** It names a version of a file, and those are switched off. */
  | "files_off"
  /** The chat is about another contract, or was not started about one. */
  | "focus"
  | "contract"
  /** The turn is not in a state this command applies to, or its offer was used or ran out. */
  | "stale"
  /** The operator's controls refuse this deployment. */
  | "closed"
  /** A request that was answered before, perhaps on another device. */
  | "answered"
  /** The reply took as many added messages as it may. */
  | "steers"
  /** Messages already wait in this chat, so a new one goes behind them. */
  | "queued"
  | "queue_full";

export class TurnError extends Error {
  constructor(
    readonly code: TurnErrorCode,
    readonly rejection?: AdmissionRejection,
  ) {
    super("Turn " + code);
    this.name = "TurnError";
  }
}

/** The host no longer holds its turn: it was stopped, deleted, or taken over. */
export class TurnFencedError extends Error {
  constructor() {
    super("This host no longer holds the turn");
    this.name = "TurnFencedError";
  }
}
