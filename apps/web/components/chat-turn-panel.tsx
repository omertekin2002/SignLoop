"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import {
  replaceEqualDeep,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  ChatApprovalContext,
  ChatIntro,
  ChatMessage,
  ChatScopeLine,
  ChatStarters,
  ChatViewport,
  contractsToRefresh,
  mergeStoredTurn,
  ThreadLoading,
  ThreadUnavailable,
  toRuntimeMessages,
  turnMessageId,
  type ChatApprovalContextValue,
  type PausedTurnAction,
} from "@/components/chat-message";
import {
  TurnActionsContext,
  type TurnActions,
} from "@/components/chat-turn-activity";
import { EffortSelect } from "@/components/chat-effort-select";
import {
  ArtifactsContext,
  FileVersionsDialog,
  RefChips,
  type Artifacts,
} from "@/components/chat-artifacts";
import { ChatArtifactPreview } from "@/components/chat-artifact-preview";
import { ChatQueue } from "@/components/chat-queue";
import { REQUEST_HEADING } from "@/components/chat-turn-owner";
import {
  TurnComposer,
  type AddMode,
  type ComposerProblem,
} from "@/components/chat-turn-composer";
import { ChatTaskCard } from "@/components/chat-task-card";
import {
  announceTurnChange,
  useChatTurn,
  useTurnChanges,
} from "@/components/use-chat-turn";
import { useSeen } from "@/components/use-seen";
import { usePrivacyAcknowledged } from "@/components/use-privacy-acknowledged";
import {
  createChatImageUrls,
  readChatApiResponse,
  type ChatApiStreamSnapshot,
} from "@/lib/chat-api-response";
import {
  chatAttachmentAdapter,
  needsWorkspaceUpload,
  uploadChatFile,
  uploadWorkspaceFile,
} from "@/lib/chat-files-client";
import { isContractWriteToolName } from "@/lib/chat-approval";
import {
  isChatImage,
  MAX_CHAT_FILES_PER_MESSAGE,
  type ChatFileInfo,
} from "@/lib/chat-files-constants";
import {
  ATTACHMENT_UPLOAD_CONCURRENCY,
  mapWithConcurrency,
} from "@/lib/chat-panel-helpers";
import { planProgress } from "@/lib/chat-plan";
import { chatRequestFailure } from "@/lib/chat-request-error";
import {
  openedTurn,
  openReply,
  sendQueueCommand,
  sendTurn,
  sendTurnCommand,
  TurnRequestError,
  type QueueCommandBody,
  type TurnCommandBody,
  type TurnReplyStream,
} from "@/lib/chat-turn-client";
import { ChatDisplaysContext, collectDisplays } from "@/components/chat-python-cell";
import { ChatVisualsContext, collectVisuals } from "@/components/chat-visual";
import { parseTurnCells } from "@/lib/chat-cells";
import { parseTurnVisuals } from "@/lib/chat-visuals";
import {
  AUTO_WAIT_ANNOUNCEMENT,
  needsContinue,
  liveTurnView,
  needsAnnouncement,
  pendingTurnView,
  PHASE_ANNOUNCEMENTS,
  turnPhase,
  type TurnView,
} from "@/lib/chat-turn-view";
import {
  openQuestion,
  openRequest,
  openRequestIds,
  type EffortChoice,
  type QueuedMessage,
} from "@/lib/chat-turn-events";
import { contractChatDraft } from "@/lib/clarify-ask";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import { composerUsageNote, syncUsage, useUsage } from "@/lib/usage-client";
import { refreshWorkspaceList } from "@/lib/use-workspace-list";
import {
  chatThreadOptions,
  type ChatThreadDetail,
  type ChatThreadFocus,
  type ChatThreadMessage,
} from "@/lib/workspace-query-options";

// A saved chat whose messages run as unified turns: one composer with nothing that must be chosen, and the
// true state of the reply on every page that shows the chat. What is on screen comes from the
// chat's cached detail and the live turn (use-chat-turn.ts), never from the runtime itself.

/** What the composer holds when one saved-chat panel takes over from the other. */
export type CarriedDraft = {
  text: string;
  files: File[];
  refs?: ChatFileInfo[];
  /** A message its owner has already sent, which only this panel can deliver. */
  question?: CarriedQuestion;
};
export type CarriedQuestion = {
  threadId: string;
  text: string;
  /** `id`: the chat already holds the file. */
  files: { file: File; id?: string }[];
  focus: ChatThreadFocus | null;
};

type Pending = {
  /** Where it was sent from: null in a new chat, whose thread is made on the way. */
  from: string | null;
  threadId: string | null;
  id: string;
  text: string;
  files: File[];
  /** Files the chat already holds, when a question is asked again. */
  saved: ChatThreadMessage["files"];
  /** Versions of files it is about. */
  refs: ChatFileInfo[];
  /** Known once it is about to be sent. */
  turnId?: string;
};
/** A reply that lives only in its own request: turns are paused, or an older reply goes on. */
type RequestReply = {
  threadId: string;
  snapshot: ChatApiStreamSnapshot | null;
  /** It takes the place of the chat's last message instead of following a new one. */
  replaces: boolean;
};

// A message that was refused after its owner had gone to another chat waits here for its chat to be
// opened again. Text and files stay in this page's memory only.
const returned = new Map<string, { draft: CarriedDraft; problem: ComposerProblem }>();
const NEW_CHAT = "new";
// Sending the same message again is safe: it keeps its turn id until the server has answered.
const LOST_SEND: ComposerProblem = {
  message:
    "SignLoop could not be reached. Your message is still here, so you can send it again.",
};
const TITLE_REFRESH_MS = 5_000;
const DOUBLE_CLICK_MS = 600;
const SCROLL_AFTER_MS = 100;
/** After a reply ended: how often, and how long, the page looks for the next message's reply. */
const NEXT_LOOK_MS = 700;
const NEXT_LOOKS = 8;
/** The longest message that can join or follow a reply (lib/chat-turns/inbox.ts). */
const MAX_ADDED_CHARACTERS = 8_000;

const REVIEW_TEXT = {
  question: "SignLoop has a question for you",
  approval: "Waiting for your approval",
  plan: "Waiting for you to start the plan",
} as const;

/** Keep older pages the reader has loaded when the chat's latest messages are read again. */
export function mergeThread(previous: unknown, next: unknown): ChatThreadDetail {
  const before = previous as ChatThreadDetail | undefined;
  const after = next as ChatThreadDetail;
  const first = after.messages[0];
  if (!before || !first || !before.messages.some(({ id }) => id === first.id))
    return replaceEqualDeep(before, after) as ChatThreadDetail;
  const older = before.messages.filter(({ position }) => position < first.position);
  return replaceEqualDeep(before, {
    ...after,
    messages: [...older, ...after.messages],
    hasMore: older.length ? before.hasMore : after.hasMore,
  }) as ChatThreadDetail;
}
const turnThreadOptions = (id: string | null) => ({
  ...chatThreadOptions(id),
  staleTime: 0,
  structuralSharing: mergeThread,
});

// One function for every render: the runtime converts all messages again when it changes.
const asIs = (message: ThreadMessageLike) => message;

const textOf = (message: AppendMessage) =>
  message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();

const questionMessage = (pending: Pending): ThreadMessageLike => ({
  id: pending.id,
  role: "user",
  content: pending.text,
  attachments: [
    ...pending.files.map((file, index) => ({
      id: `${pending.id}:${index}`,
      type: isChatImage(file.type) ? ("image" as const) : ("document" as const),
      name: file.name,
      contentType: file.type,
      file,
      content: [],
      status: { type: "complete" as const },
    })),
    ...(pending.saved ?? []).map((file) => ({
      id: file.id,
      type: isChatImage(file.mediaType)
        ? ("image" as const)
        : ("document" as const),
      name: file.name,
      contentType: file.mediaType,
      content: [{ type: "text" as const, text: file.url ?? "" }],
      status: { type: "complete" as const },
    })),
  ],
  ...(pending.refs.length ? { metadata: { custom: { refs: pending.refs } } } : {}),
});
const namesOf = (refs: readonly ChatFileInfo[]) =>
  refs.length ? { artifactRefs: refs.map(({ id, version = 1 }) => ({ id, version })) } : {};

