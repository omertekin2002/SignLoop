"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useMessage } from "@assistant-ui/react";
import { readTask } from "@/lib/chat-runs/client";
import {
  ArrowRight,
  Ban,
  ChevronDown,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleMinus,
  Clock,
  History,
  Pause,
  Play,
  Square,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatFileSize, cn, isUuid } from "@/lib/utils";
import {
  isFinished,
  type RequirementState,
  type RunSnapshot,
  type RunStatus,
  type SourceRef,
} from "@/lib/chat-runs/types";
import { MAX_CHAT_MESSAGE_LENGTH } from "@/lib/chat-history-bounds";
import type { TaskEffect } from "@/lib/chat-approval";
import type {
  CalendarMode,
  CalendarTask,
  CalendarWindow,
} from "@/lib/chat-runs/calendar/types";
import {
  TaskApprovals,
  TaskEffects,
  type ApprovalChoice,
} from "./chat-task-approvals";
import { useChatTask } from "./use-chat-task";

const labels: Record<RunStatus, string> = {
  queued: "Queued",
  starting: "Starting",
  working: "Working",
  verifying: "Verifying",
  waiting: "Waiting",
  paused: "Paused",
  needs_input: "Needs your input",
  stopping: "Stopping",
  completed: "Completed",
  partial: "Partial",
  blocked: "Blocked",
  failed: "Failed",
  cancelled: "Cancelled",
};

