import type { ChatToolActivity } from "@/lib/chat";
import type { ChatPlan } from "@/lib/chat-plan";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import type { TurnApproval, TurnEffect } from "@/lib/chat-approval";
import {
  foldCells,
  type CellEvent,
  type TurnCell,
  type TurnWorkspace,
} from "@/lib/chat-cells";
import type { EndStatus, RunStatus } from "@/lib/chat-runs/types";
import type { TurnVisual } from "@/lib/chat-visuals";

// A unified turn's live events and the state they fold into. The browser and the server use the
// same reducer, so a reloaded page shows what the live one did. Browser-safe: this module and what
// it imports load nothing from `ai` (lib/chat-history-client.test.ts).

export type EffortLevel = "instant" | "thinking" | "deep";
export type EffortChoice = "auto" | EffortLevel;
export const EFFORT_LEVELS = ["instant", "thinking", "deep"] as const;

export type EffortEntry = {
  step: number;
  model: string;
  level: EffortLevel;
  by: "model" | "owner" | "thread";
  /** Why the model changed it. */
  reason?: string;
};
export type TurnCommentary = { step: number; text: string };
/**
 * Why a call did not run. An outside request: it could carry private material, SignLoop composed its
 * address, or it looked like hidden data. Any protected call: its owner declined it (`declined`),
 * added a message before it ran (`replaced`), or has not started long work yet (`plan`).
 */
export const REFUSED_REQUESTS = [
  "private",
  "address",
  "unsafe",
  "declined",
  "replaced",
  "plan",
] as const;
export type RefusedRequest = (typeof REFUSED_REQUESTS)[number];

/** A message the owner added while the reply was worked on. `step`: the one that read it. */
export type TurnSteer = {
  id: string;
  text: string;
  state: "received" | "applied";
  step?: number;
  /** Versions of files it is about. */
  refs?: ChatFileInfo[];
};
/** A question of the reply to its owner. One that does not block is an assumption it goes on with. */
export type OwnerQuestion = {
  id: string;
  text: string;
  options: string[];
  blocking: boolean;
  answer?: string;
  /** The owner added a message instead, so nobody waits for an answer any more. */
  withdrawn?: true;
};
/** `step` puts a call in order with the notes. Calls saved before it existed carry none. */
export type TurnToolActivity = ChatToolActivity & {
  step?: number;
  refused?: RefusedRequest;
};

/** Why a turn waits. `handoff_off`: for its owner's Continue. The others end by themselves:
 * `allowance` when the day's background allowance is renewed, `capacity` when a slot is free. */
export const WAIT_REASONS = ["handoff_off", "allowance", "capacity"] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

/** Events of later phases (files' versions) join with their first writer. */
export type TurnEventBody =
  | {
      type: "status";
      status: RunStatus;
      label: string;
      /** With `waiting`. Absent means handoff_off. */
      reason?: WaitReason;
      /** When it goes on by itself, if that is known. */
      resumeAt?: string;
    }
  | ({ type: "effort" } & EffortEntry)
  | { type: "delta"; step: number; text: string }
  /** The step ended. Text of a step that called tools is commentary, not the answer. */
  | { type: "step"; step: number; commentary: boolean }
  /** Replaces the answer shown so far. */
  | { type: "revision"; text: string }
  /** Back to a saved point: `step` runs again. Keeps only the listed tool calls. */
  | { type: "rewind"; step: number; answerText: string; activityIds: string[] }
  | { type: "tool"; activity: TurnToolActivity }
  | { type: "plan"; plan: ChatPlan | null }
  | { type: "file"; file: ChatFileInfo }
  | { type: "visual"; visual: TurnVisual }
  /** Python cells and the machine they run on. */
  | CellEvent
  | { type: "steer"; id: string; text: string; state: TurnSteer["state"]; step?: number; refs?: ChatFileInfo[] }
  | { type: "question"; question: OwnerQuestion }
  /** Requests wait for the owner (`pending`), or some were answered or carried out. The cards are
   * only in the turn's snapshot, so a follower loads it again. */
  | { type: "approval"; pending: number; effects?: TurnEffect[] }
  /** The chat's queue changed; its messages are in the chat's detail. */
  | { type: "queue" }
  | { type: "host"; host: "request" | "background"; segment: number }
  | { type: "error"; error: string; retrying: boolean }
  | { type: "done"; status: EndStatus; messageId: string };
