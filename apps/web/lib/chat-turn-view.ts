import { TOOL_ACTIVITY_LABELS } from "@/lib/chat-api-response";
import { isFinished, isRunStatus, type RunStatus } from "@/lib/chat-runs/types";
import {
  EFFORT_LEVELS,
  openRequest,
  REFUSED_REQUESTS,
  type OwnerQuestion,
  type TurnSteer,
} from "@/lib/chat-turn-events";
import type { TurnApproval, TurnEffect } from "@/lib/chat-approval";
import type {
  EffortEntry,
  EffortOffer,
  EffortLevel,
  LiveTurn,
  RefusedRequest,
  ReplyChecks,
  SettledTurn,
  TurnCommentary,
  TurnToolActivity,
} from "@/lib/chat-turn-events";
import type { ChatPlan } from "@/lib/chat-plan";
import { parseTurnVisuals, type TurnVisual } from "@/lib/chat-visuals";
import { parseTurnCells, type TurnCell, type TurnWorkspace } from "@/lib/chat-cells";
import { isContractToolName } from "@/lib/contract-evidence";
import { isRecord } from "@/lib/utils";

// What a reply shows about how it was made, live or saved, and the words for it.

export type TurnView = {
  runId: string;
  status: RunStatus;
  waitReason?: LiveTurn["waitReason"];
  resumeAt?: string;
  /** Time worked, and when that was true: the clock runs on from there while it works. */
  activeMs: number;
  measuredAt: number;
  level: EffortLevel | null;
  model: string;
  /** The answer has started to appear. */
  answering: boolean;
  commentary: TurnCommentary[];
  toolActivity: TurnToolActivity[];
  effortTrail: EffortEntry[];
  plan: ChatPlan | null;
  continuation?: SettledTurn["continuation"];
  effortOffer?: EffortOffer;
  steers: TurnSteer[];
  questions: OwnerQuestion[];
  approvals: TurnApproval[];
  effects: TurnEffect[];
  /** Its first answer was corrected after a check. */
  revised?: boolean;
  visuals?: TurnVisual[];
  cells?: TurnCell[];
  workspace?: TurnWorkspace;
  /** What was checked before it ended. */
  checks?: ReplyChecks;
};

export function liveTurnView(turn: LiveTurn, measuredAt: number): TurnView {
  return {
    runId: turn.runId,
    status: turn.status,
    ...(turn.waitReason ? { waitReason: turn.waitReason } : {}),
    ...(turn.resumeAt ? { resumeAt: turn.resumeAt } : {}),
    activeMs: turn.activeMs,
    measuredAt,
    level: turn.model ? turn.level : null,
    model: turn.model,
    answering: Boolean(turn.answerText.trim()),
    commentary: turn.commentary,
    toolActivity: turn.toolActivity,
    effortTrail: turn.effortTrail,
    plan: turn.plan,
    steers: turn.steers,
    questions: turn.questions,
    approvals: turn.approvals,
    effects: turn.effects,
    ...(turn.visuals?.length ? { visuals: turn.visuals } : {}),
    ...(turn.cells?.length ? { cells: turn.cells } : {}),
    ...(turn.workspace ? { workspace: turn.workspace } : {}),
  };
}

/** A message whose turn the server has not named yet. */
export const pendingTurnView = (): TurnView => ({
  runId: "",
  status: "starting",
  activeMs: 0,
  measuredAt: Date.now(),
  level: null,
  model: "",
  answering: false,
  commentary: [],
  toolActivity: [],
  effortTrail: [],
  plan: null,
  steers: [],
  questions: [],
  approvals: [],
  effects: [],
});

const isRefusal = (value: unknown): value is RefusedRequest =>
  (REFUSED_REQUESTS as readonly unknown[]).includes(value);

/** Tool calls as saved. Unlike parseToolActivity it keeps the name of a tool this page doesn't know. */
export function parseTurnActivity(value: unknown): TurnToolActivity[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): TurnToolActivity[] =>
    isRecord(item) &&
    typeof item.id === "string" &&
    typeof item.query === "string" &&
    (item.status === "running" ||
      item.status === "complete" ||
      item.status === "error")
      ? [
          {
            id: item.id,
            query: item.query,
            status: item.status,
            ...(typeof item.tool === "string"
              ? { tool: item.tool as TurnToolActivity["tool"] }
              : {}),
            ...(Number.isSafeInteger(item.step)
              ? { step: item.step as number }
              : {}),
            ...(isRefusal(item.refused) ? { refused: item.refused } : {}),
          },
        ]
      : [],
  );
}

