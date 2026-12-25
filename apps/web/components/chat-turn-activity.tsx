"use client";

import { createContext, useContext, useEffect, useId, useState } from "react";
import { ActionBarPrimitive, useMessage } from "@assistant-ui/react";
import {
  Ban,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Gauge,
  Loader2,
} from "lucide-react";
import { ChatPlanCard } from "@/components/chat-plan-card";
import { ChatPythonCell, TurnDisplays } from "@/components/chat-python-cell";
import { TurnVisuals } from "@/components/chat-visual";
import { Button } from "@/components/ui/button";
import { SignLoopMark } from "@/components/brand";
import {
  needsContinue,
  waitText,
  canKeepWorking,
  COMPACT_STEPS,
  formatWorked,
  modelAndLevel,
  phaseLabel,
  summarizeSteps,
  turnPhase,
  turnRows,
  VISIBLE_STEPS,
  type TurnRow,
  type TurnView,
} from "@/lib/chat-turn-view";
import type { TurnApproval } from "@/lib/chat-approval";
import { isFinished } from "@/lib/chat-runs/types";
import { cn } from "@/lib/utils";

// How a reply was made: its header, its steps, and what can be done when it stopped early.

/** The turn a message shows, when it has one. */
export const useMessageTurn = (): TurnView | null =>
  useMessage(
    (state) =>
      (state.metadata.custom as { turnView?: TurnView } | undefined)?.turnView ??
      null,
  );

/** The time a turn has worked. It runs on by itself while the turn works. */
function useWorkedTime(view: TurnView): string {
  const phase = turnPhase(view);
  const running =
    phase === "working" || phase === "thinking" || phase === "answering";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return formatWorked(
    view.activeMs + (running ? Math.max(0, now - view.measuredAt) : 0),
  );
}

const isCompact = (view: TurnView) =>
  !view.cells?.length && view.toolActivity.length > 0 && view.toolActivity.length <= COMPACT_STEPS;

/** The reply's first line: who answers, how hard it thinks, and how it stands. */
export function ChatTurnHeader({ view }: { view: TurnView }) {
  const time = useWorkedTime(view);
  const who = modelAndLevel(view);
  // The steps below say it for a finished reply, so the header does not repeat them.
  const done = view.status === "completed";
  const label = done ? null : phaseLabel(view, time);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-muted-foreground">
      <SignLoopMark className="mr-1 size-7 shrink-0" />
      {who ? (
        <span className="min-w-0 truncate" title={view.model}>
          {who}
        </span>
      ) : null}
      {label ? (
        <span className="shrink-0 tabular-nums">
          {who ? <span aria-hidden="true">· </span> : null}
          {label}
        </span>
      ) : null}
    </div>
  );
}

const ROW_ICONS = {
  running: Loader2,
  done: CircleCheck,
  failed: CircleAlert,
  refused: Ban,
  asking: CircleDot,
} as const;

const LevelText = ({ text }: { text: string }) => (
  <>
    <Gauge aria-hidden="true" className="mt-px size-3.5 shrink-0" />
    <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
  </>
);

function StepRow({ row, live, runId }: { row: TurnRow; live: boolean; runId: string }) {
  const actions = useContext(TurnActionsContext);
  if (row.kind === "note")
    return (
      <li className="whitespace-pre-wrap break-words py-1 text-subtle-foreground">
        {row.text}
      </li>
    );
  if (row.kind === "level")
    return (
      <li className="flex items-start gap-2 py-1 text-xs text-muted-foreground">
        <LevelText text={row.text} />
      </li>
    );
  if (row.kind === "cell")
    return (
      <li>
        <ChatPythonCell
          cell={row.cell}
          live={live}
          stop={live && actions?.stopCell ? () => actions.stopCell!(runId, row.cell.callId) : undefined}
        />
      </li>
    );
  const running = row.status === "running" && live;
  const Icon = row.status === "running" && !live ? CircleDot : ROW_ICONS[row.status];
  return (
    <li className="flex items-start gap-2 py-1">
      <Icon
        aria-hidden="true"
        className={cn(
          "mt-[3px] size-4 shrink-0 text-muted-foreground",
          running && "animate-spin motion-reduce:animate-none",
          row.status === "done" && "text-success",
          (row.status === "failed" || row.status === "refused") &&
            "text-highlight",
        )}
      />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span className="text-foreground">{row.label}</span>
        {row.target ? (
          <span className="text-muted-foreground">: {row.target}</span>
        ) : null}
        {row.reason ? (
          <span className="block text-xs text-muted-foreground">
            {row.reason}
          </span>
        ) : null}
      </span>
      <span className="shrink-0 pt-0.5 text-xs text-muted-foreground">
        {row.statusLabel}
      </span>
    </li>
  );
}