export type TurnEvent = { seq: number } & TurnEventBody;

/** Lines that only the POST stream carries. `sync` says everything before it is saved up to `seq`;
 * `handoff` ends a stream whose turn has not ended. */
export type TurnStreamLine =
  | {
      type: "turn";
      run: { id: string; threadId: string; turnId: string };
      seq: number;
      userMessage?: unknown;
      quota?: unknown;
      /** Present when the request found its turn already running or waiting. */
      liveTurn?: LiveTurn;
    }
  | { type: "sync"; seq: number }
  | { type: "handoff"; seq: number; status: RunStatus }
  | TurnEventBody;

/** Lines of a viewer's stream. `interrupted`: the turn's host is gone, which no event says.
 * `resync`: load the turn again. */
export type TurnFollowLine = TurnEvent | { type: "interrupted" } | { type: "resync" };

export type LiveTurn = {
  runId: string;
  turnId: string;
  userMessageId: string;
  status: RunStatus;
  /** Why a waiting turn waits. `interrupted`: its host is gone and nothing will resume it by itself. */
  waitReason?: WaitReason | "interrupted";
  /** When an `allowance` wait ends. */
  resumeAt?: string;
  lastSeq: number;
  segment: number;
  startedAt: string;
  activeMs: number;
  level: EffortLevel;
  model: string;
  /** The current step's text: the answer once it has ended without calling tools. */
  answerText: string;
  commentary: TurnCommentary[];
  toolActivity: TurnToolActivity[];
  effortTrail: EffortEntry[];
  plan: ChatPlan | null;
  files: ChatFileInfo[];
  /** Absent in a turn that shows none. */
  visuals?: TurnVisual[];
  /** Absent in a turn that has run no Python. */
  cells?: TurnCell[];
  workspace?: TurnWorkspace;
  steers: TurnSteer[];
  questions: OwnerQuestion[];
  /** Requests waiting for the owner, answered ones included until all of them are. */
  approvals: TurnApproval[];
  /** What the owner's approvals led to so far. */
  effects: TurnEffect[];
};

/** The question that waits for its answer. */
export const openQuestion = ({ questions }: Pick<LiveTurn, "questions">) =>
  questions.find(
    (item) => item.blocking && item.answer === undefined && !item.withdrawn,
  );

/** Everything that waits for the owner's answer. */
export const openRequestIds = ({ questions, approvals }: Pick<LiveTurn, "questions" | "approvals">) => [
  ...approvals.flatMap(({ operationId, decision }) => (decision ? [] : [operationId])),
  ...questions.flatMap(({ id, blocking, answer, withdrawn }) =>
    blocking && answer === undefined && !withdrawn ? [id] : [],
  ),
];

/** What an owner who is asked for something is asked for first. */
export function openRequest(
  turn: Pick<LiveTurn, "questions" | "approvals">,
): "question" | "plan" | "approval" | null {
  if (openQuestion(turn)) return "question";
  const open = turn.approvals.find((item) => !item.decision);
  return open ? (open.kind === "plan" ? "plan" : "approval") : null;
}

export const MAX_COMMENTARY = 40;
export const MAX_COMMENTARY_CHARACTERS = 2_000;
export const MAX_TURN_ACTIVITY = 400;
export const MAX_EFFORT_TRAIL = 40;

/** Never leaves half of a surrogate pair, which PostgreSQL refuses in JSON. */
function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\ud800-\udbff]/.test(text[max - 1]!) ? max - 1 : max;
  return text.slice(0, end);
}

/** How an image the turn made is written into its text (lib/chat-turns/segment.ts). */
const TURN_IMAGE =
  /!\[Generated image\]\(\/api\/chat\/threads\/[0-9a-f-]+\/images\/[0-9a-f-]+\)\s*/g;

