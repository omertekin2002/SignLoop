import type { ChatToolActivity } from "@/lib/chat";
import type { ChatPlan } from "@/lib/chat-plan";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import type { EndStatus, RunStatus } from "@/lib/chat-runs/types";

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
};
export type TurnCommentary = { step: number; text: string };
/**
 * Why an outside request was not sent: it could carry private material, SignLoop composed its
 * address, or it looked like hidden data.
 */
export type RefusedRequest = "private" | "address" | "unsafe";
/** `step` puts a call in order with the notes. Calls saved before it existed carry none. */
export type TurnToolActivity = ChatToolActivity & {
  step?: number;
  refused?: RefusedRequest;
};

/** Why a turn waits. `handoff_off`: for its owner's Continue. The others end by themselves:
 * `allowance` when the day's background allowance is renewed, `capacity` when a slot is free. */
export const WAIT_REASONS = ["handoff_off", "allowance", "capacity"] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

/** Events of later phases (cells, files' versions, approvals, steers) join with their first writer. */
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
};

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

/** Apply one event's effect. Pure; the caller checks its sequence number (applyTurnEvent). */
/** How an image the turn made is written into its text (lib/chat-turns/segment.ts). */
const TURN_IMAGE =
  /!\[Generated image\]\(\/api\/chat\/threads\/[0-9a-f-]+\/images\/[0-9a-f-]+\)\s*/g;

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
      const { step, model, level, by } = event;
      return {
        ...turn,
        level: event.level,
        model: event.model,
        // A step served by another model than expected corrects that step's entry.
        effortTrail: [
          ...turn.effortTrail.filter((item) => item.step !== event.step),
          { step, model, level, by },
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
      return {
        ...turn,
        answerText: event.answerText,
        commentary: turn.commentary.filter((item) => item.step < event.step),
        toolActivity: turn.toolActivity.filter((item) => kept.has(item.id)),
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

/** What a finished turn leaves on its saved reply, beside the answer. */
export type SettledTurn = {
  runId: string;
  status: EndStatus;
  workedMs: number;
  effortTrail: EffortEntry[];
  commentary: TurnCommentary[];
  /** "Keep working" on a reply that stopped at a limit: usable once, until it expires. */
  continuation?: { expiresAt: string; usedBy?: string };
};