/** The latest call in words, for the one line a short reply shows while it works. */
function currentStep(rows: readonly TurnRow[]): string {
  const row = rows.filter((item) => item.kind === "tool").at(-1);
  if (row?.kind !== "tool") return "";
  // Its words say that it is being done, and it is not.
  if (row.status === "asking") return `${row.label} · ${row.statusLabel}`;
  return row.target ? `${row.label}: ${row.target}` : row.label;
}

/**
 * The steps behind a reply. A reply that used no tool shows none. One or two calls stay a single
 * line. More form a list that is open while the reply works, showing the latest, and folds into
 * "Worked for …" when it ends. The line always opens the whole list.
 */
export function ChatTurnActivity({ view }: { view: TurnView }) {
  const listId = useId();
  const live = !isFinished(view.status);
  const time = useWorkedTime(view);
  // Null until the reader decides; their choice then holds while the reply works, not after it.
  const [choice, setChoice] = useState<{ open: boolean; live: boolean } | null>(null);
  const [allSteps, setAllSteps] = useState(false);
  const plan = live && view.plan ? <ChatPlanCard plan={view.plan} /> : null;
  const rows = turnRows(view);
  const levels = rows.filter((row) => row.kind === "level");
  if (!view.toolActivity.length)
    return levels.length ? (
      <div className="mb-1 text-sm">
        {plan}
        <ol aria-label="Steps of this reply">
          {rows.map((row) => (
            <StepRow key={row.id} row={row} live={live} runId={view.runId} />
          ))}
        </ol>
      </div>
    ) : (
      plan
    );

  const compact = isCompact(view);
  const open = choice?.live === live ? choice.open : live && !compact;
  const earlier =
    live && !allSteps ? Math.max(0, rows.length - VISIBLE_STEPS) : 0;
  const earlierSteps = rows
    .slice(0, earlier)
    .filter((row) => row.kind === "tool" || row.kind === "cell").length;
  const hidden = earlierSteps ? earlier : 0;
  const line = compact
    ? live
      ? currentStep(rows)
      : summarizeSteps(view.toolActivity)
    : view.status === "completed"
      ? `Worked for ${time}`
      : `${view.toolActivity.length} ${view.toolActivity.length === 1 ? "step" : "steps"}`;
  // While the list is closed, the newest progress note still says what is going on.
  const caption = live && !open ? view.commentary.at(-1)?.text : undefined;
  // So does the newest change of level, which a short reply keeps in sight.
  const change = !open && (live || compact) ? levels.at(-1) : undefined;
  return (
    <div className="mb-1 text-sm">
      {plan}
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setChoice({ open: !open, live })}
        className="-mx-2 flex min-h-8 max-w-full items-center gap-1.5 rounded-button px-2 py-1 text-left text-[13px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
      >
        <span className={cn("min-w-0 tabular-nums", open ? "[overflow-wrap:anywhere]" : "truncate")}>
          {line}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 transition-transform motion-reduce:transition-none",
            !open && "-rotate-90",
          )}
        />
      </button>
      {caption ? (
        <p className="line-clamp-2 break-words text-subtle-foreground">
          {caption}
        </p>
      ) : null}
      {change?.kind === "level" ? (
        <p className="flex items-start gap-2 py-1 text-xs text-muted-foreground">
          <LevelText text={change.text} />
        </p>
      ) : null}
      <div
        id={listId}
        hidden={!open}
        role="group"
        aria-label="Steps of this reply"
        // A long list scrolls inside its own box, so the keyboard must reach it.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        className="mt-1 max-h-[min(45dvh,24rem)] overflow-y-auto overscroll-contain border-l border-border pl-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {hidden ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-ml-2 px-2 text-muted-foreground [@media(pointer:coarse)]:min-h-11"
            onClick={() => setAllSteps(true)}
          >
            Show {earlierSteps} earlier {earlierSteps === 1 ? "step" : "steps"}
          </Button>
        ) : null}
        <ol>
          {rows.slice(hidden).map((row) => (
            <StepRow key={row.id} row={row} live={live} runId={view.runId} />
          ))}
        </ol>
      </div>
      {live && view.workspace?.state === "ready" && view.workspace.reason ? (
        <p className="py-1 text-xs text-muted-foreground">{view.workspace.reason}</p>
      ) : null}
    </div>
  );
}