/** Apply one event's effect. Pure; the caller checks its sequence number (applyTurnEvent). */
export function foldTurnEvent(turn: LiveTurn, event: TurnEventBody): LiveTurn {
  switch (event.type) {
    case "status": {
      const { waitReason: _over, resumeAt: _then, ...rest } = turn;
      return event.status === "waiting"
        ? {
            ...rest,
            status: event.status,
            waitReason: event.reason ?? "handoff_off",
            ...(event.resumeAt ? { resumeAt: event.resumeAt } : {}),
          }
        : { ...rest, status: event.status };
    }
    case "effort": {
      // Named fields: an event read from the log also carries its sequence number.
      const { step, model, level, by, reason } = event;
      return {
        ...turn,
        level: event.level,
        model: event.model,
        // A step served by another model than expected corrects that step's entry.
        effortTrail: [
          ...turn.effortTrail.filter((item) => item.step !== event.step),
          { step, model, level, by, ...(reason ? { reason } : {}) },
        ].slice(-MAX_EFFORT_TRAIL),
      };
    }
    case "delta":
      return { ...turn, answerText: turn.answerText + event.text };
    case "step": {
      if (!event.commentary) return turn;
      // Images belong to the answer, however many steps later it is written.
      const images = turn.answerText.match(TURN_IMAGE) ?? [];
      const text = clipText(
        turn.answerText.replace(TURN_IMAGE, "").trim(),
        MAX_COMMENTARY_CHARACTERS,
      );
      return {
        ...turn,
        answerText: images.map((image) => `${image.trim()}\n\n`).join(""),
        commentary: text
          ? [...turn.commentary, { step: event.step, text }].slice(-MAX_COMMENTARY)
          : turn.commentary,
      };
    }
    case "revision":
      return { ...turn, answerText: event.text };
    case "rewind": {
      const kept = new Set(event.activityIds);
      // The step before announces a change, so the entry of `step` itself stays.
      const effortTrail = turn.effortTrail.filter((item) => item.step <= event.step);
      return {
        ...turn,
        effortTrail,
        level: effortTrail.at(-1)?.level ?? turn.level,
        answerText: event.answerText,
        commentary: turn.commentary.filter((item) => item.step < event.step),
        toolActivity: turn.toolActivity.filter((item) => kept.has(item.id)),
        ...(turn.cells ? { cells: turn.cells.filter((item) => kept.has(item.callId)) } : {}),
        ...(turn.visuals ? { visuals: turn.visuals.filter((item) => kept.has(item.callId)) } : {}),
        // The step that read them runs again, and reads them again.
        steers: turn.steers.map((item) =>
          item.step !== undefined && item.step >= event.step
            ? { id: item.id, text: item.text, state: "received" as const, ...(item.refs ? { refs: item.refs } : {}) }
            : item,
        ),
      };
    }
    case "steer": {
      const { id, text, state, step } = event;
      const known = turn.steers.find((item) => item.id === id);
      if (known && state === "received") return turn;
      const refs = event.refs ?? known?.refs;
      const steer: TurnSteer = {
        id,
        text,
        state,
        ...(step === undefined ? {} : { step }),
        ...(refs?.length ? { refs } : {}),
      };
      return {
        ...turn,
        // The message took back everything that was still open (lib/chat-turns/inbox.ts).
        ...(state === "received"
          ? {
              approvals: [],
              questions: turn.questions.map((item) =>
                item.blocking && item.answer === undefined
                  ? { ...item, withdrawn: true as const }
                  : item,
              ),
            }
          : {}),
        steers: known
          ? turn.steers.map((item) => (item.id === id ? steer : item))
          : [...turn.steers, steer],
      };
    }
    case "question": {
      const { question } = event;
      const known = turn.questions.some((item) => item.id === question.id);
      return {
        ...turn,
        questions: known
          ? turn.questions.map((item) =>
              item.id === question.id ? { ...item, ...question } : item,
            )
          : [...turn.questions, question],
      };
    }
    case "approval": {
      if (!event.effects?.length) return turn;
      const done = new Map(
        event.effects.map((effect) => [effect.operationId, effect]),
      );
      return {
        ...turn,
        approvals: turn.approvals.filter((item) => !done.has(item.operationId)),
        effects: [
          ...turn.effects.filter((item) => !done.has(item.operationId)),
          ...event.effects,
        ],
      };
    }
    case "tool": {
      const index = turn.toolActivity.findIndex(
        (item) => item.id === event.activity.id,
      );
      return {
        ...turn,
        toolActivity:
          index < 0
            ? [...turn.toolActivity, event.activity].slice(-MAX_TURN_ACTIVITY)
            : turn.toolActivity.map((item, at) =>
                at === index ? event.activity : item,
              ),
      };
    }
    case "cell":
      return { ...turn, cells: foldCells(turn.cells, event) };
    case "workspace": {
      const { state, reason } = event;
      return { ...turn, workspace: { state, ...(reason ? { reason } : {}) } };
    }
    case "plan":
      return { ...turn, plan: event.plan };
    case "file":
      return {
        ...turn,
        files: [
          ...turn.files.filter((file) => file.id !== event.file.id),
          event.file,
        ],
      };
    case "visual":
      return {
        ...turn,
        visuals: [...(turn.visuals ?? []).filter(({ id }) => id !== event.visual.id), event.visual],
      };
    case "host":
      return { ...turn, segment: event.segment };
    case "done": {
      const { waitReason: _over, resumeAt: _then, ...rest } = turn;
      return { ...rest, status: event.status };
    }
    default:
      // An error is shown by whoever follows it, and a newer server's event is skipped.
      return turn;
  }
}