export function savedTurnView(message: {
  turn?: SettledTurn;
  model?: string | null;
  content: string;
  toolActivity?: unknown;
}): TurnView | null {
  const { turn } = message;
  if (!turn || !isRunStatus(turn.status) || !isFinished(turn.status))
    return null;
  const trail = Array.isArray(turn.effortTrail) ? turn.effortTrail : [];
  return {
    runId: turn.runId,
    status: turn.status,
    activeMs: turn.workedMs,
    measuredAt: 0,
    level: trail.at(-1)?.level ?? null,
    model: message.model ?? trail.at(-1)?.model ?? "",
    answering: Boolean(message.content.trim()),
    commentary: Array.isArray(turn.commentary) ? turn.commentary : [],
    toolActivity: parseTurnActivity(message.toolActivity),
    effortTrail: trail,
    plan: null,
    steers: turn.steers ?? [],
    questions: turn.questions ?? [],
    approvals: [],
    effects: turn.effects ?? [],
    ...(turn.revised ? { revised: true } : {}),
    ...(isRecord(turn.checks) && typeof turn.checks.files === "number" ? { checks: turn.checks } : {}),
    ...(turn.visuals?.length ? { visuals: parseTurnVisuals(turn.visuals) } : {}),
    ...(turn.cells?.length ? { cells: parseTurnCells(turn.cells) } : {}),
    ...(turn.workspace ? { workspace: turn.workspace } : {}),
    ...(turn.continuation ? { continuation: turn.continuation } : {}),
    ...(turn.effortOffer ? { effortOffer: turn.effortOffer } : {}),
  };
}

export const LEVEL_LABELS: Record<EffortLevel, string> = {
  instant: "Instant",
  thinking: "Thinking",
  deep: "Deep",
};

/** "claude-opus-5-6" as "Opus 5.6". Other names stay as the provider writes them. */
export function modelName(model: string): string {
  const claude = /^(?:anthropic\/)?claude-([a-z]+)-(\d+)[-.](\d{1,2})(?:-\d{8})?$/i.exec(model);
  if (claude)
    return `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1).toLowerCase()} ${claude[2]}.${claude[3]}`;
  return model.replace(/:free$/i, "");
}

/** "Opus 5.6 · Instant", or nothing before a model has answered. */
export function modelAndLevel(view: Pick<TurnView, "model" | "level">): string {
  return [
    view.model && modelName(view.model),
    view.level && LEVEL_LABELS[view.level],
  ]
    .filter(Boolean)
    .join(" · ");
}

export function formatWorked(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const two = (value: number) => String(value).padStart(2, "0");
  return minutes < 60
    ? `${minutes}m ${two(seconds % 60)}s`
    : `${Math.floor(minutes / 60)}h ${two(minutes % 60)}m`;
}

/** The parts of a reply's life that are worth a word, and one announcement each. */
export type TurnPhase =
  | "thinking"
  | "answering"
  | "working"
  | "checking"
  | "waiting"
  | "needs_input"
  | "stopping"
  | "completed"
  | "partial"
  | "blocked"
  | "failed"
  | "stopped";

export function turnPhase(view: TurnView): TurnPhase {
  switch (view.status) {
    case "completed":
    case "partial":
    case "blocked":
    case "failed":
    case "needs_input":
    case "stopping":
      return view.status;
    case "cancelled":
      return "stopped";
    case "waiting":
    case "paused":
      return "waiting";
    case "verifying":
      return "checking";
    default:
      // Once it has used a tool it is working, also while its answer appears.
      if (view.toolActivity.length) return "working";
      return view.answering ? "answering" : "thinking";
  }
}

const NEEDS_LABELS = {
  question: "Needs your answer",
  approval: "Waiting for your approval",
  plan: "Waiting for you to start",
} as const;
/** Said once, when a reply begins to wait for its owner. */
const NEEDS_ANNOUNCEMENTS = {
  question: "SignLoop has a question for you",
  approval: "SignLoop needs your approval",
  plan: "SignLoop has a plan for you to start",
} as const;
export const needsAnnouncement = (
  view: Pick<TurnView, "questions" | "approvals">,
): string => NEEDS_ANNOUNCEMENTS[openRequest(view) ?? "question"];

/** The header's words, or null when the reply speaks for itself. `time` is the time worked. */
export function phaseLabel(view: TurnView, time: string): string | null {
  switch (turnPhase(view)) {
    case "thinking":
      return "Thinking…";
    case "answering":
      return null;
    case "working":
      return `Working · ${time}`;
    case "checking":
      return "Checking the result";
    case "waiting":
      return "Waiting to continue";
    case "needs_input":
      return NEEDS_LABELS[openRequest(view) ?? "question"];
    case "stopping":
      return "Stopping…";
    case "completed":
      return view.toolActivity.length ? `Worked for ${time}` : null;
    case "partial":
      return "Partly done";
    case "blocked":
      return "Couldn't finish";
    case "failed":
      return "Something went wrong";
    case "stopped":
      return `Stopped after ${time}`;
  }
}

