"use client";

import { extractMessageText } from "@/lib/chat-message-client";
import type { ChatToolActivity } from "@/lib/chat";
import { isChatImage } from "@/lib/chat-files-constants";
import { UploadedFile, MessageFileDownloads } from "@/components/chat-files";
import { MessageArtifacts, MessageChecks, MessageRefs } from "@/components/chat-artifacts";
import { MessageQuoteChecks } from "@/components/chat-quote-checks";
import { ChatApprovalCard } from "@/components/chat-approval-card";
import { MessageCodeRuns } from "@/components/chat-task-card";
import {
  ChatTurnActivity,
  ChatTurnDisplays,
  ChatTurnHeader,
  ChatTurnNotice,
  useMessageTurn,
} from "@/components/chat-turn-activity";
import { EffortOfferCard } from "@/components/chat-effort-offer";
import {
  TurnEffects,
  TurnExchange,
  TurnRequests,
} from "@/components/chat-turn-owner";
import { savedTurnView } from "@/lib/chat-turn-view";
import { EscalateReplyButton } from "@/components/chat-escalation";
import type { RunReceipt } from "@/lib/chat-runs/types";
import {
  parsePendingToolApprovals,
  type PendingToolApproval,
} from "@/lib/chat-approval";

import { toast } from "sonner";
import { chatRequestFailure } from "@/lib/chat-request-error";
import { parseToolActivity, TOOL_ACTIVITY_LABELS } from "@/lib/chat-api-response";
import { formatResetTime } from "@/lib/usage-client";
import { compactInlineImageDataUris } from "@/lib/chat-history-bounds";
import {
  Component,
  createContext,
  forwardRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import {
  ActionBarPrimitive,
  ErrorPrimitive,
  MessagePartPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useMessage,
  useThread,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import {
  ArrowUpRight,
  CalendarClock,
  MessageSquareText,
  Check,
  Copy,
  FileText,
  Loader2,
  Paperclip,
  ShieldAlert,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SignLoopMark } from "@/components/brand";
import { cn } from "@/lib/utils";
import { type ChatThreadFocus, type ChatThreadMessage } from "@/lib/workspace-query-options";

/** Show request failures with sign-in or quota-aware retry controls. */
export function ChatMessageError() {
  const failure = useMessage((state) => state.metadata.custom?.requestError) as
    ReturnType<typeof chatRequestFailure> | undefined;
  const [now, setNow] = useState(Date.now);
  const retryAt = failure?.retryAt ?? 0;
  useEffect(() => {
    if (retryAt <= Date.now()) return;
    const timer = setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= retryAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAt]);
  const remaining = Math.max(0, Math.ceil((retryAt - now) / 1000));
  return (
    <div
      role="alert"
      className="mt-4 space-y-3 rounded-card border border-destructive/50 bg-destructive/10 px-4 py-3 text-sm"
    >
      <p className="text-destructive">
        <ErrorPrimitive.Message />
      </p>
      {failure?.status === 401 ? (
        <Button asChild variant="outline" size="sm">
          <a href="/sign-in">Sign in</a>
        </Button>
      ) : (
        <ActionBarPrimitive.Reload asChild>
          <Button variant="outline" size="sm" disabled={remaining > 0}>
            {/* An hourly or daily limit can be far off; name the time rather than count seconds. */}
            {remaining > 90
              ? `Retry at ${formatResetTime(retryAt, now)}`
              : remaining > 0
                ? `Retry in ${remaining}s`
                : "Retry"}
          </Button>
        </ActionBarPrimitive.Reload>
      )}
    </div>
  );
}

/** Label current tools while retaining compatibility with legacy search-only activity rows. */
function describeToolActivity(activity: ChatToolActivity): string {
  // Rows saved before other tools existed carry no tool name and were always searches.
  const label =
    TOOL_ACTIVITY_LABELS[activity.tool ?? "search_web"][activity.status];
  return activity.query ? `${label}: ${activity.query}` : label;
}

/**
 * Restore saved messages, attachment links, and model metadata into assistant-ui's runtime. An
 * interrupted turn keeps its marker: on the partial reply, or on an empty reply placed after a
 * question that got no text.
 */
export function toRuntimeMessages(messages: ChatThreadMessage[]): ThreadMessageLike[] {
  return messages.flatMap((message): ThreadMessageLike[] => {
    const restored = toRuntimeMessage(message);
    return message.role === "user" && message.interrupted
      ? [
          restored,
          {
            id: `${message.id}:interrupted`,
            role: "assistant",
            content: "",
            createdAt: new Date(message.createdAt),
            metadata: { custom: { interrupted: message.interrupted } },
          },
        ]
      : [restored];
  });
}

/** A turn's reply keeps the id it had while it was live, so its open steps and focus stay. */
export const turnMessageId = (runId: string) => `turn:${runId}`;

function toRuntimeMessage(message: ChatThreadMessage): ThreadMessageLike {
  const turnView = message.role === "assistant" ? savedTurnView(message) : null;
  return {
    id: turnView ? turnMessageId(turnView.runId) : message.id,
    role: message.role,
    content: message.content,
    createdAt: new Date(message.createdAt),
    ...(message.role === "user" && message.files?.length
      ? {
          attachments: message.files.map((file) => ({
            id: file.id,
            type: isChatImage(file.mediaType) ? "image" : "document",
            name: file.name,
            contentType: file.mediaType,
            status: { type: "complete" as const },
            content: [{ type: "text" as const, text: file.url ?? "" }],
          })),
        }
      : {}),
    ...(message.role === "user" && message.refs?.length
      ? { metadata: { custom: { refs: message.refs } } }
      : {}),
    // Re-attach the persisted generating model/provider so the "generated by" label renders for
    // saved messages exactly as it did live during streaming.
    ...(message.role === "assistant" &&
    (turnView ||
      message.model ||
      message.provider ||
      message.files?.length ||
      message.interrupted ||
      message.quoteChecks ||
      message.computation ||
      message.taskDetails ||
      message.pendingApprovals?.length ||
      message.paused ||
      message.escalated)
      ? {
          metadata: {
            custom: {
              model: message.model ?? null,
              provider: message.provider ?? null,
              toolActivity: parseToolActivity(message.toolActivity),
              files: message.files ?? [],
              ...(turnView ? { turnView } : {}),
              // A turn's own header and notice say how it ended.
              ...(message.interrupted && !turnView
                ? { interrupted: message.interrupted }
                : {}),
              ...(message.computation ? { computation: message.computation } : {}),
              ...(message.taskDetails ? { taskDetails: message.taskDetails } : {}),
              ...(message.quoteChecks
                ? { quoteChecks: message.quoteChecks }
                : {}),
              ...(message.pendingApprovals?.length
                ? { pendingApprovals: message.pendingApprovals }
                : {}),
              ...(message.paused ? { paused: message.paused } : {}),
              ...(message.escalated ? { escalated: message.escalated } : {}),
            },
          },
        }
      : {}),
  };
}

/**
 * Add a finished turn's stored records to the cached thread. A retried turn replaces its earlier
 * interrupted attempt on the server, so drop that attempt's question and partial reply here too.
 */
export function mergeStoredTurn(
  previous: ChatThreadMessage[],
  stored: ChatThreadMessage[],
): ChatThreadMessage[] {
  const ids = new Set(stored.map((message) => message.id));
  const turnIds = new Set(
    stored.flatMap((message) =>
      message.role === "user" && message.turnId ? [message.turnId] : [],
    ),
  );
  const kept: ChatThreadMessage[] = [];
  let droppedQuestion = false;
  for (const message of previous) {
    const replaced: boolean =
      ids.has(message.id) ||
      (message.role === "user" &&
        message.turnId !== undefined &&
        turnIds.has(message.turnId)) ||
      (droppedQuestion &&
        message.role === "assistant" &&
        message.interrupted !== undefined);
    droppedQuestion = replaced && message.role === "user";
    if (!replaced) kept.push(message);
  }
  return [...kept, ...stored];
}

export type ChatApprovalContextValue = {
  /** Whether the newest paused reply can be answered or continued from this panel. */
  canResolve: boolean;
  busyApproval: { approvalId: string; decision: "approve" | "deny" } | null;
  errorApproval: { approvalId: string; message: string } | null;
  decide: (request: PendingToolApproval, approved: boolean) => void;
  busyContinue: boolean;
  continueError: string | null;
  continueTurn: () => void;
  /** The newest reply, paused for time, when it can continue as a background task. */
  escalation: {
    threadId: string;
    messageId: string;
    turnId: string;
    started: (run: RunReceipt) => void;
  } | null;
  /** Whether a background task is working on the newest reply's request. */
  moved: boolean;
};

const MOVED_TO_TASK = "Moved to a background task. Follow its progress below.";

export const ChatApprovalContext = createContext<ChatApprovalContextValue | null>(null);

/** What resumes a paused reply: an answer to one of its write requests, or Continue. */
export type PausedTurnAction =
  | { kind: "approval"; request: PendingToolApproval; approved: boolean }
  | { kind: "continue" };

/** The last answer releases all approved changes in the batch, even if that answer is Deny. */
export function contractsToRefresh(
  pending: unknown,
  action: PausedTurnAction,
): string[] {
  if (action.kind !== "approval") return [];
  const ids = new Set<string>();
  for (const item of parsePendingToolApprovals(pending) ?? []) {
    const approved =
      item.approvalId === action.request.approvalId
        ? action.approved
        : item.decision?.approved;
    if (approved === undefined) return [];
    if (approved && typeof item.input.contractId === "string")
      ids.add(item.input.contractId.toLowerCase());
  }
  return [...ids];
}

/**
 * Owner-approval cards for a reply that paused before a write. Only the newest reply can still be
 * answered; an older one says its request lapsed when the conversation moved on.
 */
function MessagePendingApprovals() {
  const approval = useContext(ChatApprovalContext);
  const incomplete = useMessage((state) => state.status?.type === "incomplete");
  const isLast = useMessage((state) => state.isLast);
  const isRunning = useThread((state) => state.isRunning);
  const rawPending = useMessage(
    (state) =>
      (state.metadata.custom as { pendingApprovals?: unknown } | undefined)
        ?.pendingApprovals,
  );
  const pending = parsePendingToolApprovals(rawPending);
  if (!pending?.length || incomplete) return null;
  if (!isLast)
    return (
      <p className="mt-2 text-[13px] text-muted-foreground">
        {pending.length === 1
          ? "This request expired without a change."
          : "Some requests were left unanswered. No changes from this group were applied."}
      </p>
    );
  if (!approval?.canResolve) return null;
  return (
    <div className="mt-2 space-y-2">
      {pending.length > 1 ? (
        <p className="text-sm text-muted-foreground">
          Answer all {pending.length} requests to apply the changes you approve. Sending a new message cancels this group.
        </p>
      ) : null}
      {pending.map((request) => (
        <ChatApprovalCard
          key={request.approvalId}
          request={request}
          busyDecision={
            approval.busyApproval?.approvalId === request.approvalId
              ? approval.busyApproval.decision
              : null
          }
          disabled={isRunning || approval.busyApproval !== null}
          error={
            approval.errorApproval?.approvalId === request.approvalId
              ? approval.errorApproval.message
              : null
          }
          onApprove={(item) => approval.decide(item, true)}
          onDeny={(item) => approval.decide(item, false)}
        />
      ))}
    </div>
  );
}

/**
 * A reply that ran out of time partway through a task. The newest one offers Continue, which picks
 * the task up from the steps it finished; an older one says it was left as it stopped.
 */
function PausedReplyNotice() {
  const resume = useContext(ChatApprovalContext);
  const isLast = useMessage((state) => state.isLast);
  const isRunning = useThread((state) => state.isRunning);
  const paused = useMessage(
    (state) =>
      (state.metadata.custom as { paused?: unknown } | undefined)?.paused,
  );
  if (paused !== "out_of_time") return null;
  if (!isLast)
    return (
      <p className="mt-2 text-[13px] text-muted-foreground">
        This reply ran out of time and was not continued.
      </p>
    );
  if (resume?.moved) return null;
  const canContinue = Boolean(resume?.canResolve);
  const busy = Boolean(resume?.busyContinue);
  const escalation = canContinue ? resume?.escalation : null;
  return (
    <div
      role="status"
      className="mt-2 space-y-2 rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-sm text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          Paused: out of time.
          {canContinue
            ? " Continue to let it finish from where it stopped."
            : null}
        </span>
        {canContinue ? (
          <span className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isRunning || busy || resume?.busyApproval !== null}
              onClick={() => resume?.continueTurn()}
            >
              {busy ? "Continuing…" : "Continue"}
            </Button>
            {escalation ? (
              <EscalateReplyButton
                threadId={escalation.threadId}
                messageId={escalation.messageId}
                turnId={escalation.turnId}
                disabled={isRunning || busy || resume?.busyApproval !== null}
                onStarted={escalation.started}
              />
            ) : null}
          </span>
        ) : null}
      </div>
      {resume?.continueError ? (
        <p role="alert" className="text-destructive">
          {resume.continueError}
        </p>
      ) : null}
    </div>
  );
}

/** A reply whose request a background task is working on: the task card below shows progress. */
function EscalatedReplyNotice() {
  const resume = useContext(ChatApprovalContext);
  const isLast = useMessage((state) => state.isLast);
  if (!isLast || !resume?.moved) return null;
  return (
    <p role="status" className="mt-2 text-[13px] text-muted-foreground">
      {MOVED_TO_TASK}
    </p>
  );
}

/** Mark a saved reply that was cut off, and offer Retry on the newest turn. */
function InterruptedReplyNotice() {
  const interrupted = useMessage(
    (state) =>
      (state.metadata.custom as { interrupted?: unknown } | undefined)
        ?.interrupted,
  );
  const isLast = useMessage((state) => state.isLast);
  if (interrupted !== "stopped" && interrupted !== "error") return null;
  return (
    <div
      role="status"
      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-sm text-foreground"
    >
      <span>
        {interrupted === "error"
          ? "Reply interrupted by an error."
          : "Reply interrupted."}
        {isLast ? " Retry for a complete answer." : null}
      </span>
      {isLast ? (
        <ActionBarPrimitive.Reload asChild>
          <Button type="button" variant="outline" size="sm">
            Retry
          </Button>
        </ActionBarPrimitive.Reload>
      ) : null}
    </div>
  );
}

/** Preserve the user's whitespace without interpreting their message as Markdown. */
const UserTextPart = () => (
  <MessagePartPrimitive.Text
    component="p"
    className="whitespace-pre-wrap text-sm leading-relaxed"
  />
);

// The markdown renderer (remark, rehype, KaTeX and its stylesheet) loads with the first assistant
// reply, so the landing and dashboard first paint do not ship it.
const MarkdownSourceContext = createContext("");

/** Keep assistant text readable while the Markdown chunk loads or after a chunk failure. */
function PlainMarkdownSource() {
  const markdown = useContext(MarkdownSourceContext);
  return (
    <p className="whitespace-pre-wrap break-words">
      {compactInlineImageDataUris(markdown)}
    </p>
  );
}

const ChatMarkdownBlocks = dynamic(() => import("@/components/chat-markdown"), {
  ssr: false,
  loading: PlainMarkdownSource,
});

// A tab left open across a deploy can 404 the lazy chunk; keep the reply readable as plain text.
class MarkdownChunkBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <PlainMarkdownSource /> : this.props.children;
  }
}