/**
 * Apply one numbered event. An event already folded changes nothing. A gap means events were missed
 * or pruned: load the turn again and follow from its `lastSeq`.
 */
export function applyTurnEvent(
  turn: LiveTurn,
  event: TurnEvent,
): LiveTurn | "resync" {
  if (event.seq <= turn.lastSeq) return turn;
  if (event.seq !== turn.lastSeq + 1) return "resync";
  return { ...foldTurnEvent(turn, event), lastSeq: event.seq };
}

export type EffortOffer = {
  id: string;
  from: EffortLevel;
  to: EffortLevel;
  reason: string;
  expiresAt: string;
  usedBy?: string;
  declined?: true;
};

/** What a chat's next message starts from: the choice of its last one, and the level Auto goes on at. */
export type ThreadEffort = { choice: EffortChoice; level: EffortLevel };

/** What was checked of a reply that came with files or figures. Each file says for itself how it stands. */
export type ReplyChecks = {
  /** Files that passed. */
  files: number;
  /** Figures of the answer that its own program printed. Nothing says that they are right. */
  figures?: string[];
  moreFigures?: number;
  /** The second reader, when it was asked for or its work was large. */
  review?: "passed" | "failed" | "not_run";
  /** What was asked for and is not there, in words for the owner. */
  open?: string[];
};

/** What a finished turn leaves on its saved reply, beside the answer. */
export type SettledTurn = {
  runId: string;
  status: EndStatus;
  workedMs: number;
  effortTrail: EffortEntry[];
  commentary: TurnCommentary[];
  /** "Keep working" on a reply that stopped at a limit: usable once, until it expires. */
  continuation?: { expiresAt: string; usedBy?: string };
  /** It could have thought longer, and its owner decides ("Think longer automatically" is off):
   * usable once, until it expires. */
  effortOffer?: EffortOffer;
  /** What its owner added and answered while it worked, and what their approvals led to. A steer
   * still `received` was not read before the reply ended. */
  steers?: TurnSteer[];
  questions?: OwnerQuestion[];
  effects?: TurnEffect[];
  /** What it shows inside its answer. The pages are read from the chat. */
  visuals?: TurnVisual[];
  /** The Python cells it ran. Their code and output are read from the chat. */
  cells?: TurnCell[];
  /** Only when Python was refused, and why. */
  workspace?: TurnWorkspace;
  /** The first answer claimed something SignLoop had not done, and was written again. */
  revised?: true;
  checks?: ReplyChecks;
};

/** A message waiting for its own turn. `blocked` says why the first one has not been sent. */
export type QueueBlock =
  | "quota"
  | "capacity"
  | "closed"
  | "handoff_off"
  | "stopped"
  | "invalid"
  /** A file it is about was deleted. Only its owner can say what it means now. */
  | "file_gone"
  /** It is about a version of a file, and those are switched off. */
  | "files_off";
export type QueuedMessage = {
  id: string;
  text: string;
  files: ChatFileInfo[];
  /** Versions of files it is about. */
  refs?: ChatFileInfo[];
  /** Absent: Auto. */
  level?: EffortLevel;
  blocked?: QueueBlock;
  retryAt?: string;
};