const liveMessage = (
  id: string,
  text: string,
  custom: Record<string, unknown>,
  running = true,
): ThreadMessageLike => ({
  id,
  role: "assistant",
  content: text,
  status: running
    ? { type: "running" }
    : { type: "complete", reason: "stop" },
  metadata: { custom },
});

export type ChatTurnPanelProps = {
  selectedThreadId?: string | null;
  onThreadSelected?: (threadId: string | null) => void;
  active?: boolean;
  onScreen?: boolean;
  focusReplyId?: string;
  focusContract?: ChatThreadFocus | null;
  focusDraft?: string | null;
  copiedDraft?: { text: string };
  carried: CarriedDraft;
  /** Turns are off for this account and nothing here needs this panel any more. */
  onLegacy: (draft: CarriedDraft) => void;
};

export function ChatTurnPanel({
  selectedThreadId = null,
  onThreadSelected,
  active = true,
  onScreen = true,
  focusReplyId,
  focusContract = null,
  focusDraft,
  copiedDraft,
  carried,
  onLegacy,
}: ChatTurnPanelProps) {
  const threadId = selectedThreadId;
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const usage = useUsage(Boolean(user)).data;
  const privacyAcknowledged = usePrivacyAcknowledged();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /** Replies can run Python, so files that only Python reads can be attached. */
  const hasWorkspace = usage?.turns?.python === "auto" || usage?.turns?.python === "ask";
  const attachmentAdapter = useMemo(
    () => chatAttachmentAdapter(false, hasWorkspace),
    [hasWorkspace],
  );
  const [imageUrls] = useState(createChatImageUrls);
  useEffect(() => () => imageUrls.release(), [imageUrls]);

  const [pending, setPending] = useState<Pending | null>(null);
  const [reply, setReply] = useState<RequestReply | null>(null);
  const [unsaved, setUnsaved] = useState(false);
  const [problem, setProblem] = useState<ComposerProblem | null>(null);
  const [stopping, setStopping] = useState(false);
  const [busyAction, setBusyAction] = useState<TurnActions["busy"]>(null);
  const [actionFailure, setActionFailure] =
    useState<TurnActions["failure"]>(null);
  const [busyApproval, setBusyApproval] =
    useState<ChatApprovalContextValue["busyApproval"]>(null);
  const [errorApproval, setErrorApproval] =
    useState<ChatApprovalContextValue["errorApproval"]>(null);
  const [ownerRequest, setRequest] = useState<TurnActions["request"]>(null);
  /** What the owner's next message changes in the plan of this turn. */
  const [planChange, setPlanChange] = useState<string | null>(null);
  /** Levels chosen here for a message not sent yet, by chat. Once it is sent, the chat remembers. */
  const [levels, setLevels] = useState<Record<string, EffortChoice>>({});
  /** Versions of files the message being written is about, by chat. */
  const [named, setNamed] = useState<Record<string, ChatFileInfo[]>>({});
  /** The file shown beside the chat, and what gets the focus back. */
  const [previewed, setPreviewed] = useState<{ file: ChatFileInfo; from: HTMLElement | null } | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [queueBusy, setQueueBusy] = useState<string | null>(null);
  const [busyContinue, setBusyContinue] = useState(false);
  const [continueError, setContinueError] = useState<string | null>(null);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  /** The contract of chats started here, until the server's detail carries it. */
  const [startedFocus, setStartedFocus] = useState<
    Record<string, ChatThreadFocus>
  >(() => {
    const { question } = carried;
    return question?.focus ? { [question.threadId]: question.focus } : {};
  });
  /** The message the other panel could not deliver has not been sent yet. */
  const [owesQuestion, setOwesQuestion] = useState(Boolean(carried.question));

  const thread = useQuery({
    ...turnThreadOptions(threadId),
    enabled: Boolean(threadId),
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });
  const detail = thread.data?.id === threadId ? thread.data : undefined;

  const load = useCallback(
    async (id: string) => {
      // A read that began earlier may hold an older state.
      await queryClient.cancelQueries({ queryKey: ["chat-thread", id] });
      return queryClient.fetchQuery({ ...turnThreadOptions(id), retry: false });
    },
    [queryClient],
  );
  const refreshList = useCallback(
    () =>
      void refreshWorkspaceList(
        queryClient,
        "chat-threads",
        "/chat/threads",
      ).catch(() => {}),
    [queryClient],
  );
  /** An approved change may be on screen elsewhere in the app. */
  const refreshContracts = useCallback(
    (id: string) => {
      const chat = queryClient.getQueryData<ChatThreadDetail>(["chat-thread", id]);
      const effects = [
        ...(chat?.messages.at(-1)?.turn?.effects ?? []),
        ...(chat?.liveTurn?.effects ?? []),
      ];
      if (!effects.some(({ tool, state }) => state === "succeeded" && isContractWriteToolName(tool)))
        return;
      void invalidateAfterWrite(
        queryClient,
        ["contracts"],
        ["contract"],
        ["clarify-decisions"],
        ["contract-notes"],
      );
    },
    [queryClient],
  );
  /** Chats whose reply ended while this page showed them. */
  const ended = useRef(new Set<string>());
  const onEnded = useCallback(
    (id: string) => {
      // What was refused only because of this reply can be sent now.
      setProblem((now) => (now?.code === "conflict" ? null : now));
      void syncUsage(queryClient);
      refreshList();
      announceTurnChange(id);
      // The first reply's chat gets a better title a little later.
      setTimeout(refreshList, TITLE_REFRESH_MS);
      refreshContracts(id);
      ended.current.add(id);
    },
    [queryClient, refreshContracts, refreshList],
  );
  const onQueue = useCallback(
    (id: string) =>
      void queryClient.invalidateQueries({ queryKey: ["chat-thread", id] }),
    [queryClient],
  );
  const live = useChatTurn({
    threadId,
    snapshot: detail?.liveTurn,
    snapshotAt: thread.dataUpdatedAt,
    active,
    load,
    onEnded,
    onQueue,
  });
  useTurnChanges((id) => {
    if (id === threadId && !live.streaming)
      void queryClient.invalidateQueries({ queryKey: ["chat-thread", id] });
  });

  // Where the reader is now, for work that outlives a render or the panel.
  const place = useRef({ threadId, active, mounted: true });
  useLayoutEffect(() => {
    place.current = { threadId, active, mounted: true };
  }, [threadId, active]);
  useEffect(
    () => () => {
      place.current.mounted = false;
    },
    [],
  );
  const isHere = (id: string | null) =>
    place.current.mounted && place.current.threadId === id;

  /** The message being sent, or the request-bound reply being read. One at a time. */
  const request = useRef<{
    controller: AbortController;
    threadId: string | null;
    /** `sent`: the server may have accepted it, so only Stop can end it. */
    phase: "preparing" | "sent" | "reply";
    stopped: boolean;
  } | null>(null);
  const uploads = useRef(new WeakMap<File, { threadId: string; id: string }>());
  /** A send whose outcome is unknown. The same message is sent again under the same turn id. */
  const uncertain = useRef<{ key: string; turnId: string } | null>(null);
  const commandIds = useRef(new Map<string, string>());
  const commandedAt = useRef(new Map<string, number>());
  const adding = useRef(false);
  const looking = useRef<string | null>(null);

  // A request-bound reply belongs to the page that reads it, so leaving ends it, as it always did.
  const endRequestReply = useCallback(() => {
    if (request.current?.phase === "reply") request.current.controller.abort();
  }, []);
  useEffect(() => {
    if (!active) endRequestReply();
  }, [active, endRequestReply]);
  useEffect(() => {
    if (request.current && request.current.threadId !== threadId)
      endRequestReply();
    setProblem(null);
    setActionFailure(null);
    setErrorApproval(null);
    setContinueError(null);
    setStopping(false);
    setUnsaved(false);
    setRequest(null);
    setPlanChange(null);
    setQueueBusy(null);
    setPreviewed(null);
    setChoosing(false);
  }, [endRequestReply, threadId]);
  useEffect(() => endRequestReply, [endRequestReply]);

  const savedMessages = detail?.messages;
  const saved = useMemo(
    () => toRuntimeMessages(savedMessages ?? []),
    [savedMessages],
  );
  // The saved reply wins over the live one the moment the chat holds it.
  const shown =
    live.shown &&
    !savedMessages?.some(({ turn }) => turn?.runId === live.shown!.turn.runId)
      ? live.shown
      : null;
  const pendingHere =
    pending &&
    (pending.threadId === threadId ||
      (threadId === null && pending.from === null))
      ? pending
      : null;
  const replyHere = reply?.threadId === threadId ? reply : null;
  const replyStarted = Boolean(replyHere?.snapshot);
  const replyDone = Boolean(replyHere?.snapshot?.done);
  const view = useMemo<TurnView | null>(
    () =>
      pendingHere
        ? replyStarted
          ? null
          : pendingTurnView()
        : shown
          ? liveTurnView(shown.turn, shown.at)
          : null,
    [pendingHere, replyStarted, shown],
  );
  const messages = useMemo<ThreadMessageLike[]>(() => {
    const snapshot = replyHere?.snapshot;
    const answer = snapshot
      ? liveMessage(
          "reply",
          snapshot.message,
          {
            provider: snapshot.provider ?? null,
            model: snapshot.model ?? null,
            toolActivity: snapshot.toolActivity ?? [],
            files: snapshot.files ?? [],
            quoteChecks: snapshot.quoteChecks ?? null,
            pendingApprovals: snapshot.pendingApprovals ?? [],
            ...(snapshot.paused ? { paused: snapshot.paused } : {}),
          },
          !snapshot.done,
        )
      : null;
    if (replyHere?.replaces)
      return [...saved.slice(0, -1), answer ?? liveMessage("reply", "", {})];
    if (pendingHere) {
      // A question asked again keeps its place, without the reply that was cut off.
      const asked = pendingHere.turnId
        ? (savedMessages?.findIndex(
            ({ role, turnId }) =>
              role === "user" && turnId === pendingHere.turnId,
          ) ?? -1)
        : -1;
      return [
        ...(asked < 0
          ? [...saved, questionMessage(pendingHere)]
          : toRuntimeMessages(
              savedMessages!
                .slice(0, asked + 1)
                .map((message, index) =>
                  index === asked
                    ? { ...message, interrupted: undefined }
                    : message,
                ),
            )),
        answer ?? liveMessage("reply", "", { turnView: view }),
      ];
    }
    if (!shown) return saved;
    return [
      ...saved,
      liveMessage(turnMessageId(shown.turn.runId), shown.turn.answerText, {
        turnView: view,
        files: shown.turn.files,
      }),
    ];
  }, [pendingHere, replyHere, saved, savedMessages, shown, view]);
  const displays = useMemo(
    () =>
      collectDisplays([
        ...(savedMessages ?? []).flatMap(({ turn }) => parseTurnCells(turn?.cells)),
        ...(shown?.turn.cells ?? []),
      ]),
    [savedMessages, shown?.turn.cells],
  );
  const visuals = useMemo(
    () =>
      collectVisuals([
        ...(savedMessages ?? []).flatMap(({ turn }) => parseTurnVisuals(turn?.visuals)),
        ...(shown?.turn.visuals ?? []),
      ]),
    [savedMessages, shown?.turn.visuals],
  );
  const isRunning =
    Boolean(shown) || (Boolean(pendingHere || replyHere) && !replyDone);

  const hasFiles = usage?.turns?.files === true;
  const here = threadId ?? NEW_CHAT;
  const namedHere = named[here];
  const nameFiles = useCallback(
    (files: ChatFileInfo[]) =>
      setNamed((all) => {
        const known = all[here] ?? [];
        const added = files.filter(({ id }) => !known.some((file) => file.id === id));
        if (known.length + added.length > MAX_CHAT_FILES_PER_MESSAGE)
          toast.error(`A message can be about at most ${MAX_CHAT_FILES_PER_MESSAGE} versions.`);
        return { ...all, [here]: [...known, ...added].slice(0, MAX_CHAT_FILES_PER_MESSAGE) };
      }),
    [here],
  );
  /** The versions of the message being sent, which the composer then no longer holds. */
  const takeNamed = () => {
    const refs = named[here] ?? [];
    if (refs.length) setNamed(({ [here]: _taken, ...others }) => others);
    return refs;
  };
  const editFile = useCallback(
    (file: ChatFileInfo) => {
      setChoosing(false);
      nameFiles([file]);
      // After the menu or dialog has given the focus back.
      setTimeout(() => inputRef.current?.focus(), 0);
    },
    [nameFiles],
  );
  const artifacts = useMemo<Artifacts | null>(
    () =>
      threadId
        ? {
            threadId,
            preview: (file, from) => setPreviewed({ file, from }),
            ...(hasFiles ? { edit: editFile } : {}),
          }
        : null,
    [editFile, hasFiles, threadId],
  );
  const closePreview = () => {
    const from = previewed?.from;
    setPreviewed(null);
    setTimeout(() => (from?.isConnected ? from : inputRef.current)?.focus(), 0);
  };

  const giveBack = useRef<(draft: CarriedDraft) => void>(() => {});
  /** Put a message that was not accepted back where its owner can send it again. */
  const returnDraft = (
    sent: Pick<Pending, "from" | "threadId" | "text" | "files" | "refs">,
    why: ComposerProblem,
  ) => {
    const draft = { text: sent.text, files: sent.files, refs: sent.refs };
    if (isHere(sent.threadId) || isHere(sent.from)) {
      giveBack.current(draft);
      setProblem(why);
      inputRef.current?.focus();
    } else returned.set(sent.threadId ?? NEW_CHAT, { draft, problem: why });
  };

  /** Read the chat after the server confirmed a change. The change stands when this fails, so it must
   * not look refused; following the reply reads the chat again. */
  const loadAfter = async (id: string) => {
    await load(id).catch(() => {
      void queryClient.invalidateQueries({ queryKey: ["chat-thread", id] });
      if (isHere(id) && !live.streaming) live.refresh();
    });
  };

  /** Show a turn this page's request opened, and follow it while its chat stays on screen. */
  const followOpened = async (
    id: string,
    stream: TurnReplyStream,
    controller: AbortController,
  ) => {
    const { opening } = stream;
    const question = opening.userMessage as ChatThreadMessage | undefined;
    const key = { queryKey: ["chat-thread", id] };
    await queryClient.cancelQueries(key);
    // A repeat of a request the server already had: the chat itself says how it stands.
    if (!question && !opening.liveTurn) {
      controller.abort();
      await loadAfter(id);
      return;
    }
    const turn = openedTurn(opening, question?.id ?? "");
    queryClient.setQueryData<ChatThreadDetail>(["chat-thread", id], (previous) => {
      const base = previous ?? {
        id,
        title: "Chat",
        hasMore: false,
        messages: [],
        focus: startedFocus[id] ?? null,
      };
      return {
        ...base,
        messages: question
          ? mergeStoredTurn(base.messages, [question])
          : base.messages,
        activeRun: { id: turn.runId, turnId: turn.turnId },
        liveTurn: turn,
      };
    });
    void syncUsage(
      queryClient,
      opening.quota as Parameters<typeof syncUsage>[1],
    );
    refreshList();
    announceTurnChange(id);
    if (isHere(id) && place.current.active)
      void live.attach(id, stream, turn, controller);
    else controller.abort();
  };

  /** Read a reply that lives in its own request, then show the chat as the server saved it. */
  const readRequestReply = async (
    id: string,
    response: Response,
    controller: AbortController,
    replaces: boolean,
  ): Promise<{ unsaved: boolean }> => {
    let last: ChatApiStreamSnapshot | undefined;
    try {
      for await (const snapshot of readChatApiResponse(
        response,
        controller.signal,
        imageUrls,
      )) {
        last = snapshot;
        if (isHere(id)) setReply({ threadId: id, snapshot, replaces });
      }
    } finally {
      void syncUsage(queryClient, last?.quota);
      refreshList();
    }
    const done = last?.done ? last : undefined;
    if (done?.persisted === false) {
      if (isHere(id)) setUnsaved(true);
      return { unsaved: true };
    }
    const stored = done?.storedMessages;
    if (stored?.length) {
      await queryClient.cancelQueries({ queryKey: ["chat-thread", id] });
      queryClient.setQueryData<ChatThreadDetail>(
        ["chat-thread", id],
        (previous) => ({
          id,
          title: "Chat",
          hasMore: false,
          ...previous,
          messages: mergeStoredTurn(previous?.messages ?? [], stored),
          ...(done?.plan !== undefined ? { plan: done.plan } : {}),
        }),
      );
    } else await load(id);
    return { unsaved: false };
  };

  const createThread = async (signal: AbortSignal) => {
    const response = await fetch("/api/chat/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal,
    });
    const payload = (await response.json().catch(() => null)) as {
      data?: { id?: string };
    } | null;
    if (!response.ok || !payload?.data?.id)
      throw new TurnRequestError(
        chatRequestFailure(
          payload,
          response.status,
          response.headers.get("Retry-After"),
        ),
      );
    return payload.data.id;
  };

  /** The ids of these files in the chat, each uploaded once however often its message is sent. */
  const uploadAll = (id: string, files: readonly File[], signal: AbortSignal) =>
    mapWithConcurrency([...files], ATTACHMENT_UPLOAD_CONCURRENCY, async (file) => {
      const known = uploads.current.get(file);
      if (known?.threadId === id) return known.id;
      const upload =
        hasWorkspace && needsWorkspaceUpload(file) ? uploadWorkspaceFile : uploadChatFile;
      const { id: fileId } = await upload(file, id, signal);
      uploads.current.set(file, { threadId: id, id: fileId });
      return fileId;
    });

  /** After a lost answer: whether the server has this turn, live or saved. */
  const holdsTurn = (found: ChatThreadDetail | null, turnId: string) =>
    found?.liveTurn?.turnId === turnId ||
    Boolean(found?.messages.some((message) => message.turnId === turnId));

  const focusHere =
    (threadId ? (detail?.focus ?? startedFocus[threadId]) : focusContract) ?? null;
  /** What the next message is sent with, and where Auto begins. */
  const effort = {
    choice: levels[threadId ?? NEW_CHAT] ?? detail?.effort?.choice ?? "auto",
    level:
      detail?.effort?.level ??
      (focusHere && focusHere.title !== null ? "thinking" : "instant"),
  };
  /** The server has a message at this level, so the chat's own choice is this one now, on every page. */
  const keepLevel = (id: string, choice: EffortChoice) => {
    queryClient.setQueryData<ChatThreadDetail>(
      ["chat-thread", id],
      (chat) =>
        chat && {
          ...chat,
          effort: { choice, level: choice === "auto" ? effort.level : choice },
        },
    );
    setLevels(({ [id]: chosen, ...others }) =>
      chosen === undefined || chosen === choice ? others : { ...others, [id]: chosen },
    );
  };

  const send = async (
    question: {
      text: string;
      files: File[];
      saved?: ChatThreadMessage["files"];
      refs?: ChatFileInfo[];
      /** Asks again: the question is in the chat, so a refusal gives no text back. */
      again?: { turnId?: string };
    },
  ) => {
    const from = threadId;
    const { choice: level } = effort;
    const sent: Pending = {
      from,
      threadId: from,
      id: `sending:${crypto.randomUUID()}`,
      text: question.text || "Please read the attached files.",
      files: question.files,
      saved: question.saved,
      refs: question.refs ?? [],
    };
    const draft = { ...sent, text: question.again ? "" : question.text, refs: question.again ? [] : sent.refs };
    if (request.current || isRunning || unsaved) {
      giveBack.current(draft);
      if (!isRunning && request.current)
        setProblem({
          message: "Another message is still being sent. Try again in a moment.",
        });
      return;
    }
    const controller = new AbortController();
    const own: NonNullable<(typeof request)["current"]> = {
      controller,
      threadId: from,
      phase: "preparing",
      stopped: false,
    };
    request.current = own;
    setProblem(null);
    setStopping(false);
    setPending(sent);
    const { signal } = controller;
    let turnId = "";
    let stopSent = false;
    /** The question and its reply are nowhere but here. */
    let keep = false;
    try {
      const focus = focusHere;
      const id = from ?? (await createThread(signal));
      own.threadId = id;
      sent.threadId = id;
      draft.threadId = id;
      if (!from) {
        if (focus) setStartedFocus((all) => ({ ...all, [id]: focus }));
        setLevels(({ [NEW_CHAT]: chosen, ...others }) =>
          chosen === undefined ? others : { ...others, [id]: chosen },
        );
        setPending({ ...sent });
        // An owner who has gone elsewhere meanwhile stays there; the message is still sent.
        if (isHere(null) && place.current.active) {
          // Said here too: the answer may arrive before the page has rendered again.
          place.current.threadId = id;
          onThreadSelected?.(id);
        }
        refreshList();
      }
      const fileIds = await uploadAll(id, question.files, signal);
      const ids = [...(question.saved ?? []).map((file) => file.id), ...fileIds];
      const refs = namesOf(sent.refs);
      const key = JSON.stringify([id, sent.text, ids, level, refs]);
      turnId =
        question.again?.turnId ??
        (uncertain.current?.key === key
          ? uncertain.current.turnId
          : crypto.randomUUID());
      uncertain.current = { key, turnId };
      sent.turnId = turnId;
      setPending({ ...sent });
      own.phase = "sent";
      const opened = await sendTurn(
        {
          threadId: id,
          turnId,
          text: sent.text,
          fileIds: ids,
          focusContractId: focus?.title === null ? null : focus?.contractId,
          level,
          ...refs,
        },
        signal,
      );
      uncertain.current = null;
      if (opened.kind === "turn") {
        const { id: runId } = opened.opening.run;
        await followOpened(id, opened, controller);
        keepLevel(id, level);
        // Stop was pressed before the turn had a name.
        if (own.stopped) {
          stopSent = true;
          void command("stop", runId, id);
        }
      } else {
        own.phase = "reply";
        if (own.stopped || !isHere(id) || !place.current.active)
          controller.abort();
        try {
          ({ unsaved: keep } = await readRequestReply(
            id,
            opened.response,
            controller,
            false,
          ));
        } catch (error) {
          await settleBrokenReply(id, turnId);
          if (!signal.aborted && isHere(id))
            setProblem({
              message:
                error instanceof Error && error.message
                  ? error.message
                  : "The reply was cut off. Send your question again.",
            });
        }
      }
    } catch (error) {
      if (error instanceof TurnRequestError) {
        uncertain.current = null;
        void syncUsage(queryClient, error.failure.quota);
        // Another tab or device started a reply here: show it.
        if (error.failure.status === 409 && sent.threadId)
          void load(sent.threadId).catch(() => {});
        const line =
          error.failure.code === "queued" && sent.threadId && draft.text
            ? { type: "queue" as const, text: draft.text, files: [...(await uploadAll(sent.threadId, question.files, signal))], level, ...namesOf(sent.refs) }
            : null;
        // Another device put a message in line first, so this one goes behind it.
        const why = line ? await changeQueue(sent.threadId!, line) : error.failure;
        if (why) returnDraft(draft, why);
      } else if (own.phase === "preparing") {
        returnDraft(
          draft,
          own.stopped
            ? { message: "The message was not sent." }
            : error instanceof Error && !signal.aborted && error.name === "Error"
              ? { message: error.message }
              : LOST_SEND,
        );
      } else {
        const found = await load(sent.threadId!).catch(() => null);
        if (!holdsTurn(found, turnId)) returnDraft(draft, LOST_SEND);
        else if (own.stopped && found?.liveTurn?.turnId === turnId) {
          // Stop was pressed before the turn had a name, and only this read tells it.
          stopSent = true;
          void command("stop", found.liveTurn.runId, sent.threadId!);
        }
      }
    } finally {
      if (request.current === own) request.current = null;
      if (!stopSent) setStopping(false);
      if (!keep) {
        setPending((now) => (now?.id === sent.id ? null : now));
        setReply((now) => (now?.threadId === sent.threadId ? null : now));
      }
    }
  };

  /** The server saves what a cut-off reply had shown a moment later. */
  const settleBrokenReply = async (id: string, turnId: string | null) => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!place.current.mounted) return;
      const found = await load(id).catch(() => null);
      if (turnId ? holdsTurn(found, turnId) : found) return;
    }
  };

  /** Let an older reply go on: one paused for time, or one waiting for an approval. */
  const resumeReply = async (action: PausedTurnAction) => {
    const id = threadId;
    if (!id || request.current || isRunning) return;
    const paused = detail?.messages.at(-1);
    const controller = new AbortController();
    const own = { controller, threadId: id, phase: "reply" as const, stopped: false };
    request.current = own;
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
    const contracts = contractsToRefresh(paused?.pendingApprovals, action);
    let admitted = false;
    let keep = false;
    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: id,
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
        signal: controller.signal,
      });
      const opened = await openReply(response, controller.signal);
      if (opened.kind !== "reply") throw new Error("Unexpected reply");
      admitted = true;
      setReply({ threadId: id, snapshot: null, replaces: true });
      ({ unsaved: keep } = await readRequestReply(
        id,
        opened.response,
        controller,
        true,
      ));
    } catch (error) {
      if (error instanceof TurnRequestError)
        void syncUsage(queryClient, error.failure.quota);
      if (admitted) await settleBrokenReply(id, null);
      if (!controller.signal.aborted && isHere(id)) {
        const message =
          error instanceof Error && error.message
            ? error.message
            : "Could not continue the reply. Please try again.";
        if (action.kind === "approval")
          setErrorApproval({ approvalId: action.request.approvalId, message });
        else setContinueError(message);
      }
    } finally {
      if (request.current === own) request.current = null;
      if (!keep) setReply((now) => (now?.threadId === id ? null : now));
      setBusyApproval(null);
      setBusyContinue(false);
      // A write can succeed even if the reply about it is cut off.
      if (admitted && contracts.length)
        void invalidateAfterWrite(
          queryClient,
          ["contracts"],
          ...contracts.flatMap((contract) => [
            ["contract", contract],
            ["clarify-decisions", contract],
            ["contract-notes", contract],
          ]),
        );
    }
  };

  /** The next thing that waits for the owner, or the composer when nothing does any more. */
  const focusNextRequest = () => {
    // The card that was answered is still on screen until the page has rendered again.
    setTimeout(() => {
      const next = document.querySelector<HTMLElement>(REQUEST_HEADING);
      if (next) next.focus();
      else inputRef.current?.focus();
    }, 0);
  };
  const review = () => {
    const next = document.querySelector<HTMLElement>(REQUEST_HEADING);
    next?.scrollIntoView({ block: "center" });
    next?.focus({ preventScroll: true });
  };

  /**
   * Send what the owner said to the live reply. When that lets it go on, this request answers with
   * the rest of it. Throws a TurnRequestError when it was refused.
   */
  const say = async (id: string, runId: string, body: TurnCommandBody, refs: ChatFileInfo[] = []) => {
    // An answer that got lost on the way is sent again under the same id.
    const key = JSON.stringify([runId, body]);
    const commandId = commandIds.current.get(key) ?? crypto.randomUUID();
    commandIds.current.set(key, commandId);
    const controller = new AbortController();
    try {
      const result = await sendTurnCommand(runId, body, commandId, controller.signal);
      commandIds.current.delete(key);
      if (result.kind === "turn") await followOpened(id, result, controller);
      else {
        // The reply this page is reading does not say what reached it meanwhile.
        if (body.type === "steer" && result.added && isHere(id))
          live.note({
            type: "steer",
            id: result.added,
            text: body.text,
            state: "received",
            ...(refs.length ? { refs } : {}),
          });
        await loadAfter(id);
        if (isHere(id) && !live.streaming) live.refresh();
      }
      announceTurnChange(id);
    } catch (error) {
      if (error instanceof TurnRequestError && error.failure.status < 500) {
        commandIds.current.delete(key);
        // Answered elsewhere, or the reply has moved on: show how it stands.
        void load(id).then(() => isHere(id) && live.refresh()).catch(() => {});
      }
      throw error;
    }
  };

  /** Answer a question or requests of the live reply, one after another. */
  const respond = async (
    runId: string,
    items: { id: string; approved: boolean; body: TurnCommandBody }[],
  ) => {
    const id = threadId;
    if (!id || ownerRequest?.busy) return;
    for (const { id: item, approved, body } of items) {
      const now = { runId, id: item, approved };
      setRequest({ ...now, busy: true });
      try {
        await say(id, runId, body);
        setRequest(null);
      } catch (error) {
        if (isHere(id))
          setRequest({
            ...now,
            busy: false,
            error:
              error instanceof TurnRequestError
                ? error.failure.message
                : "SignLoop could not be reached. Your answer was not confirmed, so try again.",
          });
        return;
      }
    }
    if (isHere(id)) focusNextRequest();
  };

  /** Change the chat's queue. When nothing is at work the next message is answered in this request. */
  const changeQueue = async (
    id: string,
    body: QueueCommandBody,
  ): Promise<ComposerProblem | null> => {
    const key = JSON.stringify([id, body]);
    const commandId = commandIds.current.get(key) ?? crypto.randomUUID();
    commandIds.current.set(key, commandId);
    const controller = new AbortController();
    try {
      const result = await sendQueueCommand(id, body, commandId, controller.signal);
      commandIds.current.delete(key);
      if (result.kind === "turn") await followOpened(id, result, controller);
      else await loadAfter(id);
      announceTurnChange(id);
      return null;
    } catch (error) {
      void load(id).catch(() => {});
      if (!(error instanceof TurnRequestError))
        return { message: "SignLoop could not be reached. Try again." };
      commandIds.current.delete(key);
      return error.failure;
    }
  };

  /** Take the composer's message for the reply at work, or for the line behind it. */
  const add = async (mode: AddMode) => {
    const turn = shown?.turn;
    const id = threadId;
    if (!id || !turn || adding.current) return;
    const { composer } = runtime.thread;
    const { text: typed, attachments } = composer.getState();
    const text = typed.trim();
    const files = attachments.flatMap(({ file }) => (file ? [file] : []));
    if (!text) return;
    if (text.length > MAX_ADDED_CHARACTERS) {
      setProblem({
        message: "This message is too long to add now. Send it once the reply has ended.",
      });
      return;
    }
    adding.current = true;
    setProblem(null);
    composer.setText("");
    // Only a message of its own can take files, so they stay for the next one.
    if (mode === "queue") void composer.clearAttachments();
    // An answer is not about a file, so the versions stay for the next message.
    const refs = mode === "queue" || mode === "steer" ? takeNamed() : [];
    const question = openQuestion(turn);
    try {
      if (mode === "queue") {
        const uploaded = await uploadAll(id, files, new AbortController().signal);
        const why = await changeQueue(id, {
          type: "queue",
          text,
          files: uploaded,
          level: effort.choice,
          ...namesOf(refs),
        });
        if (why) returnDraft({ from: id, threadId: id, text, files, refs }, why);
        return;
      }
      const body: TurnCommandBody =
        mode === "answer" && question
          ? { type: "answer", questionId: question.id, text }
          : mode === "plan" && planChange
            ? { type: "change_plan", operationId: planChange, text }
            : { type: "steer", text, ...namesOf(refs) };
      await say(id, turn.runId, body, refs);
      setPlanChange(null);
    } catch (error) {
      returnDraft(
        { from: id, threadId: id, text, files: mode === "queue" ? files : [], refs },
        error instanceof TurnRequestError
          ? error.failure
          : {
              message:
                error instanceof Error && error.name === "Error"
                  ? error.message
                  : LOST_SEND.message,
            },
      );
    } finally {
      adding.current = false;
    }
  };

  /** Give a turn a command. One that was not answered keeps its id, so a second try is the same. */
  const command = async (
    type: "stop" | NonNullable<TurnActions["busy"]>,
    runId: string,
    id: string,
    offerId = "",
  ) => {
    const key = `${type}:${runId}`;
    // A double click is one command, also when the first is answered before the button is gone.
    if (Date.now() - (commandedAt.current.get(key) ?? 0) < DOUBLE_CLICK_MS) return;
    commandedAt.current.set(key, Date.now());
    const commandId = commandIds.current.get(key) ?? crypto.randomUUID();
    commandIds.current.set(key, commandId);
    const controller = new AbortController();
    const timeout =
      type === "stop"
        ? setTimeout(() => controller.abort(), 15_000)
        : undefined;
    if (type === "stop") setStopping(true);
    else {
      setBusyAction(type);
      setActionFailure(null);
    }
    const failed = (message: string) => {
      if (!isHere(id)) return;
      if (type === "stop") setProblem({ message });
      else setActionFailure({ runId, message });
    };
    try {
      const result = await sendTurnCommand(
        runId,
        type === "accept_effort" || type === "decline_effort"
          ? { type, offerId }
          : { type },
        commandId,
        controller.signal,
      );
      commandIds.current.delete(key);
      if (result.kind === "turn") await followOpened(id, result, controller);
      else {
        await loadAfter(id);
        if (isHere(id)) live.refresh();
        announceTurnChange(id);
      }
    } catch (error) {
      if (error instanceof TurnRequestError && error.failure.status < 500) {
        commandIds.current.delete(key);
        failed(error.failure.message);
        void syncUsage(queryClient, error.failure.quota);
      } else
        failed(
          type === "stop"
            ? "SignLoop could not confirm that the reply stopped. Try again."
            : "SignLoop could not be reached. Try again.",
        );
      void load(id).catch(() => {});
    } finally {
      clearTimeout(timeout);
      if (type === "stop") setStopping(false);
      else setBusyAction(null);
    }
  };

  const stop = () => {
    // The button is about to go; the next thing to do is to write.
    inputRef.current?.focus();
    const now = request.current;
    // Another chat's message may still be on its way.
    if (now && now.threadId === threadId) {
      now.stopped = true;
      setStopping(true);
      // Once it is sent only the server can stop it, as soon as the turn has a name.
      if (now.phase !== "sent") now.controller.abort();
      return;
    }
    if (shown) void command("stop", shown.turn.runId, shown.threadId);
  };

  /** Ask a question again: the same turn if it was never finished, else a new one. */
  const retry = async (parentId: string | null) => {
    const index = savedMessages?.findIndex(({ id }) => id === parentId) ?? -1;
    const question = savedMessages?.[index];
    if (question?.role !== "user") return;
    const answer = savedMessages?.[index + 1];
    await send({
      text: question.content,
      files: [],
      saved: question.files,
      refs: question.refs,
      again:
        question.turnId && !answer?.turn ? { turnId: question.turnId } : {},
    });
  };

  const runtime = useExternalStoreRuntime<ThreadMessageLike>({
    messages,
    convertMessage: asIs,
    isRunning,
    onNew: async (message) => {
      await send({
        text: textOf(message),
        files: (message.attachments ?? []).flatMap(({ file }) =>
          file ? [file] : [],
        ),
        refs: takeNamed(),
      });
    },
    onReload: async (parentId) => retry(parentId),
    adapters: { attachments: attachmentAdapter },
  });
  useLayoutEffect(() => {
    giveBack.current = ({ text, files, refs = [] }) => {
      if (refs.length) nameFiles(refs);
      const { composer } = runtime.thread;
      const typed = composer.getState().text;
      if (text)
        composer.setText(typed.trim() ? `${text}\n\n${typed}` : text);
      for (const file of files) void composer.addAttachment(file).catch(() => {});
    };
  }, [nameFiles, runtime]);

  // The next message in line starts by itself where there is background work. Without it, the page
  // that saw the reply end sends it.
  const queue = detail?.queue;
  const head = queue?.[0];
  const idle = !shown && !pendingHere && !replyHere;
  const look = useRef<(id: string) => Promise<void>>(async () => {});
  useLayoutEffect(() => {
    look.current = async (id) => {
      if (looking.current === id) return;
      looking.current = id;
      try {
        for (let tries = 0; tries < NEXT_LOOKS && isHere(id); tries += 1) {
          await new Promise((resolve) => setTimeout(resolve, NEXT_LOOK_MS));
          if (!isHere(id)) return;
          const now = await load(id).catch(() => null);
          const first = now?.queue?.[0];
          if (!now || now.liveTurn || !first) return;
          const due = first.retryAt && Date.parse(first.retryAt) <= Date.now();
          if ((first.blocked === "handoff_off" && ended.current.has(id)) || due) {
            await changeQueue(id, { type: "queue_send_now", itemId: first.id });
            return;
          }
          if (first.blocked) return;
        }
      } finally {
        looking.current = null;
      }
    };
  });
  const headId = head?.id;
  const waitsByItself = head && (!head.blocked || head.blocked === "handoff_off");
  const headRetry = head?.retryAt;
  useEffect(() => {
    if (!threadId || !active || !idle || !headId) return;
    if (waitsByItself) {
      void look.current(threadId);
      return;
    }
    if (!headRetry) return;
    const wait = Math.max(0, Date.parse(headRetry) - Date.now()) + 2_000;
    // A timer longer than this would fire at once.
    const timer = setTimeout(() => void look.current(threadId), Math.min(wait, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [active, headId, headRetry, idle, threadId, waitsByItself]);

  const isHydrating =
    Boolean(threadId) && thread.isLoading && !pendingHere && !detail;
  const isUnavailable =
    Boolean(threadId) && thread.isLoadingError && !pendingHere;

  const sendCarried = useRef(send);
  useLayoutEffect(() => {
    sendCarried.current = send;
  });
  // What the composer starts with: the other panel's draft, a draft copied from a temporary chat, or
  // the one a contract's page asked for. None is sent by itself.
  const seeded = useRef<Set<string>>(new Set());
  const seed = useCallback((key: string, put: () => void) => {
    // Deferred past Strict Mode's replay of effects.
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || seeded.current.has(key)) return;
      seeded.current.add(key);
      put();
    });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    const { question } = carried;
    if (!question) return;
    return seed("question", () => {
      for (const { file, id } of question.files)
        if (id) uploads.current.set(file, { threadId: question.threadId, id });
      void sendCarried
        .current({ text: question.text, files: question.files.map(({ file }) => file) })
        .finally(() => setOwesQuestion(false));
    });
  }, [carried, seed]);
  useEffect(() => {
    if (!carried.text && !carried.files.length) return;
    return seed("carried", () => giveBack.current(carried));
  }, [carried, seed]);
  const copiedText = copiedDraft?.text;
  const awaitsHistory = Boolean(copiedText && threadId && !detail);
  useEffect(() => {
    if (!copiedText || !privacyAcknowledged || awaitsHistory) return;
    return seed(`copied:${copiedText}`, () => {
      if (!runtime.thread.composer.getState().text.trim())
        runtime.thread.composer.setText(copiedText);
      if (document.activeElement === document.body) inputRef.current?.focus();
    });
  }, [awaitsHistory, copiedText, privacyAcknowledged, runtime, seed]);
  const newFocus = threadId ? null : focusContract;
  const focusTitle = newFocus?.title;
  const focusId = newFocus?.contractId;
  const focusText =
    typeof focusTitle !== "string"
      ? null
      : focusDraft === undefined
        ? contractChatDraft(focusTitle)
        : focusDraft;
  useEffect(() => {
    if (!focusText || !focusId || !privacyAcknowledged) return;
    return seed(`focus:${focusId}`, () => {
      if (!runtime.thread.composer.getState().text.trim())
        runtime.thread.composer.setText(focusText);
    });
  }, [focusId, focusText, privacyAcknowledged, runtime, seed]);
  // A message this chat refused while its owner was elsewhere.
  useEffect(() => {
    const key = threadId ?? NEW_CHAT;
    const held = returned.get(key);
    if (!held || !active) return;
    returned.delete(key);
    giveBack.current(held.draft);
    setProblem(held.problem);
  }, [active, threadId]);

  // The older panel serves accounts without turns, once no turn is left to show here.
  const leave = Boolean(
    usage &&
      !usage.turns &&
      (!threadId || detail) &&
      !detail?.liveTurn &&
      !pending &&
      !owesQuestion &&
      !reply &&
      !live.shown,
  );
  useLayoutEffect(() => {
    if (!leave) return;
    const { text, attachments } = runtime.thread.composer.getState();
    onLegacy({
      text,
      files: attachments.flatMap(({ file }) => (file ? [file] : [])),
    });
  }, [leave, onLegacy, runtime]);

  const loadOlder = async () => {
    const first = detail?.messages[0];
    if (!first || !threadId || isLoadingOlder) return;
    setIsLoadingOlder(true);
    try {
      const response = await fetch(
        `/api/chat/threads/${threadId}?before=${first.position}`,
      );
      if (!response.ok) throw new Error("Could not load older messages");
      const { data } = (await response.json()) as { data: ChatThreadDetail };
      queryClient.setQueryData<ChatThreadDetail>(
        ["chat-thread", threadId],
        (previous) =>
          previous && previous.messages[0]?.id === first.id
            ? {
                ...previous,
                hasMore: data.hasMore,
                messages: [...data.messages, ...previous.messages],
              }
            : previous,
      );
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not load older messages",
      );
    } finally {
      setIsLoadingOlder(false);
    }
  };

  const editQueue = async (item: QueuedMessage, body: QueueCommandBody) => {
    if (!threadId || queueBusy) return false;
    setQueueBusy(item.id);
    const why = await changeQueue(threadId, body);
    setQueueBusy(null);
    if (isHere(threadId)) setProblem(why);
    return !why;
  };
  const queueActions = {
    update: (item: QueuedMessage, text: string) =>
      editQueue(item, { type: "queue_update", itemId: item.id, text }),
    remove: (item: QueuedMessage) => {
      inputRef.current?.focus();
      void editQueue(item, { type: "queue_delete", itemId: item.id });
    },
    sendNow: (item: QueuedMessage) => {
      inputRef.current?.focus();
      void editQueue(item, { type: "queue_send_now", itemId: item.id });
    },
  };

  const last = savedMessages?.at(-1);
  const messagesRef = useRef<HTMLDivElement>(null);
  useSeen({
    threadId,
    messages: messagesRef,
    // A reply that waits for its owner is seen with each thing it asks, and one that ended once.
    runId: shown
      ? shown.turn.status === "needs_input"
        ? shown.turn.runId
        : null
      : (last?.turn?.runId ?? null),
    requests: shown ? openRequestIds(shown.turn).join() : null,
    onScreen: active && onScreen && !isHydrating,
  });
  // A notification names the reply it is about, which need not be the newest any more.
  const wanted = useRef(focusReplyId);
  const loaded = Boolean(detail);
  useEffect(() => {
    const reply = wanted.current;
    if (!reply || !loaded) return;
    wanted.current = undefined;
    // After the message list has scrolled to its end.
    const timer = setTimeout(() => {
      const found = document.querySelector(`[data-message-id="${turnMessageId(reply)}"]`);
      if (found && found !== [...document.querySelectorAll("[data-message-id]")].at(-1))
        found.scrollIntoView({ block: "start" });
    }, SCROLL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [loaded]);

  const threadFocus = threadId ? focusHere : null;
  const scopeFocus = threadFocus ?? newFocus;
  // An older background task keeps its own card until it ends.
  const task =
    detail?.activeRun && !detail.liveTurn && !pendingHere && !live.shown
      ? detail.activeRun
      : null;
  const taskEnded = useCallback(async () => {
    if (!threadId || place.current.threadId !== threadId) return false;
    const next = await load(threadId).catch(() => null);
    if (!next || next.activeRun?.id === task?.id) return false;
    onEnded(threadId);
    return true;
  }, [load, onEnded, task?.id, threadId]);

  const disabled =
    !privacyAcknowledged || isHydrating || isUnavailable || unsaved;
  const plan = shown?.turn.plan;
  const steps = plan ? planProgress(plan) : null;
  const asks = shown?.turn.status === "needs_input" ? openRequest(shown.turn) : null;
  const caption = (() => {
    if (isHydrating)
      return "Conversation history is loading. Sending is disabled until it finishes.";
    if (live.connection) return live.connection;
    if (asks === "approval")
      return "A new message withdraws these requests. The reply goes on once each has an answer.";
    if (asks) return "This reply goes on as soon as you answer.";
    if (shown?.turn.status === "waiting")
      return needsContinue(shown.turn)
        ? "This reply waits for you to continue or stop it."
        : "This reply goes on by itself, also if you leave. You can stop it.";
    if (shown)
      return (
        (steps
          ? `Step ${Math.min(steps.done + 1, steps.total)} of ${steps.total} · `
          : "") + "SignLoop keeps working if you leave this chat."
      );
    if (usage?.turns?.paused)
      return "Long work is paused today. SignLoop can still answer.";
    return "AI may produce inaccurate information about laws or guidelines. Keep original records.";
  })();

  const approvalContext: ChatApprovalContextValue = {
    canResolve:
      !task && !shown && Boolean(threadId && user) && !unsaved && privacyAcknowledged,
    busyApproval,
    errorApproval,
    decide: (item, approved) =>
      void resumeReply({ kind: "approval", request: item, approved }),
    busyContinue,
    continueError,
    continueTurn: () => void resumeReply({ kind: "continue" }),
    // Every new reply can already go on by itself, so older ones only continue here.
    escalation: null,
    moved: Boolean(
      task &&
        savedMessages?.at(-1)?.role === "assistant" &&
        savedMessages.at(-2)?.turnId === task.turnId,
    ),
  };
  const turnActions: TurnActions = {
    busy: busyAction,
    failure: actionFailure,
    run: (runId, type) => {
      if (threadId) void command(type, runId, threadId);
    },
    offer: (runId, offerId, accepted) => {
      if (!threadId) return;
      // The card is about to go; the next thing to do is to write.
      inputRef.current?.focus();
      void command(accepted ? "accept_effort" : "decline_effort", runId, threadId, offerId);
    },
    request: ownerRequest,
    answer: (runId, questionId, text) =>
      void respond(runId, [
        { id: questionId, approved: true, body: { type: "answer", questionId, text } },
      ]),
    decide: (runId, approvals, approved) =>
      void respond(
        runId,
        approvals.map(({ operationId, kind }) => ({
          id: operationId,
          approved,
          body:
            kind === "plan"
              ? { type: "start_plan" as const, operationId }
              : { type: "approval" as const, operationId, approved },
        })),
      ),
    stopCell: (runId, callId) => {
      // The cell's own end says that it worked. A cell that has just ended needs no word.
      void sendTurnCommand(
        runId,
        { type: "interrupt_cell", callId },
        crypto.randomUUID(),
        AbortSignal.timeout(15_000),
      ).catch(() => {});
    },
    changePlan: () => {
      const plan = shown?.turn.approvals.find(({ kind }) => kind === "plan");
      if (!plan) return;
      setPlanChange(plan.operationId);
      inputRef.current?.focus();
    },
  };
  const addMode: AddMode | null = !shown
    ? null
    : asks === "question"
      ? "answer"
      : asks === "plan" && planChange
        ? "plan"
        : usage?.turns?.followUp === "queue"
          ? "queue"
          : "steer";

  return (
    <Card className="relative isolate flex h-full min-h-0 w-full flex-col overflow-hidden rounded-none border-0 bg-transparent">
      <CardContent className="flex h-full min-h-0 flex-1 flex-col p-0 sm:p-0">
        <AssistantRuntimeProvider runtime={runtime}>
          <ChatApprovalContext.Provider value={approvalContext}>
            <TurnActionsContext.Provider value={turnActions}>
            <ChatDisplaysContext.Provider value={displays}>
            <ChatVisualsContext.Provider value={visuals}>
            <ArtifactsContext.Provider value={artifacts}>
              {detail?.hasMore && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isLoadingOlder}
                  onClick={() => void loadOlder()}
                >
                  {isLoadingOlder ? "Loading…" : "Load older messages"}
                </Button>
              )}
              <div className="flex min-h-0 flex-1">
              <ThreadPrimitive.Root className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden has-[[data-chat-intro]]:overflow-y-auto has-[[data-chat-intro]]:before:my-auto has-[[data-chat-intro]]:after:my-auto has-[[data-chat-intro]]:after:pb-8">
                <TurnAnnouncer
                  threadId={threadId}
                  view={view}
                  reply={replyHere?.snapshot ?? null}
                  last={savedMessages?.at(-1)}
                />
                <ChatViewport>
                  {isHydrating ? (
                    <ThreadLoading />
                  ) : isUnavailable ? (
                    <ThreadUnavailable
                      error={thread.error}
                      retry={() => void thread.refetch()}
                    />
                  ) : (
                    <>
                      {!task && !messages.length && (
                        <ChatIntro
                          focused={Boolean(scopeFocus)}
                          signedIn={Boolean(user)}
                        />
                      )}
                      <div ref={messagesRef} className="mx-auto w-full max-w-3xl">
                        <ThreadPrimitive.Messages
                          components={{ Message: ChatMessage }}
                        />
                      </div>
                    </>
                  )}
                </ChatViewport>
                {task && threadId ? (
                  <div className="flex min-h-0 shrink-0 flex-col px-4 pb-4 sm:px-6">
                    {scopeFocus && <ChatScopeLine focus={scopeFocus} started />}
                    <ChatTaskCard
                      key={task.id}
                      id={task.id}
                      threadId={threadId}
                      onEnd={taskEnded}
                      onQuotaChange={() => void syncUsage(queryClient)}
                      canQueue={Boolean(usage?.tasks) && usage?.account.remaining !== 0}
                    />
                  </div>
                ) : (
                  <TurnComposer
                    inputRef={inputRef}
                    accept={attachmentAdapter.accept}
                    disabled={disabled}
                    canSend={usage?.account.remaining !== 0}
                    running={isRunning}
                    adding={addMode}
                    onAdd={(mode) => void add(mode)}
                    review={
                      asks
                        ? {
                            text: REVIEW_TEXT[asks],
                            open: review,
                          }
                        : null
                    }
                    queue={
                      queue?.length ? (
                        <ChatQueue
                          queue={queue}
                          live={Boolean(shown)}
                          actions={{
                            busy: queueBusy,
                            ...queueActions,
                          }}
                        />
                      ) : null
                    }
                    effort={
                      <EffortSelect
                        choice={effort.choice}
                        level={effort.level}
                        disabled={disabled}
                        onChange={(choice) =>
                          setLevels((all) => ({ ...all, [threadId ?? NEW_CHAT]: choice }))
                        }
                      />
                    }
                    refs={
                      namedHere?.length ? (
                        <RefChips
                          refs={namedHere}
                          disabled={disabled}
                          remove={(id) => {
                            setNamed((all) => ({ ...all, [here]: (all[here] ?? []).filter((file) => file.id !== id) }));
                            inputRef.current?.focus();
                          }}
                        />
                      ) : null
                    }
                    addSaved={hasFiles && threadId ? () => setChoosing(true) : null}
                    stopping={stopping}
                    onStop={stop}
                    problem={problem}
                    unsaved={
                      unsaved
                        ? async () => {
                            await load(threadId!);
                            setPending(null);
                            setReply(null);
                            setUnsaved(false);
                          }
                        : null
                    }
                    scope={
                      scopeFocus && !isHydrating && !isUnavailable ? (
                        <ChatScopeLine
                          focus={scopeFocus}
                          started={Boolean(threadFocus)}
                        />
                      ) : null
                    }
                    plan={isRunning || isHydrating ? null : (detail?.plan ?? null)}
                    placeholder={
                      isHydrating
                        ? "Loading conversation..."
                        : isUnavailable
                          ? "Conversation unavailable"
                          : addMode === "answer"
                            ? "Answer SignLoop’s question…"
                            : addMode === "plan"
                              ? "What should change in the plan?"
                              : addMode
                                ? "Add to this reply or line up the next message…"
                                : "Ask SignLoop or paste contract text…"
                    }
                    caption={caption}
                    usageNote={composerUsageNote(usage?.account)}
                  />
                )}
                {!task &&
                  !scopeFocus &&
                  !isHydrating &&
                  !isUnavailable &&
                  !messages.length && (
                    <ChatStarters
                      disabled={disabled}
                      pick={(question) => {
                        const { composer } = runtime.thread;
                        const draft = composer.getState().text;
                        composer.setText(
                          draft.trim() ? `${draft}\n\n${question}` : `${question}\n\n`,
                        );
                        inputRef.current?.focus();
                      }}
                    />
                  )}
              </ThreadPrimitive.Root>
              {previewed ? (
                <ChatArtifactPreview file={previewed.file} onClose={closePreview} />
              ) : null}
              </div>
              {choosing && threadId ? (
                <FileVersionsDialog
                  title="Files of this chat"
                  description="Choose the version your next message is about."
                  threadId={threadId}
                  onClose={() => {
                    setChoosing(false);
                    inputRef.current?.focus();
                  }}
                  use={{ label: "Add", pick: editFile }}
                />
              ) : null}
            </ArtifactsContext.Provider>
            </ChatVisualsContext.Provider>
            </ChatDisplaysContext.Provider>
            </TurnActionsContext.Provider>
          </ChatApprovalContext.Provider>
        </AssistantRuntimeProvider>
      </CardContent>
    </Card>
  );
}