/** A waiting reply that nothing but its owner's Continue will resume. */
export const needsContinue = (view: Pick<TurnView, "waitReason">) =>
  view.waitReason !== "allowance" && view.waitReason !== "capacity";

/** Why a waiting reply waits, and what ends that. */
export function waitText(
  view: Pick<TurnView, "waitReason" | "resumeAt">,
  now = Date.now(),
): string {
  switch (view.waitReason) {
    case "allowance":
      return `Today's limit for background work is used up. This reply goes on by itself ${resumeTime(view.resumeAt, now)}.`;
    case "capacity":
      return "This reply goes on by itself as soon as another reply has finished.";
    case "interrupted":
      return "This reply was interrupted. What it has done so far is saved.";
    default:
      return "This reply needs more time. What it has done so far is saved.";
  }
}

/** In the reader's own time. The allowance is renewed at 00:00 UTC. */
function resumeTime(at: string | undefined, now: number): string {
  const time = at ? Date.parse(at) : NaN;
  if (Number.isNaN(time)) return "when it is renewed";
  if (time <= now) return "in a moment";
  return `after ${new Date(time).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
}

export const PHASE_ANNOUNCEMENTS: Record<TurnPhase, string> = {
  thinking: "Generating reply",
  answering: "Generating reply",
  working: "Working on your reply",
  checking: "Checking the result",
  waiting: "Reply paused. Choose Continue to resume.",
  needs_input: "SignLoop needs your answer",
  stopping: "Stopping the reply",
  completed: "Reply ready",
  partial: "Reply partly done",
  blocked: "Reply could not be finished",
  failed: "Reply failed",
  stopped: "Reply stopped",
};

export const AUTO_WAIT_ANNOUNCEMENT = "Reply waiting. It goes on by itself.";

const REFUSED_LABELS: Record<string, string> = {
  search_web: "Search not sent",
  read_url: "Page not opened",
  http_get: "Address not opened",
  download_to_workspace: "File not downloaded",
  generate_image: "Image not requested",
  python: "Python not run",
};
const REFUSED_REASONS: Record<RefusedRequest, string> = {
  private: "This request could carry text from your files or contracts.",
  address:
    "SignLoop only opens addresses from your messages or from its search results.",
  unsafe: "This request did not pass a safety check.",
  declined: "You declined it.",
  replaced: "You added a message before it was done.",
  plan: "Long work waits until you start its plan.",
};

export type TurnRow =
  | {
      kind: "tool";
      id: string;
      /** What it did, in words that already say how it went. */
      label: string;
      target: string;
      status: "running" | "done" | "failed" | "refused" | "asking";
      statusLabel: string;
      reason?: string;
    }
  | { kind: "note"; id: string; text: string }
  | { kind: "cell"; id: string; cell: TurnCell }
  | { kind: "level"; id: string; text: string };

const STATUS_LABELS = {
  running: "Running",
  done: "Done",
  failed: "Failed",
  refused: "Not sent",
  asking: "Waiting for you",
} as const;

/** Contract tools describe a call by the start of a contract's id, which says nothing to its owner. */
const readableTarget = (tool: string | undefined, target: string) =>
  tool && isContractToolName(tool)
    ? target.replace(/(?:^| vs |\s)[\da-f]{8}…/gi, "").trim()
    : target;

function toolRow(activity: TurnToolActivity, asking = false): TurnRow {
  const { tool, refused, query, id } = activity;
  const status = refused
    ? "refused"
    : activity.status === "complete"
      ? "done"
      : activity.status === "error"
        ? "failed"
        : asking
          ? "asking"
          : "running";
  const labels =
    tool && Object.hasOwn(TOOL_ACTIVITY_LABELS, tool)
      ? TOOL_ACTIVITY_LABELS[tool]
      : null;
  const name = tool ?? "a tool";
  const label = refused
    ? (REFUSED_LABELS[tool ?? ""] ?? labels?.error ?? "Request not sent")
    : (labels?.[activity.status] ??
      (activity.status === "running" ? `Using ${name}` : `Used ${name}`));
  return {
    kind: "tool",
    id,
    label,
    target: readableTarget(tool, query),
    status,
    statusLabel:
      refused && !Object.hasOwn(REFUSED_LABELS, tool ?? "")
        ? "Not done"
        : STATUS_LABELS[status],
    ...(refused ? { reason: REFUSED_REASONS[refused] } : {}),
  };
}

/** "Thinking harder · Comparing three texts". Without a reason a provider changed it, not the model. */
function levelText(from: EffortLevel, { level, reason }: EffortEntry): string {
  if (!reason) return `Changed to ${LEVEL_LABELS[level]}`;
  const harder = EFFORT_LEVELS.indexOf(level) > EFFORT_LEVELS.indexOf(from);
  return `${harder ? "Thinking harder" : "Thinking less"} · ${reason}`;
}

/** A Python call that has no cell yet, or never got one: what it waits for, or why it did not run. */
function pythonRow(row: TurnRow, { tool, refused }: TurnToolActivity, workspace?: TurnWorkspace): TurnRow {
  if (tool !== "python" || row.kind !== "tool" || !workspace) return row;
  if (row.status === "running" && workspace.state === "starting")
    return { ...row, label: "Starting the Python workspace" };
  return row.status === "failed" && !refused && workspace.state === "unavailable" && workspace.reason
    ? { ...row, reason: workspace.reason }
    : row;
}

/** The steps in order: each step's note, then its calls, with a divider where the level changed. */
export function turnRows(view: TurnView): TurnRow[] {
  const rows: { step: number; order: number; row: TurnRow }[] = [];
  view.effortTrail.forEach((entry, index) => {
    const previous = view.effortTrail[index - 1];
    if (previous && previous.level !== entry.level)
      rows.push({
        step: entry.step,
        order: 0,
        row: {
          kind: "level",
          id: `level-${index}`,
          text: levelText(previous.level, entry),
        },
      });
  });
  view.commentary.forEach((note, index) =>
    rows.push({
      step: note.step,
      order: 1,
      row: { kind: "note", id: `note-${note.step}-${index}`, text: note.text },
    }),
  );
  let step = 0;
  for (const activity of view.toolActivity) {
    // A call saved without its step stays after the calls before it.
    step = activity.step ?? step;
    const cell = view.cells?.find(({ callId }) => callId === activity.id);
    rows.push({
      step,
      order: 2,
      row: cell
        ? { kind: "cell", id: activity.id, cell }
        : pythonRow(toolRow(activity, view.status === "needs_input"), activity, view.workspace),
    });
  }
  return rows
    .sort((a, b) => a.step - b.step || a.order - b.order)
    .map(({ row }) => row);
}

const counted = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;
const SUMMARIES: Record<string, (n: number) => string> = {
  search_web: (n) => `searched ${counted(n, "query", "queries")}`,
  read_url: (n) => `read ${counted(n, "page", "pages")}`,
  http_get: (n) => `fetched ${counted(n, "address", "addresses")}`,
  download_to_workspace: (n) => `downloaded ${counted(n, "file", "files")}`,
  read_contract: (n) => `read ${counted(n, "contract", "contracts")}`,
  read_file: (n) => `read ${counted(n, "file", "files")}`,
  create_file: (n) => `created ${counted(n, "file", "files")}`,
  generate_image: (n) => `made ${counted(n, "image", "images")}`,
  show_visual: (n) => `made ${counted(n, "visual", "visuals")}`,
  share_files: (n) => `shared files${n === 1 ? "" : ` ${n} times`}`,
  python: (n) => `ran ${counted(n, "Python cell", "Python cells")}`,
};

/** A short reply's steps in one line: "Searched 1 query, read 2 pages". */
export function summarizeSteps(activity: readonly TurnToolActivity[]): string {
  const done = new Map<string, number>();
  const others: string[] = [];
  for (const item of activity) {
    if (item.status === "complete" && item.tool && Object.hasOwn(SUMMARIES, item.tool))
      done.set(item.tool, (done.get(item.tool) ?? 0) + 1);
    else {
      const row = toolRow(item);
      if (row.kind === "tool" && !others.includes(row.label))
        others.push(row.label);
    }
  }
  const parts = [
    ...[...done].map(([tool, n]) => SUMMARIES[tool]!(n)),
    ...others.map((label, index) =>
      done.size || index ? label[0]!.toLowerCase() + label.slice(1) : label,
    ),
  ];
  const text = parts.join(", ");
  return text ? text[0]!.toUpperCase() + text.slice(1) : "";
}

/** Up to this many calls stay one line; more open into a list while they run. */
export const COMPACT_STEPS = 2;
/** Of a running list, how many of the latest steps show. */
export const VISIBLE_STEPS = 5;

/** "Keep working" can still be used on this reply. */
export function canKeepWorking(view: TurnView, now: number): boolean {
  const offer = view.continuation;
  return Boolean(offer && !offer.usedBy && Date.parse(offer.expiresAt) > now);
}

/** "Think longer" can still be pressed on this reply. */
export function canThinkLonger(view: TurnView, now: number): boolean {
  const offer = view.effortOffer;
  return Boolean(
    offer && !offer.usedBy && !offer.declined && Date.parse(offer.expiresAt) > now,
  );
}

export const offerText = ({ to, reason }: EffortOffer): string =>
  `SignLoop suggests ${LEVEL_LABELS[to]} for this: ${reason.replace(/[\s.]+$/, "")}.`;