// Hoisted so every streamed text part does not rebuild and re-merge the same class list.
const MARKDOWN_MESSAGE_CLASSES = cn(
  "text-sm leading-relaxed prose prose-sm prose-dala max-w-none text-foreground",
  "prose-headings:font-normal prose-headings:tracking-tight",
  "prose-h1:text-xl prose-h2:text-lg prose-h3:text-base",
  "prose-a:underline-offset-4 hover:prose-a:text-highlight/80",
  "prose-code:px-1.5 prose-code:py-0.5 prose-code:rounded-md prose-code:bg-muted prose-code:text-subtle-foreground prose-code:font-mono prose-code:text-[0.85em]",
  "prose-pre:border prose-pre:rounded-card prose-pre:p-4",
  "prose-blockquote:border-l-2 prose-blockquote:border-primary prose-blockquote:pl-4 prose-blockquote:font-extralight prose-blockquote:not-italic",
  "prose-table:border-collapse prose-table:w-full",
  "prose-th:border-b prose-th:px-4 prose-th:py-2 prose-th:text-left",
  "prose-td:border-b prose-td:border-border/50 prose-td:px-4 prose-td:py-2",
  "prose-hr:my-8 prose-hr:border-border/50",
  "[&_.katex-display>.katex]:inline-block [&_.katex-display>.katex]:min-w-full [&_.katex-display]:my-4 [&_.katex-display]:overflow-x-auto",
);