function duration(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

function BudgetClock({
  task,
  received,
}: {
  task: RunSnapshot;
  received: number;
}) {
  const [now, setNow] = useState(Date.now);
  const frozen = task.expiresAt !== null || isFinished(task.status);
  useEffect(() => {
    if (frozen) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [frozen]);
  const budget = task.input.budgetMinutes * 60_000;
  const remaining = Math.max(
    0,
    task.remainingMs - (frozen ? 0 : Math.max(0, now - received)),
  );
  return (
    <span className="inline-flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
      <Clock aria-hidden className="size-3.5" />
      {duration(budget - remaining)} of {task.input.budgetMinutes} min
      {task.status === "starting" && budget - remaining > 30_000
        ? " · Start delayed"
        : null}
    </span>
  );
}

function sourceLink(url: string) {
  try {
    const parsed = new URL(url);
    if (
      ["https:", "http:"].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password
    )
      return parsed.href;
  } catch {
    /* An invalid caption is still readable as text. */
  }
  return undefined;
}

// The owner-only route rechecks the PNG against its digest and sends it as an attachment.
function screenshotLink(runId: string, sourceId: string) {
  return isUuid(runId) && isUuid(sourceId)
    ? `/api/chat/runs/${runId}/sources/${sourceId}/screenshot`
    : undefined;
}

/** What a browser capture showed, and its screenshot. Passage-only sources have neither. A
 * session capture also has the address the page showed and the steps that led to it. */
function BrowserCapture({
  runId,
  source,
}: {
  runId: string;
  source: SourceRef;
}) {
  if (typeof source.browserState !== "string") return null;
  const href = screenshotLink(runId, source.id);
  const location = source.browserLocation;
  const steps = source.browserSteps ?? [];
  return (
    <div className="mt-0.5 pl-3 text-muted-foreground">
      <span className="block whitespace-pre-wrap">
        Observed · {source.browserState}
      </span>
      {typeof location === "string" && location !== source.url && (
        <span className="block text-xs [overflow-wrap:anywhere]">
          Address · {location}
        </span>
      )}
      {steps.length > 1 && (
        <ol
          aria-label="Steps taken"
          className="mt-0.5 list-decimal pl-5 text-xs [overflow-wrap:anywhere]"
        >
          {steps.map((step, index) => (
            <li key={index}>
              {step.label}
              {step.url && " · " + step.url}
            </li>
          ))}
        </ol>
      )}
      {href && (
        <a
          href={href}
          download
          className="text-primary-text underline underline-offset-2"
        >
          Download screenshot{" "}
          <span className="sr-only">of {source.title || source.url}</span>
        </a>
      )}
    </div>
  );
}

function SavedCaptures({
  runId,
  sources,
  only,
}: {
  runId: string;
  sources: SourceRef[];
  /** The disclosure already says "Browser captures", and nothing else shares it. */
  only: boolean;
}) {
  const captures = sources.filter(
    (source) => typeof source.browserState === "string",
  );
  if (!captures.length)
    return only ? (
      <p>No browser captures are available for this task.</p>
    ) : null;
  return (
    <div className={cn(!only && "mt-3")}>
      {!only && <p className="font-medium">Browser captures</p>}
      <ul>
        {captures.map((source) => (
          <li key={source.id} className="mt-1 [overflow-wrap:anywhere]">
            {source.title || source.url}
            <BrowserCapture runId={runId} source={source} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function JobResults({
  jobs,
  goalVersion,
}: {
  jobs: NonNullable<RunSnapshot["jobs"]>;
  goalVersion: number;
}) {
  if (!jobs.length) return <p>No code ran during this task.</p>;
  return jobs.map((job) => (
    <div key={job.id} className="mt-2 text-sm [overflow-wrap:anywhere]">
      <p>
        {job.name} · v{job.revision} ·{" "}
        {job.tool === "run_tests" ? "Tests" : "Run"} · {job.status}
        {job.exitCode != null && " · exit " + job.exitCode}
        {job.goalVersion !== goalVersion && " · before your update"}
      </p>
      <p className="text-muted-foreground">{job.summary}</p>
      {(job.stdout || job.stderr) && (
        <details>
          <summary className="cursor-pointer text-primary-text">
            Output preview
          </summary>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-button bg-muted p-2 text-xs">
            {[job.stdout, job.stderr].filter(Boolean).join("\n")}
          </pre>
        </details>
      )}
    </div>
  ));
}

type SavedRun = { id: string; threadId: string };

// Keep potentially private output out of thread history, browser replay and
// future prompts. Fetch the same bounded owner snapshot only when opened.
function SavedJobs({
  id,
  threadId,
  jobs,
}: SavedRun & {
  /** False for a task that ran no code: show only its browser captures. */
  jobs: boolean;
}) {
  const [run, setRun] = useState<Pick<
    RunSnapshot,
    "jobs" | "goalVersion" | "sources"
  > | null>();
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(15_000),
    ]);
    void readTask(threadId, id, signal)
      .then(({ jobs, goalVersion, sources }) => {
        if (!controller.signal.aborted) setRun({ jobs, goalVersion, sources });
      })
      .catch(() => {
        if (!controller.signal.aborted) setRun(null);
      });
    return () => controller.abort();
  }, [threadId, id]);
  if (run === null)
    return (
      <p role="status">
        {jobs ? "Code results are" : "Browser captures are"} unavailable. Close
        and reopen to retry.
      </p>
    );
  if (!run) return <p role="status">Loading results…</p>;
  return (
    <>
      {jobs && (
        <JobResults jobs={run.jobs ?? []} goalVersion={run.goalVersion} />
      )}
      <SavedCaptures runId={id} sources={run.sources} only={!jobs} />
    </>
  );
}

/** A finished task's code runs and browser captures, from its saved reply. */
export function MessageCodeRuns() {
  const computation = useMessage(
    (state) => state.metadata.custom?.computation,
  ) as SavedRun | undefined;
  const details = useMessage((state) => state.metadata.custom?.taskDetails) as
    (SavedRun & { kind?: unknown }) | undefined;
  const [open, setOpen] = useState(false);
  const ref =
    computation ?? (details?.kind === "browser" ? details : undefined);
  if (!ref) return null;
  return (
    <details
      className="my-1 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-primary-text">
        {computation ? "Recent code runs" : "Browser captures"}
      </summary>
      {open && (
        <SavedJobs
          key={ref.id}
          id={ref.id}
          threadId={ref.threadId}
          jobs={!!computation}
        />
      )}
    </details>
  );
}

const calendarModes: Record<CalendarMode, string> = {
  availability: "Check availability",
  draft: "Private draft",
  invite: "Invite after approval",
};

/** The slot as the meeting's own clock reads it, in the viewer's locale, with its zone named. */
function describeSlot({ start, end, timeZone }: CalendarWindow) {
  try {
    const range = new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone,
    }).formatRange(new Date(start), new Date(end));
    return `${range} (${timeZone})`;
  } catch {
    return `${start} to ${end} (${timeZone})`;
  }
}

/** The calendar access, slot and guests the task was started with. None of them change. */
function CalendarDetails({ calendar }: { calendar: CalendarTask }) {
  const { account, mode, window: slot, guests } = calendar;
  return (
    <div>
      <h2 className="font-medium">Calendar</h2>
      <p className="text-subtle-foreground">
        {calendarModes[mode] ?? mode} · <bdi>{account.email}</bdi>
      </p>
      {slot && (
        <p>
          <span className="text-muted-foreground">
            {mode === "availability" ? "Checking" : "When"} ·{" "}
          </span>
          {describeSlot(slot)}
        </p>
      )}
      {mode !== "availability" && guests?.length > 0 && (
        <p>
          <span className="text-muted-foreground">
            {guests.length === 1 ? "Guest" : "Guests"} ·{" "}
          </span>
          {guests.join(", ")}
        </p>
      )}
    </div>
  );
}

type Researcher = NonNullable<RunSnapshot["researchers"]>[number];

const counted = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** A researcher's line: counts and owner-listed hosts only, never a page's address or text.
 * Researchers work and stop with the task, so a paused task's are paused too, and they have no
 * controls of their own. "Stopped" means they ended without a report. Researchers from before
 * the owner's latest update may have reported or been stopped by it, so their line says only
 * that they belong to the earlier request, as an earlier job's does. */
function researcherLine(
  { label, status, products, pagesRead, unreadable }: Researcher,
  task: RunSnapshot,
) {
  const state = {
    working: task.status === "paused" ? "Paused" : "Working",
    reported: "Reported",
    stopped: "Stopped",
    superseded: "Before your update",
  }[status];
  return [
    label,
    counted(products, "product", "products"),
    counted(pagesRead, "page", "pages") + " read",
    unreadable.length > 0 &&
      `${unreadable.length} unreadable (${unreadable.join(", ")})`,
    state,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The latest research delegation's researchers. Their findings count only once the task's own
 * checks pass, and progress is announced only by the task's live line. */
function TaskResearchers({ task }: { task: RunSnapshot }) {
  if (!task.researchers?.length) return null;
  const open = !isFinished(task.status);
  return (
    <div>
      <h2 className="font-medium">Researchers</h2>
      <ul>
        {task.researchers.map((researcher) => (
          <li key={researcher.label} className="mt-1 [overflow-wrap:anywhere]">
            {researcherLine(researcher, task)}
            {open &&
              (researcher.status === "working" ||
                researcher.status === "reported") && (
                <span className="text-muted-foreground">
                  {" · provisional until the final check"}
                </span>
              )}
          </li>
        ))}
      </ul>
    </div>
  );
}

type TaskRequirement = RunSnapshot["requirements"][number];

/** Each state spelled out beside its icon, so colour never carries it alone. */
const requirementStates: Record<
  RequirementState,
  { label: string; icon: typeof Circle; tone: string }
> = {
  checked: { label: "Checked", icon: CircleCheck, tone: "text-success" },
  provisional: {
    label: "Checked so far",
    icon: CircleCheck,
    tone: "text-muted-foreground",
  },
  failed: { label: "Needs work", icon: CircleAlert, tone: "text-highlight" },
  blocked: { label: "Blocked", icon: Ban, tone: "text-highlight" },
  exception: {
    label: "Allowed exception",
    icon: CircleMinus,
    tone: "text-muted-foreground",
  },
  kept: {
    label: "Still valid from before your update",
    icon: History,
    tone: "text-muted-foreground",
  },
  pending: { label: "Pending", icon: Circle, tone: "text-muted-foreground" },
};

/** A requirement's state. An older server sends only the reviewer's `checked`. */
function stateOf(item: TaskRequirement): RequirementState {
  return item.state && Object.hasOwn(requirementStates, item.state)
    ? item.state
    : item.checked
      ? "checked"
      : "pending";
}

/** "3 of 4 checked so far · 1 blocked": reviewed, allowed and provisionally checked
 * requirements count; "so far" while any is checked only by SignLoop's own checks. */
function checkedSummary(requirements: readonly TaskRequirement[]) {
  const states = requirements.map(stateOf);
  const done = states.filter(
    (state) =>
      state === "checked" || state === "exception" || state === "provisional",
  ).length;
  const stuck = states.filter((state) => state === "blocked").length;
  return [
    `${done} of ${requirements.length} checked`,
    states.includes("provisional") ? " so far" : "",
    stuck ? ` · ${stuck} blocked` : "",
  ].join("");
}

function progressText(progress: TaskRequirement["progress"]) {
  if (
    !progress ||
    !Number.isSafeInteger(progress.done) ||
    !Number.isSafeInteger(progress.total) ||
    progress.total <= 0
  )
    return undefined;
  return ` · ${progress.done} of ${progress.total} prices ${
    progress.unit === "found" ? "found" : "verified"
  }`;
}

/** A blocked item's unblocking step. The blocker catalogue's steps already open with
 * "To finish, …" (records.ts `blockerText`), as in the reply, so they are shown as written;
 * only a step that doesn't name itself gets the "To unblock:" label. */
function unblockLine(unblock: string) {
  const step = unblock.trim();
  return /^to (?:finish|unblock)\b/i.test(step) ? step : `To unblock: ${step}`;
}

/** Catalogue and interpretation text only: checker and reviewer feedback never reach the card. */
function TaskRequirementItem({ item }: { item: TaskRequirement }) {
  const state = stateOf(item);
  const { label, icon: Icon, tone } = requirementStates[state];
  const checks = Array.isArray(item.interpretation)
    ? item.interpretation.filter(
        (line): line is string => typeof line === "string" && !!line.trim(),
      )
    : [];
  return (
    <li className="flex items-start gap-2">
      <Icon aria-hidden className={cn("mt-1 size-4 shrink-0", tone)} />
      <div className="min-w-0">
        <p>
          <span className={tone}>{label} · </span>
          {item.criterion}
          {progressText(item.progress) && (
            <span className="text-muted-foreground">
              {progressText(item.progress)}
            </span>
          )}
        </p>
        {checks.length > 0 && (
          <p className="text-xs text-muted-foreground">
            SignLoop checks: {checks.join(" · ")}
          </p>
        )}
        {item.note && (
          <p className="text-xs text-muted-foreground">{item.note}</p>
        )}
        {state === "blocked" && item.unblock?.trim() && (
          <p className="text-xs text-muted-foreground">
            {unblockLine(item.unblock)}
          </p>
        )}
      </div>
    </li>
  );
}

function TaskDetails({ task }: { task: RunSnapshot }) {
  return (
    <div className="space-y-3 border-t px-4 py-3 text-sm [overflow-wrap:anywhere]">
      <div>
        <h2 className="font-medium">Your request</h2>
        <p className="whitespace-pre-wrap text-subtle-foreground">
          {task.input.text}
        </p>
        {task.input.files.map((file) => (
          <p key={file.id} className="text-muted-foreground">
            {file.name}
          </p>
        ))}
        {task.amendments.map((text, i) => (
          <p key={i} className="mt-1 whitespace-pre-wrap">
            <span className="text-primary-text">Update {i + 1}</span> · {text}
          </p>
        ))}
      </div>
      {task.input.calendar && (
        <CalendarDetails calendar={task.input.calendar} />
      )}
      {task.requirements.length > 0 && (
        <div>
          <h2 className="font-medium">Requirements</h2>
          <ul className="mt-1 space-y-1.5">
            {task.requirements.map((item) => (
              <TaskRequirementItem key={item.id} item={item} />
            ))}
          </ul>
        </div>
      )}
      {task.assumptions.length > 0 && (
        <div>
          <h2 className="font-medium">Assumptions</h2>
          {task.assumptions.map((text, index) => (
            <p key={index}>{text}</p>
          ))}
        </div>
      )}
      {!!task.improvements?.length && (
        <div>
          <h2 className="font-medium">Optional ideas</h2>
          <p className="text-xs text-muted-foreground">
            Not part of your request. Ask for any you want.
          </p>
          {task.improvements.map((text, index) => (
            <p key={index}>{text}</p>
          ))}
        </div>
      )}
      <TaskResearchers task={task} />
      {task.sources.length > 0 && (
        <div>
          <h2 className="font-medium">Recent sources</h2>
          <ul>
            {task.sources.slice(0, 8).map((source) => {
              const { id, url, title, status } = source;
              const href = sourceLink(url);
              return (
                <li key={id} className="mt-1">
                  <span className="text-muted-foreground">
                    {status >= 200 && status < 300 ? "Read" : "Unavailable"}{" "}
                    ·{" "}
                  </span>
                  {href ? (
                    <a
                      href={href}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="text-primary-text underline underline-offset-2"
                    >
                      {title || url}
                    </a>
                  ) : (
                    title || url
                  )}
                  <BrowserCapture runId={task.id} source={source} />
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {!!task.jobs?.length && (
        <div>
          <h2 className="font-medium">Recent code runs</h2>
          <JobResults jobs={task.jobs} goalVersion={task.goalVersion} />
        </div>
      )}
      {task.files.length > 0 && (
        <div>
          <h2 className="font-medium">Draft files · awaiting verification</h2>
          {task.files.map((f) => (
            <p key={f.id}>
              {f.name}{" "}
              <span className="text-muted-foreground">
                · v{f.revision} · {formatFileSize(f.size)}
              </span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

type Editor = "steer" | "queue_next";

/** What an editor's field says about how its text is read, if anything. A calendar task's slot
 * and guests came from the composer's fields when it started, so no message changes them. */
function editorNote(task: RunSnapshot, editor: Editor, approving: boolean) {
  const calendar = task.input.calendar;
  if (editor === "queue_next")
    return calendar
      ? "A queued task starts without calendar access."
      : undefined;
  if (!calendar)
    return approving
      ? "Approvals apply only to the current direction. After a change, SignLoop asks again before saving anything."
      : undefined;
  const availability = calendar.mode === "availability";
  return [
    `The date, time${availability ? " and time zone are" : ", time zone and guests are"} fixed for this task. To change them, stop it and start a new one.`,
    !availability &&
      "A message can change only the invitation’s title or description.",
    // Only invite mode can send, and a veto lasts for the rest of the task.
    calendar.mode === "invite" &&
      "“Draft only” or “don’t send” keeps it a private draft for good.",
    approving && "Sending requires a new approval.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** How a calendar task's one invitation was decided, if it was: sent, declined or refused. */
function decision(state: TaskEffect["state"]) {
  switch (state) {
    case "succeeded":
      return "The invitation was sent";
    case "denied":
      return "You declined the invitation";
    case "failed":
      return "The invitation couldn’t be sent";
    default:
      return undefined;
  }
}

/** Why a task whose invitation is decided offers no answer or change of direction. The server
 * refuses both, since a task never sends a second invitation. */
function decidedNote(outcome: string, waiting: boolean) {
  return waiting
    ? `${outcome}, so this task can’t take an answer or a new direction. Stop it, then start a new task for a different invitation.`
    : `${outcome}, so this task can’t take a new direction. Start a new task for a different invitation.`;
}

/** Recovers only the focus an answer's buttons took with them, never moving it elsewhere:
 * to the named request's heading, or to the progress line once no request waits. */
function refocus(
  card: HTMLElement | null,
  progress: HTMLElement | null,
  operationId: string | undefined,
) {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  const heading = operationId
    ? Array.from(
        card?.querySelectorAll<HTMLElement>("[data-operation-id]") ?? [],
      )
        .find((item) => item.dataset.operationId === operationId)
        ?.querySelector<HTMLElement>("h3")
    : undefined;
  (heading ?? progress)?.focus();
}

export function ChatTaskCard({
  threadId,
  id,
  onEnd,
  onQuotaChange,
  canQueue,
  focusProgressOnMount,
}: {
  threadId: string;
  id: string;
  onEnd: () => Promise<boolean>;
  onQuotaChange: () => void;
  canQueue: boolean;
  /** Move focus to the progress line when the card appears, for a task started from a control
   * that the card replaces ("Continue in background"). */
  focusProgressOnMount?: boolean;
}) {
  const { state, connection, feedback, pending, retry, submit } = useChatTask(
    threadId,
    id,
    onEnd,
    onQuotaChange,
  );
  const task = state?.task;
  const [open, setOpen] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [draft, setDraft] = useState({ steer: "", queue_next: "" });
  const details = useId();
  const noteId = useId();
  const form = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const pause = useRef<HTMLButtonElement>(null);
  const direction = useRef<HTMLButtonElement>(null);
  const queue = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLElement>(null);
  const progress = useRef<HTMLParagraphElement>(null);
  const focusOnMount = useRef(focusProgressOnMount);
  useEffect(() => {
    if (focusOnMount.current) progress.current?.focus();
  }, []);
  // A pending approval is not a question: it is answered on its own card, never in the editor.
  const approvals =
    task?.status === "needs_input" ? (task.approvals ?? []) : [];
  const approving = approvals.length > 0;
  const sends = task?.effects?.filter((effect) => effect.tool === "send_invitation") ?? [];
  const unknown = sends.find((effect) => effect.state === "unknown");
  // The server refuses Pause and a change of direction while a send may be in flight or its
  // outcome is unknown. Only an unknown one, once the task waits, can be checked in Google Calendar.
  const unsettled = !!(unknown ?? sends.find((effect) => effect.state === "executing"));
  // Once the invitation is sent, declined or refused, the server takes no new direction or answer
  // for good. Pause, Resume and Stop stay: the server accepts them.
  const decided = unsettled
    ? undefined
    : sends.map((effect) => decision(effect.state)).find(Boolean);
  const recheck = task?.status === "needs_input" && unknown;
  const waits = task?.status === "needs_input" && !approving;
  const question = waits && !unsettled && !decided;
  const paused = task?.status === "paused";
  const statusLabel = task
    ? approving
      ? "Needs your approval"
      : recheck ? "Outcome unknown" : task.parked && !isFinished(task.status) ? "Parked" : labels[task.status]
    : undefined;
  const [deciding, setDeciding] = useState<ApprovalChoice>();
  // The request just answered. Once the snapshot shows its answer, focus moves on.
  const answered = useRef<string | null>(null);
  useEffect(() => {
    const operationId = answered.current;
    if (!operationId || !task) return;
    const waiting = task.status === "needs_input" ? (task.approvals ?? []) : [];
    if (waiting.some((a) => a.operationId === operationId && !a.decision))
      return;
    answered.current = null;
    refocus(
      card.current,
      progress.current,
      waiting.find((a) => !a.decision)?.operationId,
    );
  }, [task]);
  async function decide(choice: ApprovalChoice) {
    if (pending || deciding) return;
    setDeciding(choice);
    answered.current = choice.operationId;
    const ok = await submit({ type: "approval", ...choice });
    setDeciding(undefined);
    if (ok || answered.current !== choice.operationId) return;
    // A refused answer leaves its request waiting; return to it if disabling dropped focus.
    answered.current = null;
    refocus(card.current, progress.current, choice.operationId);
  }
  const controls = task
    ? !task.parked && !isFinished(task.status) && task.status !== "stopping"
    : !!connection;
  const dismissed = useRef<Editor | null>(null);
  useEffect(() => {
    if (editor) input.current?.focus();
    else if (dismissed.current) {
      const trigger = dismissed.current === "steer" ? direction : queue;
      // Change direction may be withheld and Queue next gone once a follow-up is queued.
      (trigger.current ?? direction.current ?? progress.current)?.focus();
      dismissed.current = null;
    }
  }, [editor]);
  function dismiss(mode: Editor) {
    dismissed.current = mode;
    setEditor(undefined);
  }
  // The server refuses a change of direction while a send is unsettled and once it is decided, and
  // Pause only while it is unsettled. Those controls are withdrawn and an open update closes,
  // keeping its draft. They leave one commit after the snapshot that refuses them, so focus they
  // hold, or that the update already lost, moves to progress first.
  const blocked = unsettled || !!decided;
  const [withdrawn, setWithdrawn] = useState(false);
  useLayoutEffect(() => {
    if (!blocked) {
      setWithdrawn(false);
      return;
    }
    const steering = editor === "steer";
    if (withdrawn && !steering) return;
    const active = document.activeElement ?? document.body;
    if (
      active === direction.current ||
      (steering &&
        (active === document.body || !!form.current?.contains(active)))
    )
      progress.current?.focus();
    if (steering) setEditor(undefined);
    setWithdrawn(true);
  }, [blocked, withdrawn, editor]);
  const withhold = blocked && withdrawn;
  // Pause is refused while a send is unsettled; Resume stays, since the server accepts it and
  // reads an unknown send back first. The control leaves one commit after it is refused, also
  // when a paused task resumes into that state, so focus it holds moves to progress first.
  const [withholdPause, setWithholdPause] = useState(false);
  useLayoutEffect(() => {
    if (!unsettled || paused) {
      setWithholdPause(false);
      return;
    }
    if (withholdPause) return;
    if (document.activeElement === pause.current) progress.current?.focus();
    setWithholdPause(true);
  }, [unsettled, paused, withholdPause]);
  const decidedText =
    decided && controls ? decidedNote(decided, waits) : undefined;
  const note = task && editor ? editorNote(task, editor, approving) : undefined;
  const actionClass = "min-h-9 px-2.5 [@media(pointer:coarse)]:min-h-11";
  return (
    <section
      ref={card}
      aria-label="Background task"
      className="mx-auto flex max-h-[min(74dvh,100%)] w-full max-w-3xl flex-col overflow-auto rounded-card border bg-card text-card-foreground"
    >
      <div className="min-h-16 flex-auto overflow-y-auto overscroll-contain">
        <button
          type="button"
          disabled={!task}
          aria-expanded={open}
          aria-controls={details}
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center justify-between gap-3 rounded-card px-4 py-3 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="text-sm font-semibold text-primary-text">
                {statusLabel ?? "Loading task"}
              </span>
              {state && !state.task.parked && <BudgetClock {...state} />}
              {task && task.requirements.length > 0 && (
                <span className="text-xs text-muted-foreground">
                  {checkedSummary(task.requirements)}
                </span>
              )}
            </span>
            {task && !open && (
              <span className="mt-1 line-clamp-3 text-sm [overflow-wrap:anywhere]">
                {task.amendments.at(-1) ?? task.input.text}
              </span>
            )}
            <span className="sr-only">Task details</span>
          </span>
          <ChevronDown
            aria-hidden
            className={cn("size-4 shrink-0", open && "rotate-180")}
          />
        </button>
        <div className="space-y-1 px-4 pb-3 text-sm [overflow-wrap:anywhere]">
          <p
            ref={progress}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            // Focus returns here once the last pending approval is answered.
            tabIndex={-1}
            className="rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {statusLabel && <span className="sr-only">{statusLabel}. </span>}
            {task?.message ?? "Reading progress…"}
          </p>
          {task?.expiresAt && (
            <p className="text-xs text-muted-foreground">
              Time is paused until you respond, or until{" "}
              {new Date(task.expiresAt).toLocaleString()}.
            </p>
          )}
          {decidedText && (
            <p className="text-subtle-foreground">{decidedText}</p>
          )}
          {task?.queued && (
            <p className="text-subtle-foreground">
              Queued next · {task.queued}
            </p>
          )}
          {connection && (
            <p role="status">
              {connection}{" "}
              <Button size="sm" variant="link" onClick={retry}>
                Refresh
              </Button>
            </p>
          )}
          {feedback && (
            <p role="alert" className="text-highlight">
              {feedback}
            </p>
          )}
        </div>
        {state && approving && (
          <div className="px-4 pb-3 text-sm [overflow-wrap:anywhere]">
            <TaskApprovals
              approvals={approvals}
              goalVersion={state.task.goalVersion}
              asOf={state.task.asOf}
              received={state.received}
              busy={deciding}
              disabled={!!pending || !!deciding}
              onDecide={(choice) => void decide(choice)}
              actionClassName={actionClass}
            />
          </div>
        )}
        {!!task?.effects?.length && (
          <div className="px-4 pb-3 text-sm [overflow-wrap:anywhere]">
            <TaskEffects effects={task.effects} />
          </div>
        )}
        <div id={details} hidden={!open}>
          {open && task && <TaskDetails task={task} />}
        </div>
      </div>
      {controls && (
        <div className="shrink-0 border-t p-2">
          {editor && (
            <form
              ref={form}
              className="space-y-2 px-1 py-1"
              onSubmit={async (event) => {
                event.preventDefault();
                if (!draft[editor].trim() || pending) return;
                if (await submit({ type: editor, text: draft[editor] })) {
                  setDraft((value) => ({ ...value, [editor]: "" }));
                  dismiss(editor);
                }
              }}
            >
              <label className="block text-[13px] font-medium">
                {editor === "queue_next"
                  ? "Next task · uses one request and the same time limit"
                  : question
                    ? "Your answer"
                    : "Update the current task"}
                <textarea
                  ref={input}
                  aria-describedby={note ? noteId : undefined}
                  value={draft[editor]}
                  maxLength={MAX_CHAT_MESSAGE_LENGTH}
                  required
                  className="mt-1 block h-20 max-h-[20dvh] w-full resize-none rounded-button border border-input bg-background p-2 text-base font-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm"
                  disabled={!!pending}
                  onChange={(event) =>
                    setDraft({ ...draft, [editor]: event.target.value })
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && !pending) dismiss(editor);
                  }}
                />
              </label>
              {note && (
                <p id={noteId} className="text-xs text-muted-foreground">
                  {note}
                </p>
              )}
              <div className="flex flex-wrap justify-end gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={actionClass}
                  disabled={!!pending}
                  onClick={() => dismiss(editor)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  className={actionClass}
                  disabled={!!pending || !draft[editor].trim()}
                >
                  {editor === "queue_next"
                    ? "Add to queue"
                    : question
                      ? "Send answer"
                      : "Apply change"}{" "}
                  <ArrowRight aria-hidden />
                </Button>
              </div>
            </form>
          )}
          <div className="flex flex-wrap items-center gap-1">
            {task && !editor && (
              <>
                {/* Time already waits for the owner, so a wait offers no Pause. Nor does an
                    unsettled send: pausing it would abort it and leave its outcome unknown. */}
                {task.status !== "needs_input" && !withholdPause && (
                  <Button
                    type="button"
                    ref={pause}
                    size="sm"
                    className={actionClass}
                    variant="outline"
                    disabled={!!pending}
                    onClick={() =>
                      void submit({ type: paused ? "resume" : "pause" })
                    }
                  >
                    {paused ? <Play aria-hidden /> : <Pause aria-hidden />}{" "}
                    {paused ? "Resume" : "Pause"}
                  </Button>
                )}
                {task.jobs
                  ?.filter((job) => job.status === "running")
                  .map((job) => (
                    <Button
                      key={job.id}
                      type="button"
                      size="sm"
                      className={actionClass}
                      variant="outline"
                      disabled={!!pending}
                      onClick={() =>
                        void submit({ type: "cancel_job", jobId: job.id })
                      }
                    >
                      Cancel job and pause
                    </Button>
                  ))}
                {recheck && (
                  <Button
                    type="button"
                    size="sm"
                    className={actionClass}
                    disabled={!!pending}
                    onClick={() => {
                      answered.current = recheck.operationId;
                      void submit({ type: "reconcile", operationId: recheck.operationId });
                    }}
                  >
                    {pending === "reconcile" ? "Checking…" : "Check Google Calendar"}
                  </Button>
                )}
                {!withhold && (
                  <Button
                    type="button"
                    ref={direction}
                    size="sm"
                    className={actionClass}
                    variant={question ? "default" : "ghost"}
                    disabled={!!pending}
                    onClick={() => setEditor("steer")}
                  >
                    {question ? "Answer question" : "Change direction"}
                  </Button>
                )}
                {!task.queued && canQueue && (
                  <Button
                    type="button"
                    ref={queue}
                    size="sm"
                    className={actionClass}
                    variant="ghost"
                    disabled={!!pending}
                    onClick={() => setEditor("queue_next")}
                  >
                    Queue next
                  </Button>
                )}
              </>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={cn(actionClass, "ml-auto text-destructive")}
              disabled={pending === "stop"}
              onClick={() => void submit({ type: "stop" })}
            >
              <Square aria-hidden /> Stop
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
