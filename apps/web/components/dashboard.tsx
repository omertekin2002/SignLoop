"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useWorkspaceList } from "@/lib/use-workspace-list";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import { prefetchNavigationDestination } from "@/lib/navigation-prefetch";
import { useNavigationPrefetch } from "@/lib/use-navigation-prefetch";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import {
  Book,
  Boxes,
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CircleDot,
  Clock,
  FileText,
  FlaskConical,
  FolderOpen,
  Loader2,
  LogIn,
  LogOut,
  MessagesSquare,
  PanelLeft,
  PanelLeftClose,
  Plus,
  Settings,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { SignLoopWordmark } from "@/components/brand";
import { ThemeToggle } from "@/components/theme-toggle";
import { useNavigatedInApp } from "@/components/providers";
import {
  apiClient,
  getApiErrorMessage,
  type ApiError,
} from "@/lib/api-client";
import {
  contractAnalysisOptions,
  contractDetailOptions,
  type ChatThreadDetail,
} from "@/lib/workspace-query-options";
import { clarifyBeforeSigning } from "@/lib/analysis-clarify";
import { clarifyItemDraft, contractChatDraft } from "@/lib/clarify-ask";
import {
  dashboardFocusFromSearchParams,
  type DashboardFocus,
} from "@/lib/dashboard-focus";
import { cn, isUuid } from "@/lib/utils";
import {
  fetchSettings,
  getSettingsErrorMessage,
} from "@/lib/settings";
import { Button } from "@/components/ui/button";
import { Collection, CollectionEntry, ViewPicker, type CollectionView } from "@/components/workspace-collection";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { UploadDialog } from "@/components/upload-dialog";
import { NewProjectDialog } from "@/components/new-project-dialog";
import type { SavedDraft } from "@/components/chat-task-choice";
import { ChatPanel } from "@/components/chat-panel";
import { useSignOut } from "@/components/use-sign-out";
import { useThreadActivity } from "@/components/use-thread-activity";
import {
  ChatMatchExcerpt,
  ChatSearchField,
  ChatSearchResults,
  ContractFilterControls,
  ContractSearchField,
  ContractSearchResults,
  ContractMatchExcerpt,
  ProjectSearchField,
  ProjectSearchResults,
  useContractFilters,
  useIsolatedWorkspaceSearch,
  WorkspaceSearchInput,
} from "@/components/contract-search";
import { tendPush } from "@/lib/push-client";
import { useUsage } from "@/lib/usage-client";
import type { ThreadNews } from "@/lib/chat-turns/thread-news";
import type {
  ChatSearchMatch,
  ContractSearchMatch,
} from "@/lib/contract-search";

type DashboardTab = "contracts" | "projects" | "chat";

interface Contract {
  id: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  projectId?: string | null;
  /** Set on search and filter results that live in a project. */
  projectTitle?: string | null;
  /** Where a searched contract matched; absent when the list was not searched. */
  match?: ContractSearchMatch;
}

interface Project {
  id: string;
  title: string;
  description?: string;
  status: string;
  createdAt: string;
  contractCount: number;
  contextDocumentCount: number;
}

interface ChatThreadSummary extends ThreadNews {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
  taskActive?: true;
  /** Where a searched chat matched; absent outside a search. */
  match?: ChatSearchMatch;
}

type SidebarOpenState = Record<DashboardTab, boolean>;

const tabLabels: Record<DashboardTab, string> = {
  contracts: "Contracts",
  projects: "Projects",
  chat: "Chat",
};

const sidebarTabs = {
  contracts: { icon: FileText, toggle: "Toggle contract list" },
  projects: { icon: FolderOpen, toggle: "Toggle project list" },
  chat: { icon: MessagesSquare, toggle: "Toggle chat history" },
};

// Per-tab, per-account memory of the dashboard's view, so returning from a project or contract
// page lands where the user left. Storage can be unavailable (private modes, blocked site data).
const tabStorageKey = (userId: string) => `signloop:dashboard-tab:${userId}`;
const threadStorageKey = (userId: string) => `signloop:dashboard-thread:${userId}`;

function readSession(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSession(key: string, value: string | null) {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    // The view simply isn't remembered.
  }
}

/**
 * After deleting contracts, refresh only the saved chats that may show them: a cached thread whose
 * focus or messages name one of them, one whose focus is not known yet, or one being read. Same
 * cancel-then-invalidate order as `invalidateAfterWrite`, so a read from before the deletion is
 * not kept.
 */
async function invalidateChatThreadsShowing(
  client: QueryClient,
  contractIds: string[],
) {
  const ids = contractIds.map((id) => id.toLowerCase());
  const affected = new Set(
    client
      .getQueryCache()
      .findAll({ queryKey: ["chat-thread"] })
      .filter((query) => {
        // A read in flight may answer with what the deletion just changed.
        if (query.state.fetchStatus === "fetching") return true;
        const data = query.state.data as ChatThreadDetail | undefined;
        if (!data || data.focus === undefined) return true;
        const text = JSON.stringify(data).toLowerCase();
        return ids.some((id) => text.includes(id));
      }),
  );
  if (!affected.size) return;
  const predicate = (query: Query) => affected.has(query);
  await client.cancelQueries({ predicate });
  await client.invalidateQueries({ predicate });
}

type ModelSelectorProps = {
  activeModel: string;
  availableModels: string[];
  fallbackModels: string[];
  disabled: boolean;
  refreshing: boolean;
  failed: boolean;
  onOpen: () => Promise<boolean>;
  onSelect: (model: string) => void;
};

// A way into the public /sample page, kept secondary so the view's filled primary stays the only one.
function SampleContractLink({ label }: { label: string }) {
  return (
    <Button asChild variant="outline">
      <Link href="/sample">
        <FlaskConical className="mr-2 h-4 w-4" aria-hidden="true" />
        {label}
      </Link>
    </Button>
  );
}

function SampleContractNote() {
  return (
    <p className="mt-3 text-sm text-muted-foreground">
      The sample is a fictional agreement and its analysis: no upload or account
      needed.
    </p>
  );
}

function ModelSelector({
  activeModel,
  availableModels,
  fallbackModels,
  disabled,
  refreshing,
  failed,
  onOpen,
  onSelect,
}: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const hasModels = availableModels.length > 0 || fallbackModels.length > 0;

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) void onOpen();
  };

  const renderModelItem = (model: string) => (
    <DropdownMenuItem
      key={model}
      onSelect={() => onSelect(model)}
      aria-current={activeModel === model ? "true" : undefined}
      disabled={disabled}
      className="justify-between aria-[current]:bg-muted aria-[current]:focus:bg-accent"
    >
      <span className="min-w-0 [overflow-wrap:anywhere]">{model}</span>
      {activeModel === model ? (
        <Check className="text-primary-text" aria-hidden />
      ) : null}
    </DropdownMenuItem>
  );

  return (
    <DropdownMenu modal={false} open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className={cn(
            "group flex h-9 min-w-0 items-center gap-2 rounded-button px-2 text-[14px] font-medium transition-colors hover:bg-accent data-[state=open]:bg-accent sm:px-3",
            disabled && "cursor-default opacity-80 hover:bg-transparent",
          )}
        >
          <Boxes aria-hidden className="hidden size-4 shrink-0 text-muted-foreground sm:block" />
          <span className="max-w-28 truncate sm:max-w-[200px]">
            {activeModel}
          </span>
          {refreshing ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground/50" />
          ) : (
            <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel>Analysis and chat model</DropdownMenuLabel>
        {refreshing ? (
          <p role="status" className="px-3 py-2 text-sm text-muted-foreground">
            {hasModels ? "Refreshing models…" : "Loading models…"}
          </p>
        ) : null}
        {hasModels ? (
          <>
            {availableModels.map(renderModelItem)}
            {fallbackModels.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>OpenRouter</DropdownMenuLabel>
              </>
            ) : null}
            {fallbackModels.map(renderModelItem)}
          </>
        ) : !refreshing ? (
          <p role="status" className="px-3 py-2 text-sm text-muted-foreground">
            {failed
              ? "Couldn’t load models. Reopen to retry."
              : "No models available."}
          </p>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** How a chat's newest reply stands, in place of its message count. */
function ThreadState({ news, children }: { news: ThreadNews; children: ReactNode }) {
  if (news.activity === "working")
    return (
      <span className="inline-flex items-center gap-1.5">
        <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
        Working
      </span>
    );
  if (news.activity === "needs_you")
    return (
      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
        <CircleDot className="size-3 text-highlight" aria-hidden />
        Needs you
      </span>
    );
  if (news.activity === "failed")
    return (
      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
        <CircleAlert className="size-3 text-destructive" aria-hidden />
        Couldn’t finish
      </span>
    );
  return news.unread ? (
    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
      <span className="size-2 rounded-full bg-primary-text" aria-hidden />
      New reply
    </span>
  ) : (
    children
  );
}

type DashboardProps = {
  startTemporary?: boolean;
  initialTemporaryPrompt?: string;
  /** Open this saved chat (from a contract page's list of its chats). */
  focusThreadId?: string;
  /** With `focusThreadId`: the reply to bring into view (from a notification). */
  focusReplyId?: string;
  /** Open a new saved chat about this contract (from its page's "Ask about this contract"). */
  focusContractId?: string;
  /**
   * With `focusContractId`: draft the chat's question from one "Before you sign" item, named by the
   * analysis's id and the item's key (from the item's Ask link).
   */
  focusAsk?: DashboardFocus["focusAsk"];
};

const Dashboard = ({
  startTemporary = false,
  initialTemporaryPrompt,
  focusThreadId: initialFocusThreadId,
  focusReplyId,
  focusContractId: requestedFocusContractId,
  focusAsk: initialFocusAsk,
}: DashboardProps) => {
  // A saved thread wins over starting a new chat about a contract.
  const initialFocusContractId = initialFocusThreadId
    ? undefined
    : requestedFocusContractId;
  const { user, loading } = useAuth();
  const signOut = useSignOut();
  const isLoaded = !loading;
  const isSignedIn = !!user;
  const queryClient = useQueryClient();
  const router = useRouter();
  const canUseSavedWorkspace = isLoaded && isSignedIn;
  const navigationIntent = useNavigationPrefetch();
  const [contractToDelete, setContractToDelete] = useState<Contract | null>(
    null,
  );
  const [chatThreadToDelete, setChatThreadToDelete] =
    useState<ChatThreadSummary | null>(null);
  const [activeTab, setActiveTab] = useState<DashboardTab>("chat");
  const [view, setView] = useState<CollectionView>("grid");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const closeMobileSidebar = () => {
    if (window.innerWidth < 768) setSidebarOpen(false);
  };
  // Picking Contracts or Projects closes the full-screen phone sidebar, which unmounts the focused
  // button; move focus to the heading of the view it opened rather than the page body.
  const workspaceHeading = useRef<HTMLHeadingElement>(null);
  const focusHeadingOnClose = useRef(false);
  useEffect(() => {
    if (sidebarOpen || !focusHeadingOnClose.current) return;
    focusHeadingOnClose.current = false;
    workspaceHeading.current?.focus();
  }, [sidebarOpen]);
  const [openSections, setOpenSections] = useState<SidebarOpenState>({
    contracts: false,
    projects: false,
    chat: true,
  });
  // A thread named in the URL opens like one picked from the sidebar; a missing or another user's
  // id reaches the chat panel's "Couldn't load this conversation" state.
  const [selectedChatThreadId, setSelectedChatThreadId] = useState<
    string | null
  >(initialFocusThreadId ?? null);
  // The contract a new saved chat will be about, until the user leaves that new chat.
  const [focusContractId, setFocusContractId] = useState(
    initialFocusContractId ?? null,
  );
  const [deletedFocusContractId, setDeletedFocusContractId] = useState<
    string | null
  >(null);
  // A focused new chat starts selected, so the newest thread is not opened in its place.
  const [isNewSavedChatSelected, setIsNewSavedChatSelected] = useState(
    Boolean(initialFocusContractId),
  );
  const [savedChatKey, setSavedChatKey] = useState(0);
  const [recentlyCreatedChatThreadId, setRecentlyCreatedChatThreadId] =
    useState<string | null>(null);
  const [recentlyDeletedChatThreadId, setRecentlyDeletedChatThreadId] =
    useState<string | null>(null);
  const [isTemporaryChatSelected, setIsTemporaryChatSelected] =
    useState(startTemporary);
  const [temporaryChatKey, setTemporaryChatKey] = useState(0);
  const [copiedDraft, setCopiedDraft] = useState<SavedDraft & { threadId?: string }>();
  const [hasTemporaryContent, setHasTemporaryContent] = useState(false);
  const [confirmNewTemporary, setConfirmNewTemporary] = useState(false);
  const [isRefreshingModels, setIsRefreshingModels] = useState(false);
  const modelRefreshPromiseRef = useRef<Promise<boolean> | null>(null);
  const userId = canUseSavedWorkspace ? (user?.id ?? null) : null;
  const urlChoosesView = Boolean(
    startTemporary || initialFocusThreadId || initialFocusContractId,
  );

  // Return to the tab the user left, but only on an in-app navigation (with auth already known
  // when the dashboard mounts). A page load (reload, a typed or opened URL) starts on Chat even
  // when auth answers before the dashboard mounts, as does a URL that names what to open.
  const navigatedInApp = useNavigatedInApp();
  const restoreTabOnMount = useRef(
    navigatedInApp && canUseSavedWorkspace && !urlChoosesView,
  );
  useLayoutEffect(() => {
    if (!restoreTabOnMount.current || !userId) return;
    restoreTabOnMount.current = false;
    const stored = readSession(tabStorageKey(userId));
    if (stored === "contracts" || stored === "projects") setActiveTab(stored);
  }, [userId]);
  useEffect(() => {
    if (userId) writeSession(tabStorageKey(userId), activeTab);
  }, [activeTab, userId]);

  // The saved chat a visit opens is usually the one the user had open last. Read it alongside
  // the thread list instead of after it; if it was deleted or is not the newest, the read is
  // only cached, and the list's choice opens as before.
  const prefetchedLastThreadFor = useRef<string | null>(null);
  useEffect(() => {
    if (!userId || prefetchedLastThreadFor.current === userId) return;
    prefetchedLastThreadFor.current = userId;
    if (urlChoosesView) return;
    const lastThreadId = readSession(threadStorageKey(userId));
    if (isUuid(lastThreadId)) {
      void prefetchNavigationDestination(queryClient, {
        kind: "thread",
        id: lastThreadId,
      });
    }
  }, [queryClient, urlChoosesView, userId]);
  useEffect(() => {
    if (userId && selectedChatThreadId)
      writeSession(threadStorageKey(userId), selectedChatThreadId);
  }, [selectedChatThreadId, userId]);

  // Typing re-renders only each search box; the dashboard re-renders when a term settles.
  const contractSearch = useIsolatedWorkspaceSearch();
  const contractFilters = useContractFilters();
  // A search or a filter swaps the standalone list for results across every contract.
  const contractQueryActive =
    Boolean(contractSearch.search) || contractFilters.active;
  const clearContractQuery = () => {
    contractSearch.clear();
    contractFilters.clear();
  };
  // Each tab keeps its own term, so switching tabs never carries a search across.
  const projectSearch = useIsolatedWorkspaceSearch();
  const chatSearch = useIsolatedWorkspaceSearch();
  const contractList = useWorkspaceList<Contract>(
    "contracts",
    "/contracts?standalone=true",
    canUseSavedWorkspace &&
      (activeTab === "contracts" || (sidebarOpen && openSections.contracts)),
  );
  const projectList = useWorkspaceList<Project>(
    "projects",
    "/projects",
    canUseSavedWorkspace &&
      (activeTab === "projects" || (sidebarOpen && openSections.projects)),
  );
  const threadList = useWorkspaceList<ChatThreadSummary>(
    "chat-threads",
    "/chat/threads",
    canUseSavedWorkspace &&
      (!isTemporaryChatSelected || (sidebarOpen && openSections.chat)),
  );
  const {
    data: contracts,
    isLoading: loadingContracts,
    isLoadingError: contractsFailed,
    refetch: refetchContracts,
  } = contractList;
  const {
    data: projects,
    isLoading: loadingProjects,
    isLoadingError: projectsFailed,
    refetch: refetchProjects,
  } = projectList;
  const {
    data: chatThreads,
    isLoading: loadingChatThreads,
    isLoadingError: chatThreadsFailed,
    refetch: refetchChatThreads,
  } = threadList;
  const chatOnScreen =
    activeTab === "chat" && !isTemporaryChatSelected ? selectedChatThreadId : null;
  const hasTurns = Boolean(useUsage(canUseSavedWorkspace).data?.turns);
  const activityOf = useThreadActivity(canUseSavedWorkspace && hasTurns);
  /** What is new about a chat. The one on screen shows its own reply, so only its work is said. */
  const newsOf = (thread: ChatThreadSummary): ThreadNews => {
    const news = activityOf?.(thread.id) ?? thread;
    return thread.id !== chatOnScreen
      ? news
      : news.activity === "failed"
        ? {}
        : { activity: news.activity };
  };
  const chatsWithNews = hasTurns
    ? (chatThreads ?? []).filter((thread) => {
        const { activity, unread } = newsOf(thread);
        return thread.id !== chatOnScreen && (unread || activity === "needs_you");
      }).length
    : 0;
  useEffect(() => {
    if (!chatsWithNews) return;
    const { title } = document;
    document.title = `(${chatsWithNews}) ${title}`;
    return () => {
      document.title = title;
    };
  }, [chatsWithNews]);
  useEffect(() => {
    if (userId) void tendPush(userId);
  }, [userId]);
  const renderLoadMore = (list: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    fetchNextPage: () => Promise<unknown>;
  }) =>
    list.hasNextPage ? (
      <Button
        variant="ghost"
        size="sm"
        disabled={list.isFetchingNextPage}
        onClick={() => void list.fetchNextPage()}
      >
        {list.isFetchingNextPage ? "Loading…" : "Load more"}
      </Button>
    ) : null;

  const {
    data: settingsData,
    isFetching: isFetchingSettings,
    isError: settingsFailed,
  } = useQuery({
    queryKey: ["settings"],
    queryFn: ({ signal }) => fetchSettings({ signal }),
    enabled: canUseSavedWorkspace,
  });

  const refreshAvailableModels = (): Promise<boolean> => {
    if (!canUseSavedWorkspace) return Promise.resolve(false);
    if (modelRefreshPromiseRef.current) {
      return modelRefreshPromiseRef.current;
    }

    setIsRefreshingModels(true);
    const request = queryClient.fetchQuery({
      queryKey: ["settings"],
      queryFn: ({ signal }) => fetchSettings({ signal }),
      staleTime: 0,
    })
      .then(() => true)
      .catch((error: unknown) => {
        toast.error(getApiErrorMessage(error, "Failed to refresh models"));
        return false;
      })
      .finally(() => {
        modelRefreshPromiseRef.current = null;
        setIsRefreshingModels(false);
      });

    modelRefreshPromiseRef.current = request;
    return request;
  };

  const availableModels = settingsData?.availablePrimaryModels || [];
  const fallbackModels = settingsData?.availableFallbackModels || [];
  const activeModel = canUseSavedWorkspace
    ? settingsData?.primaryModel || availableModels[0] || "OpenRouter"
    : "Temporary chat";

  const focusContractDeleted = Boolean(
    focusContractId &&
    deletedFocusContractId?.toLowerCase() === focusContractId.toLowerCase(),
  );
  // Only the contract id came in the URL; the title is read from the user's own contract.
  const focusContractQuery = useQuery({
    ...contractDetailOptions(focusContractId ?? ""),
    enabled:
      canUseSavedWorkspace && Boolean(focusContractId) && !focusContractDeleted,
  });
  // Check local deletion and 404 before cached data: TanStack Query keeps stale `data`
  // alongside `error` when a refetch fails after the contract was deleted.
  const focusContractTitle =
    focusContractDeleted ||
    (focusContractQuery.error as ApiError | null)?.response?.status === 404
      ? null
      : focusContractQuery.data
        ? focusContractQuery.data.title?.trim() || "Untitled contract"
        : undefined;
  // One object per contract and title, so the chat panel sees a new focus only when it changes.
  const focusContract = useMemo(
    () =>
      focusContractId
        ? { contractId: focusContractId, title: focusContractTitle }
        : null,
    [focusContractId, focusContractTitle],
  );

  // An Ask link's item draft, built here from the named stored analysis; the URL held only ids and
  // a key. It applies only while the new chat is still about the linked contract.
  const focusAsk =
    initialFocusAsk && focusContractId === initialFocusContractId
      ? initialFocusAsk
      : null;
  const focusDetail = focusContractDeleted
    ? undefined
    : focusContractQuery.data;
  const askAnalysisId = focusAsk?.analysisId ?? null;
  const listedAskAnalysis = focusDetail?.analyses?.find(
    (analysis) => analysis.id === askAnalysisId,
  );
  const listedAskResult =
    listedAskAnalysis?.resultJson &&
    typeof listedAskAnalysis.resultJson === "object"
      ? listedAskAnalysis.resultJson
      : null;
  // The detail carries only the latest analysis's result; an older one is read on its own, from
  // the user's own contract (an unknown id answers 404 and falls back to the plain draft).
  const askAnalysisQuery = useQuery({
    ...contractAnalysisOptions(focusContractId ?? "", askAnalysisId),
    enabled:
      canUseSavedWorkspace &&
      Boolean(focusDetail && askAnalysisId) &&
      !listedAskResult,
  });
  const askResult =
    listedAskResult ??
    (askAnalysisQuery.data?.resultJson &&
    typeof askAnalysisQuery.data.resultJson === "object"
      ? askAnalysisQuery.data.resultJson
      : null);
  const focusTitle = focusContract?.title;
  const focusDraft = !focusAsk
    ? undefined
    : typeof focusTitle !== "string"
      ? null
      : askResult
        ? clarifyItemDraft(
            focusTitle,
            clarifyBeforeSigning({
              contractId: focusContractId!,
              extractionWarning: focusDetail?.extractionWarning,
              resultJson: askResult,
            }),
            focusAsk.itemKey,
            askResult,
          )
        : !listedAskResult && askAnalysisQuery.isPending
          ? null
          : contractChatDraft(focusTitle);

  // The id has done its job once read; a reload should not start another draft.
  useEffect(() => {
    if (initialFocusContractId || initialFocusThreadId)
      window.history.replaceState(null, "", "/dashboard");
  }, [initialFocusContractId, initialFocusThreadId]);

  const selectSavedChatThread = (threadId: string) => {
    if (threadId !== selectedChatThreadId) setCopiedDraft(undefined);
    closeMobileSidebar();
    setFocusContractId(null);
    setIsTemporaryChatSelected(false);
    setIsNewSavedChatSelected(false);
    setSelectedChatThreadId(threadId);
  };

  // Stable, so the saved chat panel's model adapter is not rebuilt on every dashboard render.
  const onSavedThreadSelected = useCallback((threadId: string | null) => {
    if (!threadId) {
      setSelectedChatThreadId(null);
      return;
    }
    // The chat panel keeps a focused chat's focus with the thread it just created.
    setFocusContractId(null);
    setIsTemporaryChatSelected(false);
    setIsNewSavedChatSelected(false);
    setRecentlyCreatedChatThreadId(threadId);
    setSelectedChatThreadId(threadId);
  }, []);

  const selectTemporaryChat = () => {
    setCopiedDraft(undefined);
    closeMobileSidebar();
    setFocusContractId(null);
    setActiveTab("chat");
    setOpenSections((previous) => ({ ...previous, chat: true }));
    setRecentlyCreatedChatThreadId(null);
    setRecentlyDeletedChatThreadId(null);
    setSelectedChatThreadId(null);
    setIsNewSavedChatSelected(false);
    setIsTemporaryChatSelected(true);
  };

  const resetTemporaryChat = () => {
    selectTemporaryChat();
    setTemporaryChatKey((key) => key + 1);
    setHasTemporaryContent(false);
  };
  const startNewTemporaryChat = () => {
    if (hasTemporaryContent) setConfirmNewTemporary(true);
    else resetTemporaryChat();
  };

  const renderLoginRequired = (resource: "contracts" | "projects") => {
    const isContracts = resource === "contracts";

    return (
      <div className="flex min-h-[360px] w-full flex-col items-center justify-center rounded-card border bg-card px-5 py-10 text-center">
        <p className="app-eyebrow flex items-center gap-2">
          {isContracts ? (
            <FileText className="h-4 w-4" />
          ) : (
            <FolderOpen className="h-4 w-4" />
          )}
          Account required
        </p>
        <h3 className="mt-4 text-heading-xs md:text-subheading">
          Log in to use {isContracts ? "contracts" : "projects"}
        </h3>
        <p className="app-lede mt-4 max-w-md">
          {isContracts
            ? "Sign in to upload and save contracts, or use temporary chat without an account."
            : "Sign in to organize contracts and review them alongside your reference documents."}
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          {/* Auth endpoints set PKCE cookies and redirect across origins; use document navigation. */}
          <Button asChild>
            <a href="/sign-in">
              <LogIn className="mr-2 h-4 w-4" />
              Log in
            </a>
          </Button>
          {isContracts ? <SampleContractLink label="See a sample contract" /> : null}
        </div>
        {isContracts ? <SampleContractNote /> : null}
      </div>
    );
  };

  const renderLoadError = (
    resource: "contracts" | "projects",
    retry: () => void,
  ) => (
    <div
      className="flex min-h-[360px] w-full flex-col items-center justify-center rounded-card border bg-card px-5 py-10 text-center"
      role="alert"
    >
      <p className="text-nav-label font-semibold uppercase text-destructive">
        Load error
      </p>
      <h3 className="mt-4 text-heading-xs md:text-subheading">
        Couldn&apos;t load {resource}
      </h3>
      <p className="app-lede mt-4 max-w-md">
        Check your connection and try again. Your saved data has not been
        changed.
      </p>
      <Button type="button" variant="outline" className="mt-6" onClick={retry}>
        Try again
      </Button>
    </div>
  );

  const updateModelMutation = useMutation({
    mutationFn: async (primaryModel: string) => {
      const response = await apiClient.put("/settings", { primaryModel });
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (error: unknown) => {
      toast.error(getSettingsErrorMessage(error));
      queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
  });

  useEffect(() => {
    if (isTemporaryChatSelected || isNewSavedChatSelected) {
      return;
    }

    const candidateThreads =
      chatThreads?.filter(
        (thread) => thread.id !== recentlyDeletedChatThreadId,
      ) || [];
    const hasSelectedCandidate = selectedChatThreadId
      ? candidateThreads.some((thread) => thread.id === selectedChatThreadId)
      : false;

    if (hasSelectedCandidate) {
      if (selectedChatThreadId === recentlyCreatedChatThreadId) {
        setRecentlyCreatedChatThreadId(null);
      }
      return;
    }

    if (
      selectedChatThreadId &&
      selectedChatThreadId !== recentlyDeletedChatThreadId
    ) {
      // A head-page refresh can omit a valid selected thread. Only an explicit deletion
      // clears it; the detail query handles genuinely missing or inaccessible threads.
      return;
    }

    const fallbackThreadId = candidateThreads[0]?.id ?? null;
    if (selectedChatThreadId !== fallbackThreadId) {
      setSelectedChatThreadId(fallbackThreadId);
    }
  }, [
    chatThreads,
    isNewSavedChatSelected,
    isTemporaryChatSelected,
    recentlyCreatedChatThreadId,
    recentlyDeletedChatThreadId,
    selectedChatThreadId,
  ]);

  const startNewChat = () => {
    setCopiedDraft(undefined);
    closeMobileSidebar();
    if (!canUseSavedWorkspace) {
      startNewTemporaryChat();
      return;
    }

    // No server-side empty thread is needed until the first message is submitted.
    // A new runtime also clears the previous composer's draft, even for repeated clicks.
    setFocusContractId(null);
    setSavedChatKey((key) => key + 1);
    setIsNewSavedChatSelected(true);
    setIsTemporaryChatSelected(false);
    setSelectedChatThreadId(null);
    setRecentlyCreatedChatThreadId(null);
    setRecentlyDeletedChatThreadId(null);
    setActiveTab("chat");
    setOpenSections((previous) => ({ ...previous, chat: true }));
  };

  const deleteChatMutation = useMutation({
    mutationFn: async (threadId: string) => {
      await apiClient.delete(`/chat/threads/${threadId}`);
    },
    onSuccess: (_result, deletedThreadId) => {
      const fallbackThreadId =
        chatThreads?.find((thread) => thread.id !== deletedThreadId)?.id ??
        null;
      setRecentlyDeletedChatThreadId(deletedThreadId);
      if (userId && readSession(threadStorageKey(userId)) === deletedThreadId)
        writeSession(threadStorageKey(userId), null);
      // Not awaited: the selection below moves on at once, and this never rejects.
      void invalidateAfterWrite(queryClient, ["chat-threads"]);
      queryClient.removeQueries({ queryKey: ["chat-thread", deletedThreadId] });
      setSelectedChatThreadId((current) =>
        current === deletedThreadId ? fallbackThreadId : current,
      );
      setChatThreadToDelete(null);
    },
    onError: (error: unknown) => {
      toast.error(getApiErrorMessage(error, "Failed to delete chat"));
      setChatThreadToDelete(null);
    },
  });

  const deleteContractMutation = useMutation({
    mutationFn: async (contract: Contract) => {
      await apiClient.delete(`/contracts/${contract.id}`);
    },
    onSuccess: (_data, contract) => {
      setContractToDelete(null);
      if (
        focusContractId &&
        focusContractId.toLowerCase() === contract.id.toLowerCase()
      ) {
        setDeletedFocusContractId(focusContractId);
      }
      // Search results include contracts in projects, whose page and list counts also change,
      // surviving contracts may link to or compare against the deleted draft, and cached chat
      // threads or an open focused draft may reference it.
      void invalidateAfterWrite(
        queryClient,
        ["contracts"],
        ["contract"],
        ...(contract.projectId
          ? [["project", contract.projectId], ["projects"]]
          : []),
      );
      void invalidateChatThreadsShowing(queryClient, [contract.id]);
      queryClient.removeQueries({ queryKey: ["contract", contract.id] });
    },
    onError: (error: unknown) => {
      toast.error(getApiErrorMessage(error, "Failed to delete contract"));
      setContractToDelete(null);
    },
  });

  const renderProjects = (items: Project[]) => (
    <Collection view={view}>
      {items.map((project) => (
        <CollectionEntry
          key={project.id}
          folder
          view={view}
          href={`/projects/${project.id}`}
          {...navigationIntent({ kind: "project", id: project.id })}
          title={project.title}
          date={project.createdAt}
          details={
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="inline-flex items-center gap-1.5">
                <FileText className="size-3.5" aria-hidden />
                {project.contractCount || 0} contract{project.contractCount !== 1 ? "s" : ""}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Book className="size-3.5" aria-hidden />
                {project.contextDocumentCount || 0} context
              </span>
            </div>
          }
        >
          {project.description && (
            <p className="line-clamp-2 text-[14px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
              {project.description}
            </p>
          )}
        </CollectionEntry>
      ))}
    </Collection>
  );

  const renderContracts = (items: Contract[]) => (
    <Collection view={view}>
      {items.map((contract) => (
        <CollectionEntry
          key={contract.id}
          view={view}
          href={`/contracts/${contract.id}`}
          {...navigationIntent({ kind: "contract", id: contract.id })}
          title={contract.title}
          date={contract.createdAt}
          details={
            <Badge
              variant="secondary"
              className={cn("capitalize", contract.status === "ANALYZED" && "bg-success/10 text-success")}
            >
              <span className="size-1.5 rounded-full bg-current" aria-hidden />
              {(contract.status || "DRAFT").toLowerCase()}
            </Badge>
          }
          action={
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              title="Delete contract"
              aria-label={`Delete ${contract.title}`}
              onClick={() => setContractToDelete(contract)}
            >
              <Trash2 aria-hidden />
            </Button>
          }
        >
          <ContractMatchExcerpt match={contract.match} search={contractSearch.search} />
          {contract.projectTitle && (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <FolderOpen className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate"><span className="sr-only">Project: </span>{contract.projectTitle}</span>
            </div>
          )}
        </CollectionEntry>
      ))}
    </Collection>
  );

  // The request already asks for ?standalone=true, which the server answers with
  // `project_id is null` -- re-filtering here only risked drifting from that predicate.
  const standaloneContracts = contracts ?? [];

  const setSectionOpen = (section: DashboardTab, open: boolean) => {
    setOpenSections((previous) => ({
      ...previous,
      [section]: open,
    }));
  };

  // Selecting a tab opens the view. The separate chevron lets phone users
  // browse a list without dismissing the full-screen sidebar.
  const renderSidebarTab = (tab: DashboardTab) => {
    const { icon: Icon, toggle } = sidebarTabs[tab];
    const active = activeTab === tab;
    return (
      <div className="flex items-center gap-1">
        <div
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1 rounded-nav pr-1",
            active ? "bg-secondary text-foreground" : "text-subtle-foreground",
          )}
        >
          <button
            type="button"
            onClick={() => {
              setActiveTab(tab);
              setSectionOpen(tab, true);
              focusHeadingOnClose.current = tab !== "chat" && window.innerWidth < 768;
              closeMobileSidebar();
            }}
            {...navigationIntent({ kind: "list", list: tab })}
            aria-current={active ? "page" : undefined}
            className="flex flex-1 items-center gap-3 rounded-nav px-3 py-2.5 text-left text-[14px] font-medium transition-colors hover:bg-accent hover:text-foreground"
          >
            <Icon className={cn("size-4", active && "text-primary-text")} aria-hidden />
            {tabLabels[tab]}
          </button>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={toggle}
              className="data-[state=open]:bg-transparent data-[state=open]:hover:bg-accent"
            >
              {openSections[tab] ? <ChevronUp /> : <ChevronDown />}
            </Button>
          </CollapsibleTrigger>
        </div>
        {tab === "chat" && (
          <>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
              onClick={startNewChat}
              title="New chat"
              aria-label="New chat"
            >
              <Plus className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
              onClick={selectTemporaryChat}
              title="Temporary chat"
              aria-label="Temporary chat"
            >
              <Clock className="h-4 w-4" />
            </Button>
          </>
        )}
      </div>
    );
  };

  // One sidebar row, shared by the saved-chat list and its search, which passes its term so a
  // message match shows where it matched.
  const renderChatThread = (thread: ChatThreadSummary, search = "") => (
    <div
      key={thread.id}
      className={cn(
        "group flex items-start justify-between rounded-md px-3 py-2 text-xs transition-colors",
        selectedChatThreadId === thread.id
          ? "bg-accent text-accent-foreground"
          : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      <button
        type="button"
        {...navigationIntent({ kind: "thread", id: thread.id })}
        onClick={() => {
          setActiveTab("chat");
          selectSavedChatThread(thread.id);
        }}
        className="min-w-0 flex-1 text-left"
      >
        <p className="truncate font-medium">{thread.title}</p>
        <p className="mt-0.5 text-caption">
          <ThreadState news={newsOf(thread)}>
            {thread.taskActive ? "Task in progress" : <>{thread.messageCount} msg{thread.messageCount !== 1 ? "s" : ""}</>}
          </ThreadState>
        </p>
        {search ? (
          <ChatMatchExcerpt match={thread.match} search={search} />
        ) : null}
      </button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={cn(
          "size-7 shrink-0 opacity-100 transition-opacity hover:text-destructive [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100",
          selectedChatThreadId === thread.id && "opacity-100",
        )}
        onClick={() => setChatThreadToDelete(thread)}
        disabled={
          deleteChatMutation.isPending &&
          deleteChatMutation.variables === thread.id
        }
        title="Delete chat"
        aria-label="Delete chat"
      >
        {deleteChatMutation.isPending &&
        deleteChatMutation.variables === thread.id ? (
          <Loader2 className="h-3 w-3 animate-spin" />
        ) : (
          <Trash2 className="h-3 w-3 text-muted-foreground hover:text-destructive" />
        )}
      </Button>
    </div>
  );

  return (
    <div
      data-app-page
      className="flex h-dvh w-full overflow-hidden bg-background text-foreground"
    >
      <aside
        aria-hidden={!sidebarOpen}
        className={cn(
          // Contained, so the sidebar's own lists and searches never re-lay out the chat beside it.
          "flex h-dvh shrink-0 flex-col overflow-hidden border-r bg-card md:motion-safe:transition-[width] [contain:layout_paint]",
          sidebarOpen ? "w-full md:w-72" : "w-0 border-r-0",
        )}
      >
        {sidebarOpen ? (
          <>
            <div className="flex h-16 items-center border-b px-3">
              <div className="flex w-full items-center justify-between gap-2">
                <button
                  type="button"
                  className="flex items-center rounded-button px-2 py-1 text-left transition-colors hover:bg-accent"
                  onClick={() => {
                    setActiveTab("chat");
                    closeMobileSidebar();
                    if (!canUseSavedWorkspace) {
                      selectTemporaryChat();
                    }
                  }}
                  aria-label="SignLoop, open chat"
                >
                  <SignLoopWordmark className="text-lg" />
                </button>

                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 text-muted-foreground hover:text-foreground"
                  onClick={() => setSidebarOpen(false)}
                  aria-label="Collapse sidebar"
                >
                  <PanelLeftClose className="h-4 w-4" />
                </Button>
              </div>
            </div>

            <div className="w-full flex-1 overflow-y-auto md:w-72">
              <div className="space-y-1 p-3">
                <Collapsible
                  open={openSections.contracts}
                  onOpenChange={(open) => setSectionOpen("contracts", open)}
                >
                  {renderSidebarTab("contracts")}
                  <CollapsibleContent className="mb-3 ml-5 mt-1 space-y-0.5 border-l pl-2">
                    {!canUseSavedWorkspace ? (
                      <p className="px-3 py-1.5 text-xs text-muted-foreground">
                        Log in to view contracts
                      </p>
                    ) : loadingContracts ? (
                      <p className="px-3 py-1.5 text-xs text-muted-foreground">
                        Loading contracts...
                      </p>
                    ) : contractsFailed ? (
                      <button
                        type="button"
                        className="px-3 py-1.5 text-left text-xs text-destructive hover:underline"
                        onClick={() => void refetchContracts()}
                      >
                        Couldn&apos;t load contracts. Retry
                      </button>
                    ) : standaloneContracts.length === 0 ? (
                      <p className="px-3 py-1.5 text-xs text-muted-foreground">
                        No standalone contracts
                      </p>
                    ) : (
                      standaloneContracts.map((contract) => (
                        <Link
                          key={contract.id}
                          href={`/contracts/${contract.id}`}
                          {...navigationIntent({ kind: "contract", id: contract.id })}
                          className="block rounded-md px-3 py-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          <p className="truncate font-medium">
                            {contract.title}
                          </p>
                          <p className="mt-0.5 text-caption capitalize">
                            {(contract.status || "DRAFT").toLowerCase()}
                          </p>
                        </Link>
                      ))
                    )}
                    {renderLoadMore(contractList)}
                  </CollapsibleContent>
                </Collapsible>

                <Collapsible
                  open={openSections.projects}
                  onOpenChange={(open) => setSectionOpen("projects", open)}
                >
                  {renderSidebarTab("projects")}
                  <CollapsibleContent className="mb-3 ml-5 mt-1 space-y-0.5 border-l pl-2">
                    {!canUseSavedWorkspace ? (
                      <p className="px-3 py-1.5 text-xs text-muted-foreground">
                        Log in to view projects
                      </p>
                    ) : loadingProjects ? (
                      <p className="px-3 py-1.5 text-xs text-muted-foreground">
                        Loading projects...
                      </p>
                    ) : projectsFailed ? (
                      <button
                        type="button"
                        className="px-3 py-1.5 text-left text-xs text-destructive hover:underline"
                        onClick={() => void refetchProjects()}
                      >
                        Couldn&apos;t load projects. Retry
                      </button>
                    ) : !projects || projects.length === 0 ? (
                      <p className="px-3 py-1.5 text-xs text-muted-foreground">
                        No projects yet
                      </p>
                    ) : (
                      projects.map((project) => (
                        <Link
                          key={project.id}
                          href={`/projects/${project.id}`}
                          {...navigationIntent({ kind: "project", id: project.id })}
                          className="block rounded-md px-3 py-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          <p className="truncate font-medium">
                            {project.title}
                          </p>
                          <p className="mt-0.5 text-caption">
                            {project.contractCount || 0} contract
                            {project.contractCount === 1 ? "" : "s"}
                          </p>
                        </Link>
                      ))
                    )}
                    {renderLoadMore(projectList)}
                  </CollapsibleContent>
                </Collapsible>

                <Collapsible
                  open={openSections.chat}
                  onOpenChange={(open) => setSectionOpen("chat", open)}
                >
                  {renderSidebarTab("chat")}
                  <CollapsibleContent className="mb-3 ml-5 mt-1 space-y-0.5 border-l pl-2">
                    <button
                      type="button"
                      onClick={selectTemporaryChat}
                      className={cn(
                        "block w-full rounded-md px-3 py-2 text-left text-xs transition-colors",
                        isTemporaryChatSelected && activeTab === "chat"
                          ? "bg-accent text-accent-foreground"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      <p className="flex items-center gap-1.5 truncate font-medium">
                        <Clock className="h-3 w-3 shrink-0" />
                        <span>Temporary chat</span>
                      </p>
                      <p className="mt-0.5 text-caption">Not saved</p>
                    </button>
                    {canUseSavedWorkspace ? (
                      <WorkspaceSearchInput
                        search={chatSearch}
                        field={ChatSearchField}
                      />
                    ) : null}
                    {!canUseSavedWorkspace ? (
                      <p className="px-3 py-1.5 text-xs text-muted-foreground">
                        Log in to save chats
                      </p>
                    ) : chatSearch.search ? (
                      <ChatSearchResults<ChatThreadSummary>
                        search={chatSearch.search}
                        enabled={canUseSavedWorkspace}
                        onClear={chatSearch.clear}
                        renderThreads={(threads) =>
                          threads.map((thread) =>
                            renderChatThread(thread, chatSearch.search),
                          )
                        }
                        renderLoadError={(retry) => (
                          <button
                            type="button"
                            className="px-3 py-1.5 text-left text-xs text-destructive hover:underline"
                            onClick={retry}
                          >
                            Couldn&apos;t search chats. Retry
                          </button>
                        )}
                      />
                    ) : loadingChatThreads ? (
                      <p className="px-3 py-1.5 text-xs text-muted-foreground">
                        Loading chats...
                      </p>
                    ) : chatThreadsFailed ? (
                      <button
                        type="button"
                        className="px-3 py-1.5 text-left text-xs text-destructive hover:underline"
                        onClick={() => void refetchChatThreads()}
                      >
                        Couldn&apos;t load chats. Retry
                      </button>
                    ) : !chatThreads || chatThreads.length === 0 ? (
                      <p className="px-3 py-1.5 text-xs text-muted-foreground">
                        No chats yet
                      </p>
                    ) : (
                      chatThreads.map((thread) => renderChatThread(thread))
                    )}
                    {chatSearch.search ? null : renderLoadMore(threadList)}
                  </CollapsibleContent>
                </Collapsible>
              </div>
            </div>

            <div className="border-t p-3">
              <div className="space-y-0.5 [&>*]:gap-3 [&>*]:px-3">
                <ThemeToggle />
                {canUseSavedWorkspace ? (
                  <>
                    <Button
                      asChild
                      variant="ghost"
                      className="w-full justify-start text-muted-foreground hover:text-foreground"
                    >
                      <Link href="/settings" aria-label="Settings">
                        <Settings className="mr-3 h-4 w-4" />
                        <span>Settings</span>
                      </Link>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      aria-label="Sign out"
                      className="w-full justify-start text-muted-foreground hover:text-destructive"
                      onClick={() => void signOut()}
                    >
                      <LogOut className="mr-3 h-4 w-4" />
                      <span>Sign out</span>
                    </Button>
                  </>
                ) : (
                  <Button
                    asChild
                    variant="ghost"
                    className="w-full justify-start text-muted-foreground hover:text-foreground"
                  >
                    <a href="/sign-in" aria-label="Log in">
                      <LogIn className="mr-3 h-4 w-4" />
                      <span>Log in</span>
                    </a>
                  </Button>
                )}
              </div>
            </div>
          </>
        ) : null}
      </aside>

      <main
        className={cn(
          "relative flex min-h-0 min-w-0 flex-1 flex-col",
          sidebarOpen && "max-md:hidden",
          activeTab === "chat" ? "overflow-hidden" : "overflow-y-auto",
        )}
      >
        <header className={cn(
          "relative z-20 flex h-16 shrink-0 items-center gap-2 border-b px-3 sm:gap-4 sm:px-5",
          sidebarOpen && activeTab !== "chat" && "hidden",
        )}>
          {!sidebarOpen && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-10 shrink-0 text-subtle-foreground [&_svg]:size-[19px]"
                onClick={() => setSidebarOpen(true)}
                aria-label={
                  chatsWithNews
                    ? `Open sidebar. News in ${chatsWithNews} ${chatsWithNews === 1 ? "chat" : "chats"}`
                    : "Open sidebar"
                }
              >
                <span className="relative">
                  <PanelLeft />
                  {chatsWithNews ? (
                    <span
                      aria-hidden
                      className="absolute -right-1 -top-1 size-2 rounded-full bg-primary-text"
                    />
                  ) : null}
                </span>
              </Button>
              <Link href="/" className="flex items-center">
                <SignLoopWordmark className="text-lg sm:text-xl" compact={canUseSavedWorkspace && activeTab === "chat"} />
              </Link>
              <nav aria-label="Workspace" className="ml-1 hidden items-center gap-1 border-l pl-4 lg:flex">
                {(["chat", "contracts", "projects"] as const).map((tab) => (
                  <Button
                    key={tab}
                    type="button"
                    variant="ghost"
                    aria-current={activeTab === tab ? "page" : undefined}
                    className={cn("h-9 px-3 text-muted-foreground", activeTab === tab && "bg-muted text-foreground")}
                    onClick={() => setActiveTab(tab)}
                    {...navigationIntent({ kind: "list", list: tab })}
                  >
                    {tabLabels[tab]}
                  </Button>
                ))}
              </nav>
            </>
          )}
          <div className="ml-auto flex min-w-0 items-center gap-1 sm:gap-2">
            {activeTab === "chat" && canUseSavedWorkspace && (
              <ModelSelector
                activeModel={activeModel}
                availableModels={availableModels}
                fallbackModels={fallbackModels}
                disabled={
                  !canUseSavedWorkspace ||
                  updateModelMutation.isPending
                }
                refreshing={isRefreshingModels || isFetchingSettings}
                failed={settingsFailed}
                onOpen={refreshAvailableModels}
                onSelect={(model) => {
                  if (!canUseSavedWorkspace) return;
                  updateModelMutation.mutate(model);
                }}
              />
            )}
            {activeTab === "chat" && (
              <>
                {(!sidebarOpen || isTemporaryChatSelected) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="shrink-0 text-subtle-foreground"
                    title={isTemporaryChatSelected ? "New temporary chat" : "New chat"}
                    aria-label={isTemporaryChatSelected ? "New temporary chat" : "New chat"}
                    onClick={isTemporaryChatSelected ? startNewTemporaryChat : startNewChat}
                  >
                    <Plus />
                  </Button>
                )}
                {canUseSavedWorkspace ? (
                  <UploadDialog onUploaded={(id) => router.push(`/contracts/${encodeURIComponent(id)}`)}>
                    <Button variant="outline" aria-label="Upload contract" className="shrink-0 px-3 sm:px-4">
                      <Upload /><span className="hidden sm:inline">Upload contract</span>
                    </Button>
                  </UploadDialog>
                ) : (
                  <Button variant="outline" asChild className="shrink-0 px-4">
                    <a href="/sign-in">Sign in</a>
                  </Button>
                )}
              </>
            )}
            {!sidebarOpen && <div className="hidden shrink-0 sm:block"><ThemeToggle iconOnly /></div>}
          </div>
        </header>

        <div
          className={cn(
            "relative z-10 flex flex-col",
            activeTab === "chat"
              ? "min-h-0 flex-1"
              : "mx-auto w-full max-w-7xl shrink-0 px-4 pb-10 sm:px-6 lg:px-10",
          )}
        >
          {activeTab !== "chat" && (
            <div className="mb-7 flex flex-col gap-5 pt-8 sm:pt-10 lg:flex-row lg:items-center lg:justify-between">
              <div className="min-w-0">
                <p className="app-eyebrow">Workspace</p>
                <h1 ref={workspaceHeading} tabIndex={-1} className="app-title mt-3">
                  {tabLabels[activeTab]}
                </h1>
                {canUseSavedWorkspace && (
                  <p className="mt-2 text-sm text-muted-foreground">
                    {activeTab === "contracts"
                      ? "Browse standalone contracts or search across all projects."
                      : "Keep related agreements and reference documents together."}
                  </p>
                )}
              </div>
              {canUseSavedWorkspace && (
                <div className="flex shrink-0 flex-wrap items-center gap-3 max-lg:justify-between">
                  <ViewPicker view={view} onChange={setView} />
                  {activeTab === "contracts" ? (
                    <UploadDialog>
                      <Button
                        variant={
                          standaloneContracts.length === 0 ? "outline" : "default"
                        }
                      >
                        <Plus className="mr-2 h-4 w-4" />
                        New Contract
                      </Button>
                    </UploadDialog>
                  ) : activeTab === "projects" ? (
                    <NewProjectDialog>
                      <Button variant={!projects?.length ? "outline" : "default"}>
                        <Plus className="mr-2 h-4 w-4" />
                        New Project
                      </Button>
                    </NewProjectDialog>
                  ) : null}
                </div>
              )}
            </div>
          )}

          {activeTab === "contracts" && canUseSavedWorkspace ? (
            <div className="relative mb-5 flex flex-wrap items-end gap-3 border-b pb-5">
              <WorkspaceSearchInput
                search={contractSearch}
                field={ContractSearchField}
                className="mb-0 min-w-0 max-w-none flex-[1_1_20rem]"
              />
              <ContractFilterControls
                filters={contractFilters.filters}
                onStatusChange={contractFilters.setStatus}
                onAddedChange={contractFilters.setAdded}
                onDecisionsChange={contractFilters.setDecisions}
                onClear={contractFilters.clear}
              />
            </div>
          ) : null}

          {activeTab === "contracts" ? (
            !canUseSavedWorkspace ? (
              renderLoginRequired("contracts")
            ) : contractQueryActive ? (
              <ContractSearchResults<Contract>
                search={contractSearch.search}
                filters={contractFilters.filters}
                enabled
                onClear={clearContractQuery}
                renderContracts={renderContracts}
                renderLoadError={(retry) => renderLoadError("contracts", retry)}
              />
            ) : contractsFailed ? (
              renderLoadError("contracts", () => void refetchContracts())
            ) : loadingContracts ? (
              <div className="workspace-grid">
                {[1, 2, 3].map((item) => (
                  <Skeleton key={item} className="h-44 w-full" />
                ))}
              </div>
            ) : standaloneContracts.length === 0 ? (
              <div className="flex min-h-[360px] w-full flex-col items-center justify-center rounded-card border bg-card px-5 py-10 text-center">
                <p className="app-eyebrow flex items-center gap-2">
                  <FileText className="h-4 w-4" />
                  Nothing here yet
                </p>
                <h3 className="mt-4 text-heading-xs md:text-subheading">
                  No contracts found
                </h3>
                <p className="app-lede mt-4 max-w-md">
                  Upload a contract to analyze it, or create a project for
                  context-aware reviews.
                </p>
                <div className="mt-8 flex flex-wrap justify-center gap-3">
                  <UploadDialog>
                    <Button>
                      <Plus className="mr-2 h-4 w-4" />
                      New Contract
                    </Button>
                  </UploadDialog>
                  <NewProjectDialog>
                    <Button variant="outline">
                      <FolderOpen className="mr-2 h-4 w-4" />
                      New Project
                    </Button>
                  </NewProjectDialog>
                  <SampleContractLink label="See a sample contract first" />
                </div>
                <SampleContractNote />
              </div>
            ) : (
              renderContracts(standaloneContracts)
            )
          ) : null}

          {activeTab === "projects" && canUseSavedWorkspace ? (
            <WorkspaceSearchInput
              search={projectSearch}
              field={ProjectSearchField}
            />
          ) : null}

          {activeTab === "projects" ? (
            !canUseSavedWorkspace ? (
              renderLoginRequired("projects")
            ) : projectSearch.search ? (
              <ProjectSearchResults<Project>
                search={projectSearch.search}
                enabled
                onClear={projectSearch.clear}
                renderProjects={renderProjects}
                renderLoadError={(retry) => renderLoadError("projects", retry)}
              />
            ) : projectsFailed ? (
              renderLoadError("projects", () => void refetchProjects())
            ) : loadingProjects ? (
              <div className="workspace-grid">
                {[1, 2, 3].map((item) => (
                  <Skeleton key={item} className="h-44 w-full" />
                ))}
              </div>
            ) : !projects || projects.length === 0 ? (
              <div className="flex min-h-[360px] w-full flex-col items-center justify-center rounded-card border bg-card px-5 py-10 text-center">
                <p className="app-eyebrow flex items-center gap-2">
                  <FolderOpen className="h-4 w-4" />
                  Nothing here yet
                </p>
                <h3 className="mt-4 text-heading-xs md:text-subheading">
                  No projects yet
                </h3>
                <p className="app-lede mt-4 max-w-md">
                  Projects let you analyze contracts with legal context. Upload
                  governing laws or reference documents.
                </p>
                <div className="mt-8">
                  <NewProjectDialog>
                    <Button>
                      <Plus className="mr-2 h-4 w-4" />
                      Create your first project
                    </Button>
                  </NewProjectDialog>
                </div>
              </div>
            ) : (
              renderProjects(projects)
            )
          ) : null}

          <div
            className={cn(
              "min-h-0 flex-1 overflow-hidden h-full flex-col",
              activeTab === "chat" ? "flex" : "hidden",
            )}
          >
            {/* Both panels stay mounted; switching saved/temporary stops the other one's reply.
                Workspace tabs only hide the chat, so a reply keeps streaming while away. */}
            <div className={cn("h-full min-h-0", !isTemporaryChatSelected && "hidden")}>
              <ChatPanel
                temporary
                active={isTemporaryChatSelected}
                temporarySessionKey={temporaryChatKey}
                onContentChange={setHasTemporaryContent}
                onCopyDraft={canUseSavedWorkspace ? (draft) => {
                  startNewChat();
                  setCopiedDraft(draft);
                } : undefined}
                onPromotedThread={canUseSavedWorkspace ? ({ threadId, draft }) => {
                  setCopiedDraft({ ...draft, threadId });
                  onSavedThreadSelected(threadId);
                  setHasTemporaryContent(false);
                  setTemporaryChatKey((current) => current + 1);
                } : undefined}
                initialPrompt={temporaryChatKey === 0 ? initialTemporaryPrompt : undefined}
              />
            </div>
            {canUseSavedWorkspace && (
              <div className={cn("h-full min-h-0", isTemporaryChatSelected && "hidden")}>
                <ChatPanel
                  key={copiedDraft?.threadId === selectedChatThreadId ? selectedChatThreadId : savedChatKey}
                  copiedDraft={
                    isNewSavedChatSelected || copiedDraft?.threadId === selectedChatThreadId
                      ? copiedDraft
                      : undefined
                  }
                  active={!isTemporaryChatSelected}
                  onScreen={activeTab === "chat"}
                  focusReplyId={selectedChatThreadId === initialFocusThreadId ? focusReplyId : undefined}
                  selectedThreadId={selectedChatThreadId}
                  focusContract={focusContract}
                  focusDraft={focusDraft}
                  onThreadSelected={onSavedThreadSelected}
                />
              </div>
            )}
          </div>
        </div>
        {activeTab === "contracts" &&
          !contractQueryActive &&
          renderLoadMore(contractList)}
        {activeTab === "projects" &&
          !projectSearch.search &&
          renderLoadMore(projectList)}
      </main>

      <AlertDialog open={confirmNewTemporary} onOpenChange={setConfirmNewTemporary}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Start a new temporary chat?</AlertDialogTitle>
            <AlertDialogDescription>The current temporary conversation and draft will be discarded.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep conversation</AlertDialogCancel>
            <AlertDialogAction onClick={resetTemporaryChat}>Start new chat</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={!!contractToDelete}
        onOpenChange={(open) => {
          if (!open) setContractToDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete contract?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete{" "}
              <span className="font-medium text-foreground">
                {contractToDelete?.title}
              </span>{" "}
              and all associated analyses, and removes the contract text the
              assistant read in saved chats. Assistant replies that quoted it
              stay until you delete those chats. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteContractMutation.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleteContractMutation.isPending || !contractToDelete}
              onClick={() => {
                if (!contractToDelete) return;
                deleteContractMutation.mutate(contractToDelete);
              }}
            >
              {deleteContractMutation.isPending
                ? "Deleting..."
                : "Delete Contract"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={!!chatThreadToDelete}
        onOpenChange={(open) => {
          if (!open) setChatThreadToDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete chat?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently deletes{" "}
              {chatThreadToDelete?.title || "this chat"} and its complete
              message history. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteChatMutation.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleteChatMutation.isPending || !chatThreadToDelete}
              onClick={() => {
                if (chatThreadToDelete) {
                  deleteChatMutation.mutate(chatThreadToDelete.id);
                }
              }}
            >
              {deleteChatMutation.isPending ? "Deleting..." : "Delete Chat"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

/**
 * The dashboard with what its URL asks to open (`?thread=`, or `?contract=` with an Ask link's
 * `analysis` and `ask`), read on the client so the page can be prerendered. Render it inside a
 * Suspense boundary whose fallback is a plain `<Dashboard />`: the prerendered HTML is that
 * dashboard, and the browser renders this one in its place with the URL already read, before the
 * dashboard's first render. The URL is read once: the dashboard clears it after reading
 * (`history.replaceState`), which Next mirrors into `useSearchParams`.
 */
export function DashboardFromUrl() {
  const searchParams = useSearchParams();
  const [focus] = useState(() =>
    dashboardFocusFromSearchParams({
      thread: searchParams?.get("thread") ?? undefined,
      reply: searchParams?.get("reply") ?? undefined,
      contract: searchParams?.get("contract") ?? undefined,
      analysis: searchParams?.get("analysis") ?? undefined,
      ask: searchParams?.get("ask") ?? undefined,
    }),
  );
  return <Dashboard {...focus} />;
}

export default Dashboard;