/** Style assistant Markdown and retain a plain-text fallback across lazy chunk failures. */
const MarkdownMessage = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<"div">
>(({ children, className, ...props }, ref) => {
  const markdown =
    typeof children === "string" ? children : String(children ?? "");

  return (
    <div
      ref={ref}
      className={
        className
          ? cn(MARKDOWN_MESSAGE_CLASSES, className)
          : MARKDOWN_MESSAGE_CLASSES
      }
      {...props}
    >
      <MarkdownSourceContext.Provider value={markdown}>
        <MarkdownChunkBoundary>
          <ChatMarkdownBlocks markdown={markdown} />
        </MarkdownChunkBoundary>
      </MarkdownSourceContext.Provider>
    </div>
  );
});

MarkdownMessage.displayName = "MarkdownMessage";

/** Render assistant content directly so streamed deltas do not receive a second smoothing delay. */
const AssistantTextPart = () => (
  <MessagePartPrimitive.Text component={MarkdownMessage} smooth={false} />
);

/** Drop a trailing ":free" tier suffix for readability (e.g. OpenRouter "...:free" models). */
function formatModelLabel(model: string): string {
  return model.replace(/:free$/i, "");
}

/** Show the model recorded on completion, including fallback models chosen by the provider. */
const AssistantModelLabel = () => {
  const model = useMessage((message) => {
    const custom = (
      message.metadata as { custom?: { model?: unknown } } | undefined
    )?.custom;
    return typeof custom?.model === "string" && custom.model.trim()
      ? custom.model
      : null;
  });

  if (!model) {
    return null;
  }

  return (
    <span className="truncate text-xs text-muted-foreground" title={model}>
      {formatModelLabel(model)}
    </span>
  );
};