/** The visuals, charts and tables of a reply that its text does not show itself. */
export function ChatTurnDisplays({ view }: { view: TurnView }) {
  const answer = useMessage((state) =>
    state.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
  );
  return (
    <>
      {view.visuals?.length ? <TurnVisuals visuals={view.visuals} answer={answer} /> : null}
      {view.cells?.length ? <TurnDisplays cells={view.cells} answer={answer} /> : null}
    </>
  );
}

/** What the owner can do about a reply from its message. Null where replies are only shown. */
export type TurnActions = {
  busy: "continue_inline" | "keep_working" | "accept_effort" | "decline_effort" | null;
  /** Why the last of them did not work, on this reply. */
  failure: { runId: string; message: string } | null;
  run: (runId: string, type: "continue_inline" | "keep_working") => void;
  /** Answers a reply's offer to think longer. */
  offer: (runId: string, offerId: string, accepted: boolean) => void;
  /** The answer being sent, or why the last one did not go through. */
  request: {
    runId: string;
    id: string;
    approved: boolean;
    busy: boolean;
    error?: string;
  } | null;
  answer: (runId: string, questionId: string, text: string) => void;
  decide: (runId: string, approvals: TurnApproval[], approved: boolean) => void;
  /** Stops one Python cell. The reply goes on without its result. */
  stopCell?: (runId: string, callId: string) => void;
  /** Lets the owner write what to change. */
  changePlan: () => void;
};
export const TurnActionsContext = createContext<TurnActions | null>(null);

/** The way on from a reply that waits, stopped at its limit or failed. */
export function ChatTurnNotice({ view }: { view: TurnView }) {
  const actions = useContext(TurnActionsContext);
  const isLast = useMessage((state) => state.isLast);
  const [now] = useState(Date.now);
  if (!actions || !isLast) return null;
  const phase = turnPhase(view);
  const keepWorking = canKeepWorking(view, now);
  const waiting = phase === "waiting";
  const retry =
    phase === "failed" || (phase === "partial" && !view.continuation);
  if (!waiting && !keepWorking && !retry) return null;
  // It goes on by itself, so there is nothing to press.
  const alone = waiting && !needsContinue(view);
  const text = waiting
    ? waitText(view)
    : keepWorking
      ? "This reply reached its limit before it was finished."
      : phase === "failed"
        ? "This reply could not be finished."
        : "This reply was cut short.";
  const type = waiting ? "continue_inline" : "keep_working";
  const failure =
    actions.failure?.runId === view.runId ? actions.failure.message : null;
  return (
    <div className="mt-2 space-y-2 rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-sm text-foreground">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1 basis-48">{text}</span>
        {alone ? null : retry ? (
          <ActionBarPrimitive.Reload asChild>
            <Button type="button" variant="outline" size="sm" className="[@media(pointer:coarse)]:min-h-11">
              Retry
            </Button>
          </ActionBarPrimitive.Reload>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="[@media(pointer:coarse)]:min-h-11"
            disabled={actions.busy !== null}
            onClick={() => actions.run(view.runId, type)}
          >
            {waiting
              ? actions.busy === type
                ? "Continuing…"
                : "Continue"
              : actions.busy === type
                ? "Starting…"
                : "Keep working"}
          </Button>
        )}
      </div>
      {failure ? (
        <p role="alert" className="text-destructive">
          {failure}
        </p>
      ) : null}
    </div>
  );
}
