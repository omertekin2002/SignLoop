"use client";

import { extractMessageText, promotionBody, toApiMessages } from "@/lib/chat-message-client";
import type { ChatToolActivity } from "@/lib/chat";
import { chatAttachmentAdapter, uploadChatFile } from "@/lib/chat-files-client";
import { pasteChatFiles } from "@/lib/chat-clipboard";
import { createChatTurnIds, type ChatTurnIds } from "@/lib/chat-turn-id";
import {
  MAX_CHAT_DOCUMENT_CONTEXT,
  MAX_CHAT_FILES_PER_MESSAGE,
  type ChatUpload,
  type ChatFileInfo,
} from "@/lib/chat-files-constants";
import { ComposerFile } from "@/components/chat-files";
import { SavedFiles } from "@/components/chat-saved-files";
import { CalendarChoice, ComputeChoice, TaskChoiceSelect, TemporaryTaskOffer, calendarField, type CalendarRefusal, type SavedDraft } from "@/components/chat-task-choice";
import type { TaskAccess, TaskChoice } from "@/lib/chat-runs/choice";
import type { CalendarSelection } from "@/lib/chat-runs/calendar/types";
import { resolveCalendar } from "@/lib/chat-runs/calendar/slot";
import { ChatTaskCard } from "@/components/chat-task-card";
import type { RunReceipt } from "@/lib/chat-runs/types";
import { ChatPlanCard } from "@/components/chat-plan-card";
import type { ChatPlan } from "@/lib/chat-plan";
import { type PendingToolApproval } from "@/lib/chat-approval";
import { toast } from "sonner";
import { chatRequestFailure } from "@/lib/chat-request-error";
import {
  createChatImageUrls,
  readChatApiResponse,
  type ChatApiStreamSnapshot,
} from "@/lib/chat-api-response";
import { composerUsageNote, syncUsage, useUsage, USAGE_QUERY_KEY } from "@/lib/usage-client";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  ThreadPrimitive,
  useLocalRuntime,
  type AssistantRuntime,
  type ChatModelAdapter,
} from "@assistant-ui/react";
import { ArrowUp, Clock, Paperclip, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { cn, isRecord } from "@/lib/utils";
import {
  AttachFiles,
  ChatApprovalContext,
  ChatIntro,
  ChatMessage,
  ChatScopeLine,
  ChatStarters,
  ChatViewport,
  contractsToRefresh,
  mergeStoredTurn,
  ReplyStatusAnnouncer,
  ThreadLoading,
  ThreadUnavailable,
  toRuntimeMessages,
  type ChatApprovalContextValue,
  type PausedTurnAction,
} from "@/components/chat-message";
import {
  ATTACHMENT_UPLOAD_CONCURRENCY,
  mapWithConcurrency,
  refreshUntilTitled,
} from "@/lib/chat-panel-helpers";
import { ChatTurnPanel, type CarriedDraft, type CarriedQuestion } from "@/components/chat-turn-panel";
import { usePrivacyAcknowledged } from "@/components/use-privacy-acknowledged";
import type { UsageResponse } from "@/lib/inference-policy";
import { createOperationGuard } from "@/lib/operation-guard";
import { createSavedChatSession } from "@/lib/saved-chat-session";
import { refreshWorkspaceList } from "@/lib/use-workspace-list";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import { contractChatDraft } from "@/lib/clarify-ask";
import {
  chatThreadOptions,
  type ChatThreadDetail,
  type ChatThreadFocus,
  type ChatThreadMessage,
} from "@/lib/workspace-query-options";

/**
 * Load a saved thread into the runtime. Its questions get back the turn ids they were sent with
 * and their saved file descriptors (under the adapter's scope key), so Retry of an interrupted turn
 * names the same turn and resends its attachments by id instead of asking for the file again.
 */
function restoreSavedThread(input: {
  runtime: AssistantRuntime;
  turnIds: ChatTurnIds;
  preparedFiles: Map<string, ChatUpload | ChatFileInfo>;
  scope: string;
  messages: ChatThreadMessage[];
}) {
  for (const message of input.messages) {
    if (message.role !== "user") continue;
    if (message.turnId) input.turnIds.remember(message.id, message.turnId);
    for (const file of message.files ?? [])
      input.preparedFiles.set(`${input.scope}:${file.id}`, file);
  }
  input.runtime.thread.cancelRun();
  input.runtime.thread.reset(toRuntimeMessages(input.messages));
}

/**
 * Signature identifying a saved thread's rendered messages, including in-place updates when a
 * pending owner-approval message resolves to its final answer, or a reply paused for time is
 * continued. The thread's plan is left out: it shows above the composer, not in the messages.
 */
function threadHydrationSignature(
  threadId: string,
  messages: readonly ChatThreadMessage[],
): string {
  const last = messages[messages.length - 1];
  const pending =
    last?.pendingApprovals
      ?.map(
        (item) =>
          `${item.approvalId}=${item.decision ? (item.decision.approved ? "y" : "n") : "?"}`,
      )
      .join(",") ?? "";
  // A reply continued as a background task changes in place twice: when it moves, and when the
  // task ends. Other replies keep the signature they always had.
  const escalated = last?.escalated
    ? `${last.escalated.runId}=${last.escalated.status ?? ""}:`
    : "";
  return `${threadId}:${messages.length}:${last?.id ?? "none"}:${pending}:${last?.paused ?? ""}:${escalated}${last?.content ?? ""}`;
}

const focusedTaskAccess: TaskAccess = { automatic: false, contracts: true, files: false, compute: false } as const;
const pausedFocusedTaskAccess: Record<NonNullable<TaskAccess["paused"]>, TaskAccess> = {
  closed: { ...focusedTaskAccess, paused: "closed" },
  allowance: { ...focusedTaskAccess, paused: "allowance" },
};

// Kept here for callers and tests that already import it with the panel.
export { contractChatDraft };

type ChatPanelProps = {
  selectedThreadId?: string | null;
  onThreadSelected?: (threadId: string | null) => void;
  temporary?: boolean;
  temporarySessionKey?: number;
  initialPrompt?: string;
  copiedDraft?: SavedDraft;
  onCopyDraft?: (draft: SavedDraft) => void;
  onPromotedThread?: (result: { threadId: string; draft: SavedDraft }) => void;
  active?: boolean;
  /** False while another part of the workspace covers the chat. */
  onScreen?: boolean;
  /** Saved chat only: the unified turn to bring into view once. */
  focusReplyId?: string;
  onContentChange?: (hasContent: boolean) => void;
  /**
   * Saved chat only: the contract a new chat is about. It applies until the chat's first message
   * creates its thread; the thread then keeps the focus the server stored with that turn.
   */
  focusContract?: ChatThreadFocus | null;
  /**
   * The editable draft a focused new chat starts with, in place of the plain "About" draft (from a
   * "Before you sign" item's Ask link). Null while it is still being built; omitted for the plain
   * draft. Like that draft, it only fills the composer.
   */
  focusDraft?: string | null;
};

// Track threads whose first focused turn was just interrupted, across panel remounts, so reopening
// before the server commits `persistInterruptedTurn` keeps empty responses stale and retries briefly.
const PENDING_INTERRUPTED_FIRST_TURN_MS = 10_000;
const pendingInterruptedFirstTurns = new Map<string, number>();

function isPendingInterruptedFirstTurn(threadId: string | null): boolean {
  if (!threadId) return false;
  const expiresAt = pendingInterruptedFirstTurns.get(threadId);
  if (expiresAt === undefined) return false;
  if (Date.now() > expiresAt) {
    pendingInterruptedFirstTurns.delete(threadId);
    return false;
  }
  return true;
}

// Shared by every streamed snapshot, so unchanged metadata keeps one identity.
const NO_TOOL_ACTIVITY: readonly ChatToolActivity[] = Object.freeze([]);
const NO_AGENT_MESSAGES: readonly unknown[] = Object.freeze([]);
const NO_WEB_SOURCES: readonly unknown[] = Object.freeze([]);
const NO_FILES: readonly unknown[] = Object.freeze([]);
const NO_DOCUMENTS: readonly unknown[] = Object.freeze([]);
const NO_PENDING_APPROVALS: readonly PendingToolApproval[] = Object.freeze([]);

/** Manage saved and temporary chat lifecycles, authenticated attachments, streaming, and cancellation. */
export const ChatPanel = memo(function ChatPanel(props: ChatPanelProps) {
  // A temporary reset must unmount the old message subscriptions before discarding
  // their runtime. Otherwise a late render can read an index from the new empty list.
  return props.temporary ? (
    <ChatSession key={props.temporarySessionKey ?? 0} {...props} />
  ) : (
    <SavedChat key="saved" {...props} />
  );
});

/** What the composer holds, or the question the server refused to answer from this older page. */
export function unsentDraft(runtime: AssistantRuntime): CarriedDraft {
  const { text, attachments } = runtime.thread.composer.getState();
  const [question, answer] = runtime.thread.getState().messages.slice(-2);
  const refused =
    question?.role === "user" &&
    answer?.status?.type === "incomplete" &&
    (answer.metadata.custom.requestError as { status?: unknown } | undefined)
      ?.status === 400
      ? question
      : null;
  return {
    text: [refused ? extractMessageText(refused) : "", text]
      .filter((part) => part.trim())
      .join("\n\n"),
    files: [...(refused?.attachments ?? []), ...attachments].flatMap(({ file }) =>
      file ? [file] : [],
    ),
  };
}

const NO_DRAFT: CarriedDraft = { text: "", files: [] };

/**
 * A saved chat's messages run as unified turns for accounts that have them, and a chat with a live
 * turn is always shown as one. Usage says so a moment after the page opens, or changes while it is
 * open, so what was typed meanwhile moves along. A message sent in that moment is refused before
 * anything is saved (code `update`), and the other panel sends it.
 */
function SavedChat(props: ChatPanelProps) {
  const queryClient = useQueryClient();
  const [carried, setCarried] = useState<{ turns: boolean; draft: CarriedDraft }>(
    () => ({
      turns: Boolean(
        queryClient.getQueryData<UsageResponse>(USAGE_QUERY_KEY)?.turns,
      ),
      draft: NO_DRAFT,
    }),
  );
  const toTurns = useCallback(
    // Said twice when a message the server refused and the usage answer hand over together. The first
    // holds the message.
    (draft: CarriedDraft) => setCarried((now) => (now.turns ? now : { turns: true, draft })),
    [],
  );
  const toLegacy = useCallback(
    (draft: CarriedDraft) => setCarried({ turns: false, draft }),
    [],
  );
  return carried.turns ? (
    <ChatTurnPanel
      selectedThreadId={props.selectedThreadId}
      onThreadSelected={props.onThreadSelected}
      active={props.active}
      onScreen={props.onScreen}
      focusReplyId={props.focusReplyId}
      focusContract={props.focusContract}
      focusDraft={props.focusDraft}
      copiedDraft={props.copiedDraft}
      carried={carried.draft}
      onLegacy={toLegacy}
    />
  ) : (
    <ChatSession {...props} carried={carried.draft} onTurns={toTurns} />
  );
}

function ChatSession({
  selectedThreadId = null,
  onThreadSelected,
  temporary = false,
  temporarySessionKey = 0,
  initialPrompt,
  copiedDraft,
  onCopyDraft,
  onPromotedThread,
  active = true,
  onContentChange,
  focusContract = null,
  focusDraft,
  carried,
  onTurns,
}: ChatPanelProps & {
  carried?: CarriedDraft;
  /** Hands the saved chat over to the panel for unified turns, with what was not sent. */
  onTurns?: (draft: CarriedDraft) => void;
}) {
  const { loading, user } = useAuth();
  const isLoaded = !loading;
  const queryClient = useQueryClient();
  // Only accounts have a reportable quota; anonymous temporary chat shows none.
  const usageQuery = useUsage(isLoaded && Boolean(user));
  const usageNote = composerUsageNote(usageQuery.data?.account);
  const quotaExhausted = usageQuery.data?.account.remaining === 0;
  const [mode, setMode] = useState<TaskChoice | undefined>(copiedDraft?.budget);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [persistenceWarning, setPersistenceWarning] = useState(false);
  const privacyAcknowledged = usePrivacyAcknowledged();
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const promotion = useRef<{ lastId: string; promotionId: string } | null>(null);
  const saving = useRef<AbortController | null>(null);
  const [isPromoting, setIsPromoting] = useState(false);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [busyApproval, setBusyApproval] = useState<{
    approvalId: string;
    decision: "approve" | "deny";
  } | null>(null);
  const [errorApproval, setErrorApproval] = useState<{
    approvalId: string;
    message: string;
  } | null>(null);
  const [busyContinue, setBusyContinue] = useState(false);
  // The reply this panel just handed to a background task, until the thread shows the task, and
  // that task's ID, so its card takes focus when it appears.
  const [movingReplyId, setMovingReplyId] = useState<string | null>(null);
  const [movedRunId, setMovedRunId] = useState<string | null>(null);
  const [continueError, setContinueError] = useState<string | null>(null);
  // Set while an approval or Continue resumes a paused reply, so only one runs at a time.
  const busyResumeRef = useRef<symbol | null>(null);
  // The plan a run streams, per thread, shown until the run ends and the thread cache holds it.
  const [livePlans, setLivePlans] = useState<Record<string, ChatPlan | null>>(
    {},
  );
  const [restoreGuard] = useState(createOperationGuard);
  const [savedChatSession] = useState(() =>
    createSavedChatSession(async (id) => {
      const response = await fetch(
        `/api/chat/threads/${encodeURIComponent(id)}?onlyIfEmpty=1`,
        {
          method: "DELETE",
        },
      );
      if (response.ok) {
        queryClient.removeQueries({ queryKey: ["chat-thread", id] });
        void invalidateAfterWrite(queryClient, ["chat-threads"]);
      }
    }),
  );
  const loadingOlderRef = useRef(false);
  const hydratedSignatureRef = useRef<string | null>(null);
  const initialPromptSignatureRef = useRef<string | null>(null);
  const focusDraftSignatureRef = useRef<string | null>(null);
  // The focus of threads this panel started from a focused new chat, shown until the server's
  // thread detail carries it. Ref mirrors it so retries can read the focus without rebuilding the adapter.
  const [startedFocus, setStartedFocus] = useState<
    Record<string, ChatThreadFocus>
  >({});
  const startedFocusRef = useRef<Record<string, ChatThreadFocus>>({});
  const newlyCreatedThreadIdsRef = useRef<Set<string>>(new Set());
  const previousActiveThreadIdRef = useRef<string | null>(null);
  // The thread on screen, read after an awaited approval to drop a result for a thread left since.
  const activeThreadIdRef = useRef<string | null>(null);
  const pendingTask = useRef<{threadId: string; turnId: string; until: number} | null>(null);
  const [calendar, setCalendar] = useState<CalendarSelection>();
  const calendarByTurn = useRef(new Map<string, { task: 30 | 60; selection: CalendarSelection }>());
  useEffect(() => {
    calendarByTurn.current.clear();
  }, [temporary, user?.id]);
  // Why a send's calendar slot or guests were refused. The composer shows it on the field at fault
  // and moves focus there.
  const [calendarRefused, setCalendarRefused] = useState<CalendarRefusal>();
  const calendarRefusalShown = useCallback(() => setCalendarRefused(undefined), []);
  const [compute, setCompute] = useState(false);
  const computeByTurn = useRef(new Map<string, 30 | 60>());
  const [selection, setSelection] = useState<{ thread: string; ids: string[] } | null>(null);
  const selectedByTurn = useRef(new Map<string,string[]>());
  useEffect(() => {
    setSelection(null);
    setCalendar(undefined);
    setCalendarRefused(undefined);
    setCompute(false);
    selectedByTurn.current.clear();
    computeByTurn.current.clear();
  }, [activeThreadId, temporary, user?.id]);
  // Object URLs for streamed generated images, revoked once no message in this panel shows them.
  const [imageUrls] = useState(createChatImageUrls);
  // A function as state needs the initializer form, which also creates the map only once.
  const [turnIdFor] = useState(() => createChatTurnIds());
  const preparedFilesRef = useRef(
    new Map<string, ChatUpload | ChatFileInfo>(),
  );

  useEffect(() => {
    preparedFilesRef.current.clear();
  }, [user?.id, temporarySessionKey]);

  useLayoutEffect(() => {
    savedChatSession.select(selectedThreadId, active && !temporary);
  }, [savedChatSession, selectedThreadId, active, temporary]);
  useLayoutEffect(
    () => () => savedChatSession.invalidate(),
    [savedChatSession],
  );

  useLayoutEffect(() => {
    restoreGuard.invalidate();
    setIsRestoring(false);
    return () => restoreGuard.invalidate();
  }, [
    activeThreadId,
    selectedThreadId,
    temporary,
    temporarySessionKey,
    restoreGuard,
  ]);

  const activeThreadQuery = useQuery({
    ...chatThreadOptions(activeThreadId),
    enabled: !temporary && Boolean(activeThreadId),
    ...(isPendingInterruptedFirstTurn(activeThreadId) ? { staleTime: 0 } : {}),
    ...(usageQuery.data?.tasks && !newlyCreatedThreadIdsRef.current.has(activeThreadId ?? "")
      ? { refetchOnMount: "always" as const, refetchOnWindowFocus: "always" as const } : {}),
    refetchInterval: (query) => {
      if (!activeThreadId) return false;
      const waiting = pendingTask.current;
      if (waiting?.threadId === activeThreadId) {
        if (waiting.until > Date.now() && !query.state.data?.activeRun &&
            !query.state.data?.messages.some((message) => message.turnId === waiting.turnId)) return 1000;
        pendingTask.current = null;
      }
      if (query.state.data?.messages.length || query.state.data?.focus) {
        pendingInterruptedFirstTurns.delete(activeThreadId);
        return false;
      }
      return isPendingInterruptedFirstTurn(activeThreadId) ? 500 : false;
    },
  });

  const pendingFocus = !temporary && !activeThreadId ? focusContract : null;
  const threadFocus =
    !temporary && activeThreadId
      ? (activeThreadQuery.data?.focus ?? startedFocus[activeThreadId] ?? null)
      : null;
  const scopeFocus = threadFocus ?? pendingFocus;
  const liveTurn = !temporary && activeThreadQuery.data?.id === activeThreadId
    ? activeThreadQuery.data?.liveTurn : undefined;
  const activeRun = !temporary && activeThreadId && activeThreadQuery.data?.id === activeThreadId && !liveTurn
    ? activeThreadQuery.data.activeRun : undefined;
  const availableTasks = temporary ? undefined : usageQuery.data?.tasks;
  const taskAccess = !scopeFocus ? availableTasks
    : scopeFocus.title !== null && availableTasks?.contracts
      ? availableTasks.paused ? pausedFocusedTaskAccess[availableTasks.paused] : focusedTaskAccess
      : undefined;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const attachmentAdapter = useMemo(() => chatAttachmentAdapter(!!taskAccess?.compute), [taskAccess?.compute]);
  // While new background tasks are paused, every message is a quick reply.
  const taskChoice: TaskChoice = taskAccess?.paused ? "short"
    : mode === "auto" && !taskAccess?.automatic ? "short" : mode ?? (taskAccess?.automatic ? "auto" : "short");
  const refetchThread = activeThreadQuery.refetch;
  const taskSettled = useCallback(async () => {
    if (!activeThreadId || activeThreadIdRef.current !== activeThreadId) return false;
    const result = await refetchThread();
    if (result.isError || !result.data || result.data.activeRun?.id === activeRun?.id) return false;
    void syncUsage(queryClient);
    void refreshWorkspaceList(queryClient, "chat-threads", "/chat/threads").catch(() => {});
    return true;
  }, [activeThreadId, activeRun?.id, queryClient, refetchThread]);
  // Sent with each turn while the contract is available; the server keeps the thread's stored
  // focus whatever the client sends, and checks the contract's owner every turn.
  const focusContractIdToSend =
    scopeFocus && scopeFocus.title !== null ? scopeFocus.contractId : null;
  // Primitives, so the chat adapter below is not rebuilt for every new focus object.
  const pendingFocusId = pendingFocus?.contractId ?? null;
  const pendingFocusTitle = pendingFocus?.title;

  useLayoutEffect(() => {
    if (temporary) {
      if (activeThreadId !== null) {
        setActiveThreadId(null);
      }
      return;
    }

    if (!selectedThreadId) {
      if (activeThreadId !== null) {
        setActiveThreadId(null);
      }
      return;
    }

    if (selectedThreadId !== activeThreadId) {
      setActiveThreadId(selectedThreadId);
    }
  }, [activeThreadId, selectedThreadId, temporary]);

  const showLivePlan = useCallback(
    (threadId: string, plan: ChatPlan | null) =>
      setLivePlans((previous) =>
        threadId in previous && previous[threadId] === plan
          ? previous
          : { ...previous, [threadId]: plan },
      ),
    [],
  );
  // A run's plan was saved as it streamed; move it into the thread cache and drop the live copy.
  const settleLivePlan = useCallback(
    (threadId: string, plan: ChatPlan | null | undefined) => {
      if (plan !== undefined)
        queryClient.setQueryData<ChatThreadDetail>(
          ["chat-thread", threadId],
          (previous) => (previous ? { ...previous, plan } : previous),
        );
      setLivePlans((previous) => {
        if (!(threadId in previous)) return previous;
        const next = { ...previous };
        delete next[threadId];
        return next;
      });
    },
    [queryClient],
  );

  /** Moves to the panel for unified turns with a message that the server refused to take from this one. */
  const sendAsTurn = useRef<((question: CarriedQuestion) => void) | null>(null);
  const chatModel = useMemo<ChatModelAdapter>(
    () => ({
      run: async function* ({ messages, abortSignal }) {
        if (!privacyAcknowledged) {
          throw new Error(
            "Accept the privacy notice before sending chat messages.",
          );
        }
        // Check the composer's calendar slot and guests before a thread is created for them. A
        // resent turn keeps the choice it was first sent with (see below) and isn't checked again:
        // the server may already have accepted it, and it checks every new task itself.
        const sending = messages.at(-1);
        if (calendar && !temporary && sending?.role === "user" &&
            calendar.accountId === taskAccess?.calendar?.id) {
          const turn = turnIdFor(sending.id);
          const resent = [...calendarByTurn.current.keys()].some((key) => key.endsWith(":" + turn));
          const checked = resent ? undefined : resolveCalendar(calendar.mode, calendar.slot, calendar.guests, {
            now: new Date(),
            ownEmail: taskAccess.calendar.email,
          });
          if (checked && !checked.ok) {
            setCalendarRefused({ field: checked.field, problem: checked.problem });
            throw new Error(checked.problem);
          }
        }

        if (!temporary) {
          setPersistenceWarning(false);
        }

        let threadId = activeThreadId;
        const savedRun = temporary
          ? null
          : savedChatSession.beginRun(abortSignal);
        const assertCurrent = () => {
          abortSignal.throwIfAborted();
          savedRun?.assertCurrent();
        };
        if (savedRun) {
          let creationFailure: ReturnType<typeof chatRequestFailure> | null =
            null;
          try {
            threadId = await savedRun.resolveThread(async () => {
              const createThreadResponse = await fetch("/api/chat/threads", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({}),
              });
              const createPayload = (await createThreadResponse
                .json()
                .catch(() => null)) as {
                data?: { id?: string };
                error?: string;
              } | null;

              if (!createThreadResponse.ok) {
                creationFailure = chatRequestFailure(
                  createPayload,
                  createThreadResponse.status,
                  createThreadResponse.headers.get("Retry-After"),
                );
                throw new Error(creationFailure.message);
              }
              if (!createPayload?.data?.id) {
                throw new Error(
                  createPayload?.error || "Failed to create chat thread.",
                );
              }

              return createPayload.data.id;
            });
          } catch (error) {
            assertCurrent();
            if (creationFailure) {
              yield { metadata: { custom: { requestError: creationFailure } } };
            }
            throw error;
          }
          assertCurrent();
        }
        const startedFocusForTurn: ChatThreadFocus | null =
          !temporary && pendingFocusId && focusContractIdToSend
            ? { contractId: pendingFocusId, title: pendingFocusTitle }
            : null;
        const focusForTurn: ChatThreadFocus | null =
          startedFocusForTurn ??
          (!temporary && threadId
            ? (startedFocusRef.current[threadId] ?? null)
            : null);
        if (!temporary && threadId && threadId !== activeThreadId) {
          if (startedFocusForTurn) {
            startedFocusRef.current[threadId] = startedFocusForTurn;
            setStartedFocus((previous) => ({
              ...previous,
              [threadId!]: startedFocusForTurn,
            }));
          }
          newlyCreatedThreadIdsRef.current.add(threadId);
          setActiveThreadId(threadId);
          onThreadSelected?.(threadId);
          void refreshWorkspaceList(
            queryClient,
            "chat-threads",
            "/chat/threads",
          ).catch(() => {});
        }

        // Saved-thread history is reconstructed from the database; submit only the new user turn.
        // Slice before mapping — toApiMessages runs image-data-URI compaction over every message,
        // so mapping the full history first would scan megabytes of base64 only to discard it.
        const scope = `${user?.id}:${temporary ? `temporary:${temporarySessionKey}` : threadId}`;
        const latestMessage = messages.at(-1);
        const attachments =
          latestMessage?.role === "user"
            ? (latestMessage.attachments ?? [])
            : [];
        const turnId = !temporary && latestMessage?.role === "user"
          ? turnIdFor(latestMessage.id) : undefined;
        const chosen = taskAccess?.files && threadId && turnId
          ? selectedByTurn.current.get(turnId) ?? (selection?.thread === threadId ? selection.ids : [])
          : [];
        // Preserve only the original account revision and scope on a retry. A
        // disconnected account must never fall back to an ordinary chat.
        const calendarKey = turnId ? scope + ":" + turnId : undefined;
        const retryCalendar = calendarKey ? calendarByTurn.current.get(calendarKey) : undefined;
        const taskCalendar = retryCalendar?.selection ?? calendar;
        if (taskCalendar && (!calendarKey || chosen.length || attachments.length || compute || scopeFocus ||
          (!retryCalendar && (typeof taskChoice !== "number" || taskCalendar.accountId !== taskAccess?.calendar?.id ||
            (taskCalendar.mode === "invite" && !taskAccess?.calendar?.send)))))
          throw new Error("Review your calendar selection. Calendar tasks use a saved chat without files or code.");
        if (chosen.length && attachments.some((file) => file.type === "image"))
          throw new Error("Send images separately from saved files.");
        if (attachments.length + chosen.length > MAX_CHAT_FILES_PER_MESSAGE)
          throw new Error("Attach at most four files per message.");
        if (attachments.length && !user)
          throw new Error("Sign in to attach files.");
        const pendingUploads = attachments.filter(
          (attachment) =>
            !preparedFilesRef.current.has(`${scope}:${attachment.id}`),
        );
        // Check every attachment can be sent before starting any upload.
        if (pendingUploads.some((attachment) => !attachment.file))
          throw new Error("Reattach the file before sending it again.");
        assertCurrent();
        // Upload a few at once. Each finished upload is remembered right away, as one at a time
        // did, so a retry after a failure re-sends only the files that never arrived.
        await mapWithConcurrency(
          pendingUploads,
          ATTACHMENT_UPLOAD_CONCURRENCY,
          async (attachment) => {
            assertCurrent();
            const file = await uploadChatFile(
              attachment.file!,
              temporary ? null : threadId,
              abortSignal,
            );
            assertCurrent();
            preparedFilesRef.current.set(`${scope}:${attachment.id}`, file);
          },
        );
        const attachedText = attachments.reduce((total, attachment) => {
          const file = preparedFilesRef.current.get(
            `${scope}:${attachment.id}`,
          );
          return total + (file && "text" in file ? file.text.length : 0);
        }, 0);
        if (attachedText > MAX_CHAT_DOCUMENT_CONTEXT)
          throw new Error(
            "Attach at most 400,000 extracted characters per message.",
          );
        const payloadMessages = toApiMessages(
          temporary ? messages : messages.slice(-1),
          preparedFilesRef.current,
          scope,
          temporary,
        );

        if (turnId && chosen.length) {
          const message = payloadMessages.at(-1);
          if (!message || message.role !== "user") throw new Error("Choose a file for a new message.");
          message.fileIds = [...(message.fileIds ?? []), ...chosen];
          selectedByTurn.current.set(turnId, chosen);
        }
        const choice = taskAccess && turnId
          ? attachments.some((file) => file.type === "image") ? "short" : taskChoice
          : undefined;
        const savedChoice = turnId && taskAccess?.compute ? computeByTurn.current.get(turnId) : undefined;
        const task = retryCalendar?.task ?? savedChoice ?? choice;
        if (calendarKey && taskCalendar && typeof task === "number") {
          calendarByTurn.current.set(calendarKey, { task, selection: taskCalendar });
        }
        setCalendar(undefined);
        const taskCompute = !!taskAccess?.compute && !!turnId && typeof task === "number" && (compute || !!savedChoice);
        if (taskCompute && turnId && typeof task === "number") computeByTurn.current.set(turnId, task);
        setCompute(false);
        let completedSnapshot: ChatApiStreamSnapshot | null = null;
        let recovered = false;
        let streamStarted = false;
        let httpRejected = false;
        // Only saved chats keep a plan; the newest one this run streamed.
        const planThreadId = !temporary ? threadId : null;
        let streamedPlan: ChatPlan | null | undefined;

        try {
          const response = await fetch("/api/chat", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              threadId: temporary ? undefined : threadId,
              // Retry resends the same user message, so it sends the same turn id, and the server
              // returns that turn if it was already saved instead of answering and saving it twice.
              turnId,
              task,
              ...(taskCompute ? { taskCompute: true } : {}),
              ...(taskCalendar ? { taskCalendar } : {}),
              ...(!temporary && focusContractIdToSend
                ? { focusContractId: focusContractIdToSend }
                : {}),
              messages: payloadMessages,
              temporary,
              stream: true,
            }),
            signal: abortSignal,
          });
          assertCurrent();

          if (!response.ok) {
            httpRejected = true;
            const payload: unknown = await response.json().catch(() => null);
            const failure = chatRequestFailure(
              payload,
              response.status,
              response.headers.get("Retry-After"),
            );
            assertCurrent();
            if (isRecord(payload) && payload.code === "update" && threadId && sendAsTurn.current) {
              void syncUsage(queryClient);
              sendAsTurn.current({
                threadId,
                text: latestMessage ? extractMessageText(latestMessage) : "",
                files: attachments.flatMap(({ id, file }) => {
                  const saved = preparedFilesRef.current.get(`${scope}:${id}`);
                  return file ? [{ file, id: saved && "id" in saved ? saved.id : undefined }] : [];
                }),
                focus: focusForTurn,
              });
              return;
            }
            // A 400, 409 or 429 means the server accepted nothing: the slot or guests were
            // refused, the connection changed, or the quota ran out. Put the choice back in the
            // composer, on a resend too, so the owner can correct it and Retry sends what the
            // fields then say. Any other failure keeps the first choice, which may be accepted.
            if (
              [400, 409, 429].includes(response.status) &&
              taskCalendar &&
              calendarKey
            ) {
              calendarByTurn.current.delete(calendarKey);
              setCalendar(taskCalendar);
              const refusedField = response.status === 400 && isRecord(payload)
                ? calendarField(payload.field) : undefined;
              if (refusedField)
                setCalendarRefused({ field: refusedField, problem: failure.message });
            }
            // Any failure may follow admission (e.g. a provider error before streaming), so refresh
            // usage for all of them; 429s also carry the current quota.
            void syncUsage(queryClient, failure.quota);
            yield { metadata: { custom: { requestError: failure } } };
            throw new Error(failure.message);
          }

          // An admitted request counts against the hourly quota however it ends.
          streamStarted = true;
          for await (const snapshot of readChatApiResponse(
            response,
            abortSignal,
            imageUrls,
          )) {
            assertCurrent();
            if (snapshot.run) {
              if (!task || snapshot.run.threadId !== threadId || snapshot.run.turnId !== turnId)
                throw new Error("The task acknowledgement did not match this question.");
              completedSnapshot = snapshot;
              break;
            }
            completedSnapshot = snapshot.done ? snapshot : completedSnapshot;
            if (
              planThreadId &&
              snapshot.plan !== undefined &&
              snapshot.plan !== streamedPlan
            ) {
              streamedPlan = snapshot.plan;
              showLivePlan(planThreadId, snapshot.plan);
            }
            yield {
              content: [{ type: "text", text: snapshot.message }] as const,
              status: snapshot.done
                ? ({ type: "complete", reason: "stop" } as const)
                : undefined,
              metadata: {
                custom: {
                  provider: snapshot.provider ?? null,
                  model: snapshot.model ?? null,
                  toolActivity: snapshot.toolActivity ?? NO_TOOL_ACTIVITY,
                  // Retained so the next temporary turn can replay this turn's tool exchange.
                  agentMessages: snapshot.agentMessages ?? NO_AGENT_MESSAGES,
                  webSources: snapshot.webSources ?? NO_WEB_SOURCES,
                  files: snapshot.files ?? NO_FILES,
                  documents: snapshot.documents ?? NO_DOCUMENTS,
                  quoteChecks: snapshot.quoteChecks ?? null,
                  pendingApprovals:
                    snapshot.pendingApprovals ?? NO_PENDING_APPROVALS,
                  ...(snapshot.paused ? { paused: snapshot.paused } : {}),
                },
              },
            };
          }
        } catch (error) {
          // A dropped response may already have a committed task. Read through
          // the same owner-scoped cache before surfacing a retry invitation.
          if (!httpRejected && !abortSignal.aborted && task && task !== "short" && threadId && turnId) {
            const key = { queryKey: ["chat-thread", threadId] };
            await queryClient.cancelQueries(key);
            const thread = await queryClient.fetchQuery({
              ...chatThreadOptions(threadId), staleTime: 0, retry: false,
            }).catch(() => null);
            assertCurrent();
            if (thread?.activeRun?.turnId === turnId || thread?.messages.some((m) => m.turnId === turnId)) {
              recovered = true;
              if (chosen.length) setSelection(null);
              newlyCreatedThreadIdsRef.current.delete(threadId);
              void syncUsage(queryClient);
              void refreshWorkspaceList(queryClient, "chat-threads", "/chat/threads").catch(() => {});
              return;
            }
          }
          throw error;
        } finally {
          if (streamStarted) {
            void syncUsage(queryClient, completedSnapshot?.quota);
          }
          if (!recovered && task && task !== "short" && threadId && turnId && !completedSnapshot) {
            // The request may have committed even if its acknowledgement was
            // lost. Re-read the active task or saved pair, never submit again.
            if (!httpRejected) pendingTask.current = {
              threadId, turnId, until: Date.now() + PENDING_INTERRUPTED_FIRST_TURN_MS,
            };
            const key = { queryKey: ["chat-thread", threadId] };
            void queryClient.cancelQueries(key).then(() => queryClient.invalidateQueries(key));
          }
          // A run that never finished still saved each plan it streamed.
          if (planThreadId && !completedSnapshot && streamedPlan !== undefined)
            settleLivePlan(planThreadId, streamedPlan);
          if (
            !httpRejected &&
            !completedSnapshot &&
            !temporary &&
            threadId &&
            focusForTurn
          ) {
            // Even a stop before headers return can race a server-side `persistInterruptedTurn`:
            // mark the thread pending across remounts so an immediate reopen retries an empty
            // response instead of caching it as fresh for 60s.
            pendingInterruptedFirstTurns.set(
              threadId,
              Date.now() + PENDING_INTERRUPTED_FIRST_TURN_MS,
            );
            void queryClient
              .cancelQueries({ queryKey: ["chat-thread", threadId] })
              .then(() =>
                queryClient.invalidateQueries({
                  queryKey: ["chat-thread", threadId],
                  refetchType: "none",
                }),
              );
          }
        }

        assertCurrent();
        if (!completedSnapshot) {
          throw new Error("Chat stream ended before completion.");
        }

        if (chosen.length) setSelection(null);
        if (completedSnapshot.run && threadId) {
          const run = completedSnapshot.run;
          await queryClient.cancelQueries({ queryKey: ["chat-thread", threadId] });
          assertCurrent();
          newlyCreatedThreadIdsRef.current.delete(threadId);
          hydratedSignatureRef.current = null;
          queryClient.setQueryData<ChatThreadDetail>(["chat-thread", threadId], (previous) => ({
            id: run.threadId, title: "Chat", hasMore: false, messages: [], ...previous,
            activeRun: { id: run.id, turnId: run.turnId },
          }));
          void refreshWorkspaceList(queryClient, "chat-threads", "/chat/threads").catch(() => {});
          return;
        }
        if (!temporary) {
          if (threadId) pendingInterruptedFirstTurns.delete(threadId);
          setPersistenceWarning(completedSnapshot.persisted === false);
          if (completedSnapshot.persisted !== false) {
            void refreshWorkspaceList(
              queryClient,
              "chat-threads",
              "/chat/threads",
            ).catch(() => {});
            if (completedSnapshot.titlePending && threadId)
              void refreshUntilTitled(queryClient, threadId);
          }
          if (
            completedSnapshot.persisted !== false &&
            completedSnapshot.storedMessages?.length
          ) {
            const stored = completedSnapshot.storedMessages;
            // Cancel any pre-turn empty fetch for this thread before writing the persisted turn,
            // so a slower initial GET cannot overwrite the saved messages or focus with empty data.
            await queryClient.cancelQueries({
              queryKey: ["chat-thread", threadId],
            });
            queryClient.setQueryData<ChatThreadDetail>(
              ["chat-thread", threadId],
              (previous) => {
                const messages = mergeStoredTurn(
                  previous?.messages ?? [],
                  stored,
                );
                hydratedSignatureRef.current = threadHydrationSignature(
                  threadId!,
                  messages,
                );
                return {
                  id: threadId!,
                  title: previous?.title ?? "Chat",
                  hasMore: previous?.hasMore ?? false,
                  savedFiles: previous?.savedFiles,
                  messages,
                  // Keep what the thread is about, seeding the newly persisted first-turn (or
                  // retried first-turn) focus so reopening within the freshness window keeps About.
                  focus: previous?.focus ?? focusForTurn ?? null,
                  plan:
                    streamedPlan !== undefined
                      ? streamedPlan
                      : (previous?.plan ?? null),
                };
              },
            );
            if (taskAccess?.files && stored.some((message) => message.files?.length)) {
              void invalidateAfterWrite(queryClient, ["chat-thread", threadId]);
            }
            if (focusForTurn && focusForTurn.title === undefined) {
              // The turn started before contract metadata arrived; refresh so the real title loads.
              void invalidateAfterWrite(queryClient, ["chat-thread", threadId]);
            }
          }
          if (planThreadId && streamedPlan !== undefined)
            settleLivePlan(planThreadId, streamedPlan);
        }
      },
    }),
    [
      activeThreadId,
      taskChoice,
      calendar,
      scopeFocus,
      compute,
      taskAccess,
      selection,
      focusContractIdToSend,
      onThreadSelected,
      pendingFocusId,
      pendingFocusTitle,
      privacyAcknowledged,
      queryClient,
      savedChatSession,
      settleLivePlan,
      showLivePlan,
      imageUrls,
      temporary,
      temporarySessionKey,
      turnIdFor,
      user,
    ],
  );

  const runtime = useLocalRuntime(chatModel, {
    adapters: { attachments: attachmentAdapter },
  });
  useEffect(() => {
    if (!active) runtime.thread.cancelRun();
  }, [active, runtime]);
  useLayoutEffect(() => {
    sendAsTurn.current = onTurns
      ? (question) => {
          const { text, attachments } = runtime.thread.composer.getState();
          onTurns({
            text,
            files: attachments.flatMap(({ file }) => (file ? [file] : [])),
            question,
          });
        }
      : null;
  }, [onTurns, runtime]);
  const usesTurns = Boolean(usageQuery.data?.turns || liveTurn);
  useLayoutEffect(() => {
    if (!onTurns || !usesTurns) return;
    // A reply this page is reading would end with this panel, so wait for it.
    const handOver = () => {
      if (!runtime.thread.getState().isRunning) onTurns(unsentDraft(runtime));
    };
    handOver();
    return runtime.thread.subscribe(handOver);
  }, [onTurns, runtime, usesTurns]);
  useEffect(() => {
    if (!carried || (!carried.text && !carried.files.length)) return;
    if (!runtime.thread.composer.getState().text)
      runtime.thread.composer.setText(carried.text);
    for (const file of carried.files)
      void runtime.thread.composer.addAttachment(file).catch(() => {});
  }, [carried, runtime]);
  useEffect(() => {
    if (!onContentChange) return;
    // Thread state changes on every streamed flush; tell the parent only when the answer flips.
    let reported: boolean | undefined;
    const update = () => {
      const hasContent =
        runtime.thread.getState().messages.length > 0 ||
        Boolean(runtime.thread.composer.getState().text.trim()) ||
        runtime.thread.composer.getState().attachments.length > 0;
      if (hasContent === reported) return;
      reported = hasContent;
      onContentChange(hasContent);
    };
    update();
    const stopThread = runtime.thread.subscribe(update);
    const stopComposer = runtime.thread.composer.subscribe(update);
    return () => {
      stopThread();
      stopComposer();
    };
  }, [runtime, onContentChange]);
  const isHydratingThread =
    !temporary &&
    activeThreadId !== null &&
    activeThreadQuery.isLoading &&
    !newlyCreatedThreadIdsRef.current.has(activeThreadId);
  const isThreadUnavailable =
    !temporary &&
    activeThreadId !== null &&
    activeThreadQuery.isLoadingError &&
    !newlyCreatedThreadIdsRef.current.has(activeThreadId);

  useLayoutEffect(() => {
    activeThreadIdRef.current = temporary ? null : activeThreadId;
  }, [activeThreadId, temporary]);

  useEffect(() => {
    setPersistenceWarning(false);
    // A thread switch cancels the runtime's run, a resumed approval or Continue included.
    busyResumeRef.current = null;
    setBusyApproval(null);
    setErrorApproval(null);
    setBusyContinue(false);
    setContinueError(null);
  }, [activeThreadId, temporary]);

  useEffect(() => {
    const previousThreadId = previousActiveThreadIdRef.current;
    if (previousThreadId && previousThreadId !== activeThreadId) {
      // The marker only protects the in-memory first turn while its new thread is selected. Once
      // the user leaves, an empty canonical thread must hydrate as empty when they return.
      newlyCreatedThreadIdsRef.current.delete(previousThreadId);
    }
    previousActiveThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);

  useLayoutEffect(() => {
    promotion.current = null;
    setPromoteError(null);
  }, [temporarySessionKey, user?.id]);

  useLayoutEffect(() => {
    setIsPromoting(false);
    return () => {
      saving.current?.abort();
      saving.current = null;
    };
  }, [active, privacyAcknowledged, temporary, temporarySessionKey, user?.id]);

  // An explicitly moved draft belongs to the new saved thread. Wait for its
  // history before exposing the draft or giving keyboard focus back to it.
  const waitingForHistory = Boolean(
    copiedDraft && selectedThreadId && activeThreadQuery.data?.id !== selectedThreadId,
  );
  useEffect(() => {
    const prompt = temporary ? initialPrompt?.trim() : copiedDraft?.text;
    if (!prompt || !privacyAcknowledged || waitingForHistory) return;
    const signature = `temporary-prompt:${prompt}`;
    let canceled = false;
    // A URL supplies a draft; only the user can submit it. Defer past Strict Mode replay.
    queueMicrotask(() => {
      if (canceled || initialPromptSignatureRef.current === signature) return;
      initialPromptSignatureRef.current = signature;
      runtime.thread.composer.setText(prompt);
      if (copiedDraft && document.activeElement === document.body)
        inputRef.current?.focus();
    });
    return () => {
      canceled = true;
    };
  }, [initialPrompt, copiedDraft, privacyAcknowledged, runtime, temporary, waitingForHistory]);

  const promoteTemporaryConversation = useCallback(
    async (draft: SavedDraft) => {
      if (!temporary || !active || !user || !onPromotedThread || saving.current) return;
      const { messages, isRunning } = runtime.thread.getState();
      const last = messages.at(-1);
      if (!last || isRunning) return;
      // A lost acknowledgement must not make retry create a second chat.
      if (promotion.current?.lastId !== last.id) {
        promotion.current = { lastId: last.id, promotionId: crypto.randomUUID() };
      }
      const { promotionId } = promotion.current;
      const payload = promotionBody(
        promotionId,
        messages,
        runtime.thread.composer.getState().attachments.length > 0,
      );
      if ("error" in payload) {
        setPromoteError(payload.error);
        return;
      }
      const controller = new AbortController();
      saving.current = controller;
      setIsPromoting(true);
      setPromoteError(null);
      const failure = "Could not confirm the save. Try again with this conversation.";
      try {
        const response = await fetch("/api/chat/threads/promote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload.body,
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        });
        const body = (await response.json().catch(() => null)) as
          | { data?: { id?: string }; error?: string }
          | null;
        if (controller.signal.aborted) return;
        if (!response.ok || body?.data?.id !== promotionId) {
          setPromoteError(typeof body?.error === "string" ? body.error : failure);
          return;
        }
        void invalidateAfterWrite(queryClient, ["chat-threads"]);
        onPromotedThread({ threadId: promotionId, draft });
      } catch {
        if (!controller.signal.aborted) setPromoteError(failure);
      } finally {
        if (saving.current === controller) {
          saving.current = null;
          setIsPromoting(false);
        }
      }
    },
    [active, onPromotedThread, queryClient, runtime, temporary, user],
  );

  // A chat about a contract starts with an editable draft naming it. Only the user sends it.
  const draftTitle =
    typeof pendingFocusTitle === "string" ? pendingFocusTitle : null;
  const draftContractId = pendingFocusId;
  const draftText =
    draftTitle === null
      ? null
      : focusDraft === undefined
        ? contractChatDraft(draftTitle)
        : focusDraft;
  useEffect(() => {
    if (!draftText || !draftContractId || !privacyAcknowledged) return;
    const signature = `focus-draft:${draftContractId}`;
    let canceled = false;
    // Deferred past Strict Mode replay, as the temporary chat's URL draft is.
    queueMicrotask(() => {
      if (canceled || focusDraftSignatureRef.current === signature) return;
      focusDraftSignatureRef.current = signature;
      if (!runtime.thread.composer.getState().text.trim())
        runtime.thread.composer.setText(draftText);
    });
    return () => {
      canceled = true;
    };
  }, [draftContractId, draftText, privacyAcknowledged, runtime]);

  useEffect(() => {
    if (temporary) {
      return;
    }

    if (!activeThreadId) {
      runtime.thread.cancelRun();
      runtime.thread.reset([]);
      hydratedSignatureRef.current = null;
      return;
    }

    if (activeThreadQuery.isLoading) {
      if (newlyCreatedThreadIdsRef.current.has(activeThreadId)) {
        return;
      }

      runtime.thread.cancelRun();
      runtime.thread.reset([]);
      hydratedSignatureRef.current = `${activeThreadId}:loading`;
      return;
    }

    const thread = activeThreadQuery.data;
    if (!thread) return;

    const signature = threadHydrationSignature(thread.id, thread.messages) + (thread.activeRun?.id ?? "");
    const isNewlyCreatedThread = newlyCreatedThreadIdsRef.current.has(
      thread.id,
    );
    if (
      isNewlyCreatedThread && !thread.activeRun &&
      (thread.messages.length === 0 || runtime.thread.getState().isRunning)
    ) {
      // The local first turn (including its retry/error state) owns the runtime until it finishes.
      // The finished turn records the stored thread's signature itself while the run is still
      // winding down; keep it, or the next refetch of that same thread would reset and re-parse
      // every message.
      if (hydratedSignatureRef.current !== signature)
        hydratedSignatureRef.current = `${thread.id}:pending`;
      return;
    }

    if (hydratedSignatureRef.current === signature) {
      return;
    }

    restoreSavedThread({
      runtime,
      turnIds: turnIdFor,
      preparedFiles: preparedFilesRef.current,
      scope: `${user?.id}:${thread.id}`,
      messages: thread.messages,
    });
    hydratedSignatureRef.current = signature;
    if (isNewlyCreatedThread) {
      newlyCreatedThreadIdsRef.current.delete(thread.id);
    }
  }, [
    activeThreadId,
    activeThreadQuery.data,
    activeThreadQuery.isLoading,
    runtime,
    temporary,
    turnIdFor,
    user?.id,
  ]);

  useEffect(
    () => () => {
      runtime.thread.cancelRun();
    },
    [runtime],
  );

  // A thread switch or reset replaces the messages that showed streamed images, so free their
  // object URLs; the panel leaving frees the rest.
  useEffect(() => {
    const shown = runtime.thread
      .getState()
      .messages.flatMap((message) =>
        message.content.flatMap((part) =>
          part.type === "text" ? [part.text] : [],
        ),
      );
    imageUrls.release(shown);
  }, [
    activeThreadId,
    activeThreadQuery.data,
    imageUrls,
    runtime,
    temporary,
    temporarySessionKey,
  ]);
  useEffect(() => () => imageUrls.release(), [imageUrls]);

  const loadOlderMessages = async () => {
    const first = activeThreadQuery.data?.messages[0];
    if (
      !first ||
      !activeThreadId ||
      loadingOlderRef.current ||
      runtime.thread.getState().isRunning
    )
      return;
    loadingOlderRef.current = true;
    setIsLoadingOlder(true);
    try {
      const response = await fetch(
        `/api/chat/threads/${activeThreadId}?before=${first.position}`,
      );
      if (!response.ok) throw new Error("Could not load older messages");
      const { data } = (await response.json()) as { data: ChatThreadDetail };
      if (runtime.thread.getState().isRunning) return;
      queryClient.setQueryData<ChatThreadDetail>(
        ["chat-thread", activeThreadId],
        (previous) =>
          previous
            ? {
                ...previous,
                hasMore: data.hasMore,
                messages: [...data.messages, ...previous.messages],
              }
            : data,
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not load older messages",
      );
    } finally {
      loadingOlderRef.current = false;
      setIsLoadingOlder(false);
    }
  };

  // Resume a paused reply: approve or deny its write request, or Continue one that ran out of
  // time. The server runs the rest of the turn; the continuation streams in as a new run in place
  // of the paused reply, and the thread is then reloaded from what the server stored.
  const resumePausedTurn = async (action: PausedTurnAction) => {
    const threadId = activeThreadId;
    if (temporary || !threadId || busyResumeRef.current) return;
    const state = runtime.thread.getState();
    if (state.isRunning) return;
    const paused = state.messages.at(-1);
    if (paused?.role !== "assistant") return;
    const resumeId = Symbol();
    busyResumeRef.current = resumeId;
    const isCurrent = () =>
      busyResumeRef.current === resumeId &&
      activeThreadIdRef.current === threadId;
    const contractIds = contractsToRefresh(
      paused.metadata.custom.pendingApprovals,
      action,
    );
    if (action.kind === "approval") {
      setBusyApproval({
        approvalId: action.request.approvalId,
        decision: action.approved ? "approve" : "deny",
      });
      setErrorApproval(null);
    } else {
      setBusyContinue(true);
      setContinueError(null);
    }
    let completed: ChatApiStreamSnapshot | null = null;
    let failure: string | null = null;
    let streamedPlan: ChatPlan | null | undefined;
    let admitted = false;
    try {
      // The local runtime returns a promise for the entire run, including failures that
      // happen before its stream starts. The shared runtime interface types this as void.
      await runtime.thread.resumeRun({
        parentId: state.messages.at(-2)?.id ?? null,
        stream: async function* ({ abortSignal }) {
          const savedRun = savedChatSession.beginRun(abortSignal);
          try {
            const response = await fetch("/api/chat", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                threadId,
                ...(action.kind === "approval"
                  ? {
                      approval: {
                        approvalId: action.request.approvalId,
                        approved: action.approved,
                      },
                    }
                  : { continue: true }),
                stream: true,
              }),
              signal: abortSignal,
            });
            savedRun.assertCurrent();
            if (!response.ok) {
              const rejection = chatRequestFailure(
                await response.json().catch(() => null),
                response.status,
                response.headers.get("Retry-After"),
              );
              void syncUsage(queryClient, rejection.quota);
              failure = rejection.message;
              throw new Error(rejection.message);
            }
            admitted = true;
            for await (const snapshot of readChatApiResponse(
              response,
              abortSignal,
              imageUrls,
            )) {
              savedRun.assertCurrent();
              if (snapshot.done) completed = snapshot;
              if (
                snapshot.plan !== undefined &&
                snapshot.plan !== streamedPlan
              ) {
                streamedPlan = snapshot.plan;
                showLivePlan(threadId, snapshot.plan);
              }
              yield {
                content: [{ type: "text", text: snapshot.message }] as const,
                status: snapshot.done
                  ? ({ type: "complete", reason: "stop" } as const)
                  : undefined,
                metadata: {
                  custom: {
                    provider: snapshot.provider ?? null,
                    model: snapshot.model ?? null,
                    toolActivity: snapshot.toolActivity ?? NO_TOOL_ACTIVITY,
                    files: snapshot.files ?? NO_FILES,
                    quoteChecks: snapshot.quoteChecks ?? null,
                    pendingApprovals:
                      snapshot.pendingApprovals ?? NO_PENDING_APPROVALS,
                    ...(snapshot.paused ? { paused: snapshot.paused } : {}),
                  },
                },
              };
            }
          } catch (error) {
            if (!abortSignal.aborted && failure === null)
              failure =
                error instanceof Error && error.message
                  ? error.message
                  : action.kind === "approval"
                    ? "Could not send your answer. Please try again."
                    : "Could not continue the reply. Please try again.";
            throw error;
          } finally {
            if (admitted) void syncUsage(queryClient, completed?.quota);
            // Each plan the run streamed was saved as it went, finished or not.
            if (streamedPlan !== undefined)
              settleLivePlan(threadId, streamedPlan);
          }
        },
      });
    } catch {
      failure ??=
        "Could not finish the reply. Check the saved chat before trying again.";
    }
    // A write can succeed before the model finishes, even if the stream is interrupted.
    if (admitted && contractIds.length) {
      void invalidateAfterWrite(
        queryClient,
        ["contracts"],
        ...contractIds.flatMap((id) => [
          ["contract", id],
          ["clarify-decisions", id],
          ["contract-notes", id],
        ]),
      );
    }
    if (!isCurrent()) return;
    try {
      const done = completed as ChatApiStreamSnapshot | null;
      if (done?.persisted === false) {
        setPersistenceWarning(true);
        return;
      }
      const stored = done?.storedMessages;
      let messages: ChatThreadMessage[] | undefined;
      if (stored?.length) {
        // The stored reply keeps the paused message's id, so it replaces it in place.
        await queryClient.cancelQueries({
          queryKey: ["chat-thread", threadId],
        });
        if (!isCurrent()) return;
        queryClient.setQueryData<ChatThreadDetail>(
          ["chat-thread", threadId],
          (previous) => {
            if (!previous) return previous;
            messages = mergeStoredTurn(previous.messages, stored);
            return { ...previous, messages };
          },
        );
      }
      if (!messages) {
        // Nothing usable came back: show the thread as the server has it, with its controls again.
        if (failure) {
          if (action.kind === "approval")
            setErrorApproval({
              approvalId: action.request.approvalId,
              message: failure,
            });
          else setContinueError(failure);
        }
        const result = await activeThreadQuery.refetch();
        if (!isCurrent()) return;
        if (result.isError) {
          setPersistenceWarning(true);
          return;
        }
        messages =
          result.data?.id === threadId ? result.data.messages : undefined;
      }
      if (messages) {
        restoreSavedThread({
          runtime,
          turnIds: turnIdFor,
          preparedFiles: preparedFilesRef.current,
          scope: `${user?.id}:${threadId}`,
          messages,
        });
        hydratedSignatureRef.current = threadHydrationSignature(
          threadId,
          messages,
        );
      }
      void refreshWorkspaceList(
        queryClient,
        "chat-threads",
        "/chat/threads",
      ).catch(() => {});
    } finally {
      if (isCurrent()) {
        busyResumeRef.current = null;
        setBusyApproval(null);
        setBusyContinue(false);
      }
    }
  };
  // "Continue in background" is offered on a saved, unfocused chat's newest reply while it is
  // paused for time, when the deployment offers it and new tasks can start. A reply whose
  // background task already ended without an answer can only be continued here.
  const newestMessage = activeThreadId && activeThreadQuery.data?.id === activeThreadId
    ? activeThreadQuery.data.messages.at(-1) : undefined;
  const newestQuestion = newestMessage ? activeThreadQuery.data?.messages.at(-2) : undefined;
  const escalationTarget =
    availableTasks?.escalation && !availableTasks.paused && !scopeFocus && activeThreadId &&
    newestMessage?.role === "assistant" && newestMessage.paused && !newestMessage.escalated &&
    newestQuestion?.role === "user" && newestQuestion.turnId
      ? { threadId: activeThreadId, messageId: newestMessage.id, turnId: newestQuestion.turnId }
      : null;
  const escalationStarted = async (messageId: string, run: RunReceipt) => {
    setMovingReplyId(messageId);
    setMovedRunId(run.id);
    const queryKey = ["chat-thread", run.threadId];
    await queryClient.cancelQueries({ queryKey });
    // Show the task now; the refetch below brings what the server stored.
    queryClient.setQueryData<ChatThreadDetail>(queryKey, (previous) =>
      previous && {
        ...previous,
        activeRun: { id: run.id, turnId: run.turnId },
        messages: previous.messages.map((message) => {
          if (message.id !== messageId) return message;
          const { paused: _paused, ...reply } = message;
          return { ...reply, escalated: { runId: run.id } };
        }),
      });
    setMovingReplyId(null);
    void queryClient.invalidateQueries({ queryKey });
    void refreshWorkspaceList(queryClient, "chat-threads", "/chat/threads").catch(() => {});
  };
  const approvalContext: ChatApprovalContextValue = {
    canResolve:
      !temporary && !activeRun &&
      Boolean(activeThreadId) &&
      Boolean(user) &&
      !persistenceWarning &&
      privacyAcknowledged,
    busyApproval,
    errorApproval,
    decide: (request, approved) =>
      void resumePausedTurn({ kind: "approval", request, approved }),
    busyContinue,
    continueError,
    continueTurn: () => void resumePausedTurn({ kind: "continue" }),
    escalation: escalationTarget
      ? { ...escalationTarget, started: (run) => void escalationStarted(escalationTarget.messageId, run) }
      : null,
    // The task carries the turn ID of the reply it continues; a task for a new message has no
    // saved turn until it ends.
    moved: newestMessage?.role === "assistant" && (movingReplyId === newestMessage.id ||
      Boolean(activeRun && newestQuestion?.role === "user" && newestQuestion.turnId === activeRun.turnId)),
  };
  // The open thread's plan: the one a run is streaming, else the one saved with the thread.
  const threadPlan =
    !temporary && activeThreadId
      ? activeThreadId in livePlans
        ? livePlans[activeThreadId]
        : (activeThreadQuery.data?.plan ?? null)
      : null;

  const restorePersistedConversation = async () => {
    if (
      !activeThreadId ||
      activeThreadId !== selectedThreadId ||
      temporary ||
      isRestoring
    )
      return;
    const threadId = activeThreadId;
    const isCurrent = restoreGuard.begin();
    setIsRestoring(true);
    try {
      const result = await activeThreadQuery.refetch();
      if (!isCurrent()) return;
      if (result.isError) {
        toast.error(
          "Could not restore the saved conversation. Please try again.",
        );
        return;
      }
      if (!result.data || result.data.id !== threadId) return;

      restoreSavedThread({
        runtime,
        turnIds: turnIdFor,
        preparedFiles: preparedFilesRef.current,
        scope: `${user?.id}:${result.data.id}`,
        messages: result.data.messages,
      });
      hydratedSignatureRef.current = threadHydrationSignature(
        result.data.id,
        result.data.messages,
      );
      newlyCreatedThreadIdsRef.current.delete(result.data.id);
      setPersistenceWarning(false);
    } finally {
      if (isCurrent()) setIsRestoring(false);
    }
  };

  const addQuestion = (question: string) => {
    const composer = runtime.thread.composer;
    const draft = composer.getState().text;
    // A starter only edits the draft. Keep anything the person has already pasted.
    composer.setText(draft.trim() ? `${draft}\n\n${question}` : `${question}\n\n`);
    inputRef.current?.focus();
  };
  const composerDisabled =
    Boolean(activeRun) ||
    isPromoting ||
    !privacyAcknowledged ||
    busyApproval !== null ||
    busyContinue ||
    isLoadingOlder ||
    isHydratingThread ||
    isThreadUnavailable ||
    persistenceWarning;

  return (
    <Card
      className={cn(
        "relative isolate flex h-full min-h-0 w-full flex-col overflow-hidden rounded-none border-0 bg-transparent",
      )}
    >
      <CardContent className="flex h-full min-h-0 flex-1 flex-col p-0 sm:p-0">
        <AssistantRuntimeProvider runtime={runtime}>
          <ChatApprovalContext.Provider value={approvalContext}>
          {!temporary && activeThreadQuery.data?.hasMore && (
            <Button
              variant="ghost"
              size="sm"
              disabled={isLoadingOlder}
              onClick={() => void loadOlderMessages()}
            >
              {isLoadingOlder ? "Loading…" : "Load older messages"}
            </Button>
          )}
          {/* Only the messages scroll, except that the whole column scrolls while the intro shows
              or the task or calendar options are present. These can make the composer taller than
              a phone's screen, and touch can't scroll a column that hides its overflow. */}
          <ThreadPrimitive.Root className="flex h-full min-h-0 flex-col overflow-hidden has-[[data-task-offer]]:overflow-y-auto has-[[data-calendar-fields]]:overflow-y-auto has-[[data-chat-intro]]:overflow-y-auto has-[[data-chat-intro]]:before:my-auto has-[[data-chat-intro]]:after:my-auto has-[[data-chat-intro]]:after:pb-8">
            <ReplyStatusAnnouncer />
            <ChatViewport>
              {isHydratingThread ? (
                <ThreadLoading />
              ) : isThreadUnavailable ? (
                <ThreadUnavailable
                  error={activeThreadQuery.error}
                  retry={() => void activeThreadQuery.refetch()}
                />
              ) : (
                <>
                  {!activeRun && <ThreadPrimitive.Empty>
                    <ChatIntro focused={Boolean(scopeFocus)} signedIn={Boolean(user)} />
                  </ThreadPrimitive.Empty>}

                  <div className="mx-auto w-full max-w-3xl">
                    <ThreadPrimitive.Messages
                      components={{ Message: ChatMessage }}
                    />
                  </div>
                </>
              )}
            </ChatViewport>

            {activeRun && activeThreadId ? (
              <div className={cn("flex min-h-0 shrink-0 flex-col px-4 pb-4 sm:px-6", !activeThreadQuery.data?.messages.length && "mb-[min(20dvh,10rem)]")}>
                {scopeFocus && <ChatScopeLine focus={scopeFocus} started />}
                <ChatTaskCard key={activeRun.id} id={activeRun.id} threadId={activeThreadId}
                  onEnd={taskSettled} onQuotaChange={() => void syncUsage(queryClient)}
                  canQueue={!!taskAccess && !quotaExhausted}
                  focusProgressOnMount={movedRunId === activeRun.id} />
              </div>
            ) : (
            <ComposerPrimitive.Root
              className="shrink-0 bg-transparent px-4 pb-2 pt-1 sm:px-6 sm:pb-3 sm:pt-2"
              // Enter submits the form directly, so the zero-quota guard sits here as well as on Send.
              onSubmit={(event) => {
                if (quotaExhausted || saving.current) event.preventDefault();
                else if (temporary) setPromoteError(null);
              }}
            >
              {temporary && privacyAcknowledged && (usageQuery.data?.turns || (usageQuery.data?.tasks && !usageQuery.data.tasks.paused)) && onCopyDraft && (
                <TemporaryTaskOffer
                  turns={Boolean(usageQuery.data.turns)}
                  onCopy={onCopyDraft}
                  onPromote={onPromotedThread ? (draft) => void promoteTemporaryConversation(draft) : undefined}
                  promoting={isPromoting}
                  promoteError={promoteError}
                />
              )}
              {scopeFocus && !isHydratingThread && !isThreadUnavailable ? (
                <ChatScopeLine focus={scopeFocus} started={Boolean(threadFocus)} />
              ) : null}
              {!isHydratingThread && !isThreadUnavailable ? (
                <ChatPlanCard plan={threadPlan} />
              ) : null}
              {persistenceWarning && !temporary ? (
                <div
                  className="mx-auto mb-2 max-w-3xl rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-sm text-foreground"
                  role="alert"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      This response could not be saved. Copy anything important,
                      then restore the saved conversation before continuing.
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isRestoring}
                      onClick={() => void restorePersistedConversation()}
                    >
                      {isRestoring ? "Restoring…" : "Restore saved chat"}
                    </Button>
                  </div>
                </div>
              ) : null}
              <div className="mx-auto w-full max-w-3xl rounded-card border border-input bg-card p-2.5 transition-colors focus-within:border-ring sm:p-3">
                <div className="min-w-0 flex-1">
                  {(calendar || (taskAccess?.calendar && typeof taskChoice === "number" && !compute && !selection?.ids.length)) && (
                    <CalendarChoice account={taskAccess?.calendar} value={calendar} change={setCalendar} disabled={composerDisabled}
                      refused={calendarRefused} onRefusedShown={calendarRefusalShown} />
                  )}
                  {!calendar && taskAccess?.compute && typeof taskChoice === "number" && (
                    <ComputeChoice checked={compute} change={setCompute} disabled={composerDisabled} />
                  )}
                  {!calendar && taskAccess?.files && activeThreadId && activeThreadQuery.data?.id === activeThreadId && (
                    <SavedFiles
                      files={activeThreadQuery.data.savedFiles ?? []}
                      selected={selection?.thread === activeThreadId ? selection.ids : []}
                      disabled={composerDisabled}
                      change={(ids) => {
                        setSelection({ thread: activeThreadId, ids });
                        if (ids.length && typeof taskChoice !== "number") setMode(30);
                      }}
                    />
                  )}
                  <div className="flex flex-wrap gap-2 px-2">
                    <ComposerPrimitive.Attachments
                      components={{ Attachment: ComposerFile }}
                    />
                  </div>
                  <ComposerPrimitive.Input
                    ref={inputRef}
                    className={cn(
                      "block min-h-16 max-h-[min(30dvh,16rem)] w-full resize-none bg-transparent px-2 py-1 text-base leading-6 text-foreground outline-none",
                      "placeholder:text-muted-foreground",
                      "composer-input-no-scrollbar",
                    )}
                    aria-label="Chat message"
                    addAttachmentOnPaste={false}
                    onPaste={(event) => pasteChatFiles(
                      event,
                      (file) => runtime.thread.composer.addAttachment(file),
                      Boolean(user) && !composerDisabled && !calendar,
                    )}
                    disabled={composerDisabled}
                    placeholder={
                      isHydratingThread
                        ? "Loading conversation..."
                        : isThreadUnavailable
                          ? "Conversation unavailable"
                          : "Ask SignLoop or paste contract text…"
                    }
                    submitMode="enter"
                    rows={1}
                  />
                </div>

                <div className="mt-2 flex items-center gap-2">
                  {user ? (
                    <AttachFiles
                      disabled={composerDisabled || !!calendar}
                      accept={attachmentAdapter.accept}
                      add={(file) => runtime.thread.composer.addAttachment(file)}
                      title={calendar ? "Calendar tasks use no files" : taskAccess?.compute
                        ? "Attach CSV, XLSX, Python or JavaScript (1 MB), or a document or image (4 MB)"
                        : undefined}
                    />
                  ) : (
                    <a
                      href="/sign-in"
                      className="inline-flex h-9 items-center gap-2 rounded-button px-2 text-xs font-medium text-subtle-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Paperclip className="size-4" aria-hidden="true" />
                      Sign in to attach files
                    </a>
                  )}
                  {taskAccess && (
                    <TaskChoiceSelect
                      access={taskAccess}
                      value={taskChoice}
                      change={(value) => {
                        setCompute(false);
                        if (typeof value !== "number") setCalendar(undefined);
                        setMode(value);
                      }}
                    />
                  )}
                  {temporary && (
                    <span className="hidden items-center gap-1.5 border-l pl-4 text-xs text-muted-foreground sm:inline-flex">
                      <Clock className="size-3.5" aria-hidden="true" /> Temporary chat
                    </span>
                  )}
                  <span className="flex-1" />
                  <ThreadPrimitive.If running={false}>
                    <ComposerPrimitive.Send asChild disabled={composerDisabled || quotaExhausted}>
                      <Button
                        type="button"
                        size="icon"
                        className="size-9 shrink-0 [&_svg]:size-[18px]"
                      >
                        <ArrowUp />
                        <span className="sr-only">Send message</span>
                      </Button>
                    </ComposerPrimitive.Send>
                  </ThreadPrimitive.If>

                  <ThreadPrimitive.If running>
                    <ComposerPrimitive.Cancel asChild>
                      <Button
                        type="button"
                        variant="secondary"
                        size="icon"
                        className="h-9 w-9 shrink-0"
                      >
                        <Square className="h-4 w-4 fill-current" />
                        <span className="sr-only">Cancel generation</span>
                      </Button>
                    </ComposerPrimitive.Cancel>
                  </ThreadPrimitive.If>
                </div>
              </div>
              <div className="mx-auto mt-3 max-w-3xl text-center text-caption text-muted-foreground">
                {isHydratingThread
                  ? "Conversation history is loading. Sending is disabled until it finishes."
                  : temporary
                    ? "Temporary chat is not saved. AI may produce inaccurate information."
                    : taskAccess && typeof taskChoice === "number"
                      ? "Works for up to " + taskChoice + " minutes, even with this tab closed. Check the result before using it."
                      : "AI may produce inaccurate information about laws or guidelines. Keep original records."}
                {usageNote ? " · " : null}
                {/* Rendered while empty so the count is announced when it first appears. */}
                <span aria-live="polite">{usageNote}</span>
              </div>
            </ComposerPrimitive.Root>)}
            {!activeRun && !scopeFocus && !isHydratingThread && !isThreadUnavailable && (
              <ThreadPrimitive.Empty>
                <ChatStarters disabled={composerDisabled} pick={addQuestion} />
              </ThreadPrimitive.Empty>
            )}
          </ThreadPrimitive.Root>
          </ChatApprovalContext.Provider>
        </AssistantRuntimeProvider>
      </CardContent>
    </Card>
  );
}