/** Announce validated tool progress, including document reads and file creation. */
const SearchActivity = () => {
  const turn = useMessageTurn();
  const running = useMessage((message) => message.status?.type === "running");
  const rawActivity = useMessage(
    (message) => message.metadata?.custom?.toolActivity,
  );
  // Paused or abandoned proposals have no result yet. The cards describe them.
  const activities = parseToolActivity(rawActivity).filter(
    (activity) => running || activity.status !== "running",
  );
  if (turn)
    return (
      <>
        <ChatTurnActivity view={turn} />
        <ChatTurnDisplays view={turn} />
      </>
    );
  if (!activities.length) return null;
  return (
    <div className="space-y-1 text-xs text-muted-foreground" aria-live="polite">
      {activities.map((activity) => (
        <div key={activity.id}>{describeToolActivity(activity)}</div>
      ))}
    </div>
  );
};

/** Copy the text representation, replacing generated image data with a compact placeholder. */
const MessageCopyButton = ({ className }: { className?: string }) => {
  const content = useMessage((message) => message.content);
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    [],
  );

  // Runs on every stream delta, so keep it to a scan; the full extraction happens only on click.
  const hasText = content.some(
    (part) =>
      (part.type === "text" || part.type === "reasoning") &&
      part.text.trim().length > 0,
  );
  if (!hasText) return null;

  const handleCopy = async () => {
    const text = extractMessageText({ content });
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (resetTimer.current) clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Denied permission or a non-secure context; neither is recoverable from here.
      toast.error("Could not copy to the clipboard.");
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={copied ? "Copied to clipboard" : "Copy message"}
      title={copied ? "Copied" : "Copy"}
      className={cn(
        "inline-flex h-7 w-7 items-center justify-center rounded-button text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
    </button>
  );
};

const ReplyHeader = () => {
  const turn = useMessageTurn();
  if (turn) return <ChatTurnHeader view={turn} />;
  return (
    <div className="flex items-center gap-2">
      <SignLoopMark className="size-7" />
      <AssistantModelLabel />
    </div>
  );
};

const TurnSaid = () => {
  const turn = useMessageTurn();
  return turn ? <TurnExchange view={turn} /> : null;
};
const TurnNotice = () => {
  const turn = useMessageTurn();
  return turn ? (
    <>
      <TurnEffects view={turn} />
      <TurnRequests view={turn} />
      <EffortOfferCard view={turn} />
      <ChatTurnNotice view={turn} />
    </>
  ) : null;
};

/** Compose user attachments and assistant text, tool progress, downloads, and recovery controls. */
export const ChatMessage = () => {
  return (
    <MessagePrimitive.Root className="group relative flex w-full flex-col gap-2 mb-6">
      <MessagePrimitive.If user>
        <div className="ml-auto flex max-w-[85%] flex-col items-end gap-1 md:max-w-[75%]">
          <div className="relative flex w-full items-end gap-2">
            <div className="flex w-full flex-col gap-1 rounded-card rounded-br-[6px] bg-secondary px-5 py-3.5 text-secondary-foreground">
              <MessagePrimitive.Content components={{ Text: UserTextPart }} />
              <MessagePrimitive.Attachments
                components={{ Attachment: UploadedFile }}
              />
              <MessageRefs />
            </div>
          </div>
          <MessageCopyButton />
        </div>
      </MessagePrimitive.If>

      <MessagePrimitive.If assistant>
        <div className="mr-auto relative flex w-full flex-col gap-2">
          <ReplyHeader />
          {/* Dala: assistant copy floats on the void — no bubble, border, or shadow. */}
          <div className="flex w-full flex-col gap-1 py-1 sm:pl-9">
            <SearchActivity />
            <TurnSaid />
            <MessagePrimitive.Content
              components={{
                Text: AssistantTextPart,
                Reasoning: AssistantTextPart,
              }}
            />
            <MessageFileDownloads />
            <MessageArtifacts />
            <MessageChecks />
            <MessageQuoteChecks />
            <MessageCodeRuns />
            <MessagePendingApprovals />
            <PausedReplyNotice />
            <EscalatedReplyNotice />
            <InterruptedReplyNotice />
            <TurnNotice />
            <MessagePrimitive.Error>
              <ChatMessageError />
            </MessagePrimitive.Error>
          </div>
          <MessageCopyButton className="self-start" />
        </div>
      </MessagePrimitive.If>
    </MessagePrimitive.Root>
  );
};

const REVIEW_STARTERS = [
  {
    title: "Spot risks",
    icon: ShieldAlert,
    hint: "Flag terms to question",
    question: "Which terms could put me at risk? Quote the relevant clauses and suggest questions to ask before signing.",
  },
  {
    title: "Find deadlines",
    icon: CalendarClock,
    hint: "Track payments and renewals",
    question: "List the payment dates, renewal deadlines and notice periods, and explain who needs to act on each one.",
  },
  {
    title: "Explain a clause",
    icon: MessageSquareText,
    hint: "Get a plain-English example",
    question: "Explain this clause in plain English and give an example of when it would apply.",
  },
];

/** Follow new content only for conversations. */
export function ChatViewport({ children }: { children: ReactNode }) {
  const hasMessages = useThread((state) => state.messages.length > 0);

  return (
    <ThreadPrimitive.Viewport
      autoScroll={hasMessages}
      scrollToBottomOnInitialize={hasMessages}
      scrollToBottomOnThreadSwitch={hasMessages}
      // No `scroll-smooth`: an animated scroll fights the viewport's own follow-the-stream and
      // scroll-to-bottom on thread switches, which then land short of the newest message.
      className="min-h-0 flex-1 overflow-y-auto px-4 py-6 has-[[data-chat-intro]]:flex-none [@media(max-height:600px)]:py-3"
    >
      {children}
    </ThreadPrimitive.Viewport>
  );
}

const REPLY_END_ANNOUNCEMENTS: Partial<Record<string, string>> = {
  complete: "Reply ready",
  approval: "Your approval is needed",
  paused: "Reply paused. Choose Continue to resume.",
  error: "Reply failed",
  cancelled: "Reply stopped",
};

/** Announce reply transitions without making the streamed transcript itself a live region. */
export function ReplyStatusAnnouncer() {
  const replyId = useThread((state) => {
    const last = state.messages.at(-1);
    return last?.role === "assistant" ? last.id : null;
  });
  const replyStatus = useThread((state) => {
    const last = state.messages.at(-1);
    if (last?.role !== "assistant") return null;
    if (last.status.type === "complete") {
      if (last.metadata.custom.paused) return "paused";
      if (parsePendingToolApprovals(last.metadata.custom.pendingApprovals)) return "approval";
    }
    return last.status.type === "incomplete"
      ? last.status.reason
      : last.status.type;
  });
  const previousReplyRef = useRef({ id: replyId, status: replyStatus });
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    const previous = previousReplyRef.current;
    previousReplyRef.current = { id: replyId, status: replyStatus };
    if (replyStatus === "running") {
      setAnnouncement("Generating reply");
    } else if (previous.status === "running") {
      // Hydrated history never passes through "running", and a thread switch mid-reply replaces the
      // running message, so only the reply that was streaming can announce how it ended.
      setAnnouncement(
        previous.id === replyId
          ? (REPLY_END_ANNOUNCEMENTS[replyStatus ?? ""] ?? "")
          : "",
      );
    }
  }, [replyId, replyStatus]);

  return (
    <div role="status" aria-live="polite" className="sr-only">
      {announcement}
    </div>
  );
}

