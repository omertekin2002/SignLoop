import type { ChatResumeState } from "@repo/chat-engine/chat";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import type { ChatPlan } from "@/lib/chat-plan";
import type { ClaimIdentity, RunStatus } from "@/lib/chat-runs/types";
import type { AdmissionRejection } from "@/lib/inference-policy";
import type { ChatFocusContractRecord } from "@/lib/server-db";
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
  /** The run whose "Keep working" started this turn. */
  continues?: string;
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
};

export type TurnUsage = {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  searches: number;
  pageReads: number;
  httpFetches: number;
  images: number;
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
  state: TurnState;
  model: string;
  provider: string;
  /** The last event this checkpoint includes. */
  throughSeq: number;
  /** Calls of the last step that did not fit its host, in order. They run before the next model call
   * and take the place of their placeholder results. */
  deferred?: DeferredCall[];
};

export type DeferredCall = { callId: string; tool: string; input: unknown };

/** chat_runs.work_json of a unified turn. */
export type TurnWork = {
  kind: "turn-v1";
  /** `publish`: the answer is saved and only has to be settled. No model call is needed. */
  next: "segment" | "publish";
  checkpoint: TurnCheckpoint | null;
  setup: TurnSetup | null;
  consumedInbox: number;
  usage: TurnUsage;
  progress: { lastDigest: string; flatSteps: number };
  /** How often each of SignLoop's own tools was called with the same input, by digest. */
  calls: Record<string, number>;
  /** Hosts lost and steps given up since the last saved step. */
  faults: number;
  /** A ceiling was reached: the answer that follows is the turn's last, and it is partial. */
  limited?: true;
  /** Lowercase ids of the contracts this turn read. Kept after it ends, for deletion. */
  contracts: string[];
  /** After the end: what the account export lists. */
  settled?: { workedMs: number; effortTrail: EffortEntry[] };
};

export const newTurnWork = (): TurnWork => ({
  kind: "turn-v1",
  next: "segment",
  checkpoint: null,
  setup: null,
  consumedInbox: 0,
  // The first model call is counted before it is made, as every later one is.
  usage: { ...NO_USAGE, modelCalls: 1 },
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
  /** The chat is about another contract, or was not started about one. */
  | "focus"
  | "contract"
  /** The turn is not in a state this command applies to, or its offer was used or ran out. */
  | "stale"
  /** The operator's controls refuse this deployment. */
  | "closed";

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