/** Says each phase of the reply once, and nothing about history or single steps. */
function TurnAnnouncer({
  threadId,
  view,
  reply,
  last,
}: {
  threadId: string | null;
  view: TurnView | null;
  reply: ChatApiStreamSnapshot | null;
  last: ChatThreadMessage | undefined;
}) {
  const followed = useRef(false);
  const [announcement, setAnnouncement] = useState("");
  const phase = view ? turnPhase(view) : null;
  const needs = view ? needsAnnouncement(view) : "";
  const needsPress = !view || needsContinue(view);
  const inRequest = Boolean(reply);
  const lastStatus = last?.role === "assistant" ? last.turn?.status : undefined;
  const lastOffers = Boolean(last?.turn?.effortOffer);
  const lastPaused = Boolean(last?.paused);
  const lastAsks = Boolean(last?.pendingApprovals?.length);
  const lastBroken = last?.interrupted;
  // A new chat gets its id while its first message is on the way; that is not another chat.
  const place = useRef(threadId);
  useEffect(() => {
    const moved = place.current !== threadId && place.current !== null;
    place.current = threadId;
    if (moved) {
      followed.current = false;
      setAnnouncement("");
    }
    if (phase) {
      followed.current = true;
      setAnnouncement(
        phase === "waiting" && !needsPress
          ? AUTO_WAIT_ANNOUNCEMENT
          : phase === "needs_input"
            ? needs
            : PHASE_ANNOUNCEMENTS[phase],
      );
    } else if (inRequest) followed.current = true;
    else if (followed.current) {
      followed.current = false;
      setAnnouncement(
        lastStatus
          ? (PHASE_ANNOUNCEMENTS[
              turnPhase({
                status: lastStatus,
                toolActivity: [],
                answering: true,
              } as unknown as TurnView)
            ] + (lastOffers ? ". SignLoop suggests thinking longer." : ""))
          : lastAsks
            ? "Your approval is needed"
            : lastPaused
              ? PHASE_ANNOUNCEMENTS.waiting
              : lastBroken === "stopped"
                ? PHASE_ANNOUNCEMENTS.stopped
                : lastBroken
                  ? PHASE_ANNOUNCEMENTS.failed
                  : PHASE_ANNOUNCEMENTS.completed,
      );
    }
  }, [inRequest, lastAsks, lastBroken, lastOffers, lastPaused, lastStatus, needs, needsPress, phase, threadId]);
  return (
    <div role="status" aria-live="polite" className="sr-only">
      {announcement}
    </div>
  );
}