/**
 * The compact line naming the contract a saved chat is about, linking back to it. Once the
 * contract is gone the line says so, since the chat's new turns are no longer about it.
 */
export function ChatScopeLine({
  focus,
  started,
}: {
  focus: ChatThreadFocus;
  started: boolean;
}) {
  if (focus.title === null)
    return (
      <p
        role="status"
        className="mx-auto mb-2 flex max-w-3xl items-center gap-2 text-caption text-muted-foreground"
      >
        <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        {started
          ? "The contract this chat was about is no longer available. New messages are not about it."
          : "This contract is not available, so this chat will not be about it."}
      </p>
    );
  return (
    <p className="mx-auto mb-2 flex max-w-3xl min-w-0 items-center gap-2 text-caption text-muted-foreground">
      <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="shrink-0">About:</span>{" "}
      <Link
        href={`/contracts/${focus.contractId}`}
        className="min-w-0 truncate font-medium text-foreground underline-offset-4 hover:underline"
      >
        {focus.title ?? "this contract"}
      </Link>
    </p>
  );
}

export function ThreadLoading() {
  return (
                <div className="flex h-full flex-col items-center justify-center space-y-4 pb-20 text-center">
                  <Loader2 className="h-6 w-6 animate-spin text-primary" />
                  <div className="space-y-2 max-w-[400px]">
                    <h2 className="text-heading-2xs">Loading conversation</h2>
                    <p className="text-sm leading-relaxed text-muted-foreground">
                      Fetching the existing thread history before chat becomes
                      available.
                    </p>
                  </div>
                </div>
  );
}

export function ThreadUnavailable({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  return (
                <div
                  className="flex h-full flex-col items-center justify-center space-y-4 pb-20 text-center"
                  role="alert"
                >
                  <div className="max-w-[400px] space-y-2">
                    <h2 className="text-heading-2xs">
                      Couldn&apos;t load this conversation
                    </h2>
                    <p className="text-sm leading-relaxed text-muted-foreground">
                      {error instanceof Error
                        ? error.message
                        : "The conversation is unavailable right now."}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={retry}
                  >
                    Try again
                  </Button>
                </div>
  );
}

/** What an empty chat opens with. */
export function ChatIntro({
  focused,
  signedIn,
}: {
  focused: boolean;
  signedIn: boolean;
}) {
  return (
                    <div data-chat-intro="" className="mx-auto max-w-3xl space-y-3 text-center">
                      <h1 className="text-balance text-[clamp(32px,6vw,48px)] font-medium leading-[1.12] tracking-[-0.05em]">
                        {focused ? (
                          "Ask about this contract"
                        ) : (
                          <>What are you <em className="signature text-[1.17em] leading-none text-primary-text">reviewing?</em></>
                        )}
                      </h1>
                      <p className="mx-auto max-w-xl text-pretty text-[14px] leading-relaxed text-muted-foreground sm:text-sm">
                        {focused
                          ? "Ask about a payment, deadline or clause in the contract below."
                          : signedIn
                            ? "Paste a clause, attach a file or ask a question about your terms."
                            : "Paste a clause or ask a question. Remove sensitive details first."}
                      </p>
                    </div>
  );
}

export function ChatStarters({
  disabled,
  pick,
}: {
  disabled: boolean;
  pick: (question: string) => void;
}) {
  return (
                <div className="shrink-0 px-4 pt-4 sm:px-6 sm:pt-5">
                  <div className="mx-auto grid max-w-3xl gap-2 sm:grid-cols-3 sm:gap-3">
                    {REVIEW_STARTERS.map(({ title, hint, icon: Icon, question }) => (
                      <button
                        key={title}
                        type="button"
                        disabled={disabled}
                        onClick={() => pick(question)}
                        className="group flex min-h-12 items-center gap-3 rounded-lg border px-4 py-3 text-left transition-colors hover:border-input hover:bg-card disabled:opacity-50 sm:grid sm:grid-cols-[1fr_auto] sm:gap-0 sm:py-4"
                      >
                        <Icon aria-hidden className="size-[17px] text-primary-text" />
                        <ArrowUpRight aria-hidden className="ml-auto size-4 text-muted-foreground transition-colors group-hover:text-foreground max-sm:order-last" />
                        <span className="col-span-2 text-[14px] font-medium sm:mt-4">{title}</span>
                        <span className="col-span-2 mt-0.5 hidden text-xs text-muted-foreground sm:block">{hint}</span>
                      </button>
                    ))}
                  </div>
                </div>
  );
}

/** The composer's file button for signed-in people. */
export function AttachFiles({
  accept,
  disabled,
  title = "Attach PDF, TXT, Markdown, DOCX, PNG, JPEG, or WebP (4 MB each)",
  add,
  className,
  children = "Attach files",
  other,
}: {
  accept: string;
  disabled: boolean;
  title?: string;
  add: (file: File) => Promise<void>;
  className?: string;
  children?: ReactNode;
  /** A second way to attach something, which makes the button a menu. */
  other?: { label: string; open: () => void } | null;
}) {
  const filePicker = useRef<HTMLInputElement>(null);
  const button = (
    <Button
      onClick={other ? undefined : () => filePicker.current?.click()}
      type="button"
      variant="ghost"
      size="sm"
      className={cn("h-9 px-2 text-subtle-foreground", className)}
      disabled={disabled}
      title={title}
    >
      <Paperclip />
      {children}
    </Button>
  );
  return (
    <>
      {/* The runtime caches its initial accept list. The owner’s task
          capabilities can arrive later or change between threads. */}
      <input
        ref={filePicker}
        type="file"
        hidden
        multiple
        disabled={disabled}
        accept={accept}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          void Promise.allSettled(files.map(async (file) => add(file)));
        }}
      />
      {other ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={() => filePicker.current?.click()}>
              <Paperclip aria-hidden="true" />
              Upload from this device
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={other.open}>
              <FileText aria-hidden="true" />
              {other.label}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        button
      )}
    </>
  );
}
