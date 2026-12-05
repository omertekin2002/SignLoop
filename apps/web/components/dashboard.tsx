"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { useWorkspaceList } from "@/lib/use-workspace-list";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import { useNavigationPrefetch } from "@/lib/use-navigation-prefetch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import {
  Book,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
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
} from "lucide-react";
import { toast } from "sonner";
import { ThemeToggle } from "@/components/theme-toggle";
import {
  apiClient,
  getApiErrorMessage,
  type ApiError,
} from "@/lib/api-client";
import {
  contractAnalysisOptions,
  contractDetailOptions,
} from "@/lib/workspace-query-options";
import { clarifyBeforeSigning } from "@/lib/analysis-clarify";
import { clarifyItemDraft, contractChatDraft } from "@/lib/clarify-ask";
import type { DashboardFocus } from "@/lib/dashboard-focus";
import { cn, formatDate } from "@/lib/utils";
import {
  fetchSettings,
  getSettingsErrorMessage,
} from "@/lib/settings";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import { ChatPanel } from "@/components/chat-panel";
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
  useContractSearch,
  useWorkspaceSearch,
} from "@/components/contract-search";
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

interface ChatThreadSummary {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
  /** Where a searched chat matched; absent outside a search. */
  match?: ChatSearchMatch;
}

type SidebarOpenState = Record<DashboardTab, boolean>;

const tabLabels: Record<DashboardTab, string> = {
  contracts: "Contracts",
  projects: "Projects",
  chat: "Chat",
};

type ModelSelectorProps = {
  activeModel: string;
  availableModels: string[];
  fallbackModels: string[];
  disabled: boolean;
  refreshing: boolean;
  failed: boolean;
  onOpen: () => Promise<boolean>;
  onSelect: (model: string) => void;
  showBrand?: boolean;
};

// A way into the public /sample page, kept a hairline pill so the view's filled primary stays the only one.
function SampleContractLink({ label }: { label: string }) {
  return (
    <Button asChild variant="outline">
      <Link href="/sample" prefetch={false}>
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

// Dala logo lockup: a sharp Electric Iris fragment fading to Deep Verdant, then a white wordmark.
// The logo is the one UI element allowed a gradient. Same mark as app/icon.svg (the favicon).
function SignLoopWordmark({ className }: { className?: string }) {
  const gradientId = useId();

  return (
    <span
      className={cn(
        "inline-flex items-center gap-2 font-normal tracking-[-0.01em] text-foreground",
        className,
      )}
    >
      <svg
        viewBox="0 0 20 20"
        aria-hidden="true"
        className="h-[18px] w-[18px] shrink-0"
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
            <stop
              offset="0.35"
              style={{ stopColor: "var(--color-electric-iris)" }}
            />
            <stop
              offset="1"
              style={{ stopColor: "var(--color-deep-verdant)" }}
            />
          </linearGradient>
        </defs>
        <path
          d="M10 1.5 18.5 18.5 10 13.4 1.5 18.5Z"
          fill={`url(#${gradientId})`}
        />
      </svg>
      SignLoop
    </span>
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
  showBrand = false,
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
      onClick={() => onSelect(model)}
      disabled={disabled}
      className="flex items-center justify-between"
    >
      <span className="truncate pr-4">{model}</span>
      {activeModel === model ? (
        <Check className="h-4 w-4 shrink-0 text-primary" />
      ) : null}
    </DropdownMenuItem>
  );

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className={cn(
            "group flex min-w-0 items-center gap-2 rounded-full px-2 py-2 text-[17px] transition-colors hover:bg-accent sm:px-3",
            !showBrand && "text-base",
            disabled && "cursor-default opacity-80 hover:bg-transparent",
          )}
        >
          {showBrand ? <SignLoopWordmark className="hidden sm:inline-flex" /> : null}
          <span className="max-w-[96px] truncate text-sm text-muted-foreground sm:max-w-[180px]">
            {activeModel}
          </span>
          {refreshing ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground/50" />
          ) : (
            <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-muted-foreground" />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="mt-1 w-64">
        {refreshing ? (
          <p role="status" className="px-3 py-2 text-sm text-muted-foreground">
            {hasModels ? "Refreshing models…" : "Loading models…"}
          </p>
        ) : null}
        {hasModels ? (
          <>
            {availableModels.map(renderModelItem)}
            {fallbackModels.length > 0 ? (
              <DropdownMenuItem
                disabled
                className="px-3 pb-1 pt-2 text-caption font-semibold uppercase tracking-[0.04em] text-muted-foreground"
              >
                OpenRouter
              </DropdownMenuItem>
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

type DashboardProps = {
  landingHero?: boolean;
  startTemporary?: boolean;
  initialTemporaryPrompt?: string;
  /** Open this saved chat (from a contract page's list of its chats). */
  focusThreadId?: string;
  /** Open a new saved chat about this contract (from its page's "Ask about this contract"). */
  focusContractId?: string;
  /**
   * With `focusContractId`: draft the chat's question from one "Before you sign" item, named by the
   * analysis's id and the item's key (from the item's Ask link).
   */
  focusAsk?: DashboardFocus["focusAsk"];
};

const Dashboard = ({
  landingHero = false,
  startTemporary = false,
  initialTemporaryPrompt,
  focusThreadId: initialFocusThreadId,
  focusContractId: requestedFocusContractId,
  focusAsk: initialFocusAsk,
}: DashboardProps) => {
  // A saved thread wins over starting a new chat about a contract.
  const initialFocusContractId = initialFocusThreadId
    ? undefined
    : requestedFocusContractId;
  const { user, loading, signOut } = useAuth();
  const isLoaded = !loading;
  const isSignedIn = !!user;
  const queryClient = useQueryClient();
  const canUseSavedWorkspace = isLoaded && isSignedIn;
  const navigationIntent = useNavigationPrefetch();
  const [contractToDelete, setContractToDelete] = useState<Contract | null>(
    null,
  );
  const [chatThreadToDelete, setChatThreadToDelete] =
    useState<ChatThreadSummary | null>(null);
  const [activeTab, setActiveTab] = useState<DashboardTab>("chat");
  const [sidebarOpen, setSidebarOpen] = useState(false);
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
  const [hasTemporaryContent, setHasTemporaryContent] = useState(false);
  const [confirmNewTemporary, setConfirmNewTemporary] = useState(false);
  const [isRefreshingModels, setIsRefreshingModels] = useState(false);
  const modelRefreshPromiseRef = useRef<Promise<boolean> | null>(null);

  const contractSearch = useContractSearch();
  const contractFilters = useContractFilters();
  // A search or a filter swaps the standalone list for results across every contract.
  const contractQueryActive =
    Boolean(contractSearch.search) || contractFilters.active;
  const clearContractQuery = () => {
    contractSearch.clear();
    contractFilters.clear();
  };
  // Each tab keeps its own term, so switching tabs never carries a search across.
  const projectSearch = useWorkspaceSearch();
  const chatSearch = useWorkspaceSearch();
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
  const focusContract = focusContractId
    ? {
        contractId: focusContractId,
        // Check local deletion and 404 before cached data: TanStack Query keeps stale `data`
        // alongside `error` when a refetch fails after the contract was deleted.
        title:
          focusContractDeleted ||
          (focusContractQuery.error as ApiError | null)?.response?.status ===
            404
            ? null
            : focusContractQuery.data
              ? focusContractQuery.data.title?.trim() || "Untitled contract"
              : undefined,
      }
    : null;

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
    setFocusContractId(null);
    setIsTemporaryChatSelected(false);
    setIsNewSavedChatSelected(false);
    setSelectedChatThreadId(threadId);
  };

  const selectNewChatThread = (threadId: string) => {
    // The chat panel keeps a focused chat's focus with the thread it just created.
    setFocusContractId(null);
    setIsTemporaryChatSelected(false);
    setIsNewSavedChatSelected(false);
    setRecentlyCreatedChatThreadId(threadId);
    setSelectedChatThreadId(threadId);
  };

  const selectTemporaryChat = () => {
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
      <div className="flex min-h-[400px] max-w-xl flex-col items-start justify-center">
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
          Temporary chat works without an account. Saved{" "}
          {isContracts ? "contract analysis" : "project workspaces"} require
          login.
        </p>
        <div className="mt-8 flex flex-wrap gap-3">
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
      className="flex min-h-[400px] max-w-xl flex-col items-start justify-center"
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
        ["chat-thread"],
        ...(contract.projectId
          ? [["project", contract.projectId], ["projects"]]
          : []),
      );
      queryClient.removeQueries({ queryKey: ["contract", contract.id] });
    },
    onError: (error: unknown) => {
      toast.error(getApiErrorMessage(error, "Failed to delete contract"));
      setContractToDelete(null);
    },
  });

  const renderProjectGrid = (items: Project[]) => (
    <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((project) => (
        <Link
          key={project.id}
          href={`/projects/${project.id}`}
          {...navigationIntent({ kind: "project", id: project.id })}
        >
          <Card className="group h-full cursor-pointer overflow-hidden transition-colors hover:border-input hover:bg-foreground/[0.03]">
            <CardHeader className="flex flex-row items-start justify-between space-y-0 pb-3">
              <CardTitle className="line-clamp-2">
                {project.title}
              </CardTitle>
              <FolderOpen className="h-4 w-4 text-primary shrink-0 ml-2" />
            </CardHeader>
            <CardContent>
              {project.description ? (
                <p className="mb-4 line-clamp-2 text-sm leading-relaxed text-subtle-foreground">
                  {project.description}
                </p>
              ) : null}
              <div className="mb-4 flex flex-wrap gap-2">
                <Badge variant="outline">
                  <FileText className="mr-1.5 h-3 w-3 text-muted-foreground" />
                  {project.contractCount || 0} contract
                  {project.contractCount !== 1 ? "s" : ""}
                </Badge>
                <Badge variant="outline">
                  <Book className="mr-1.5 h-3 w-3 text-muted-foreground" />
                  {project.contextDocumentCount || 0} context
                </Badge>
              </div>
              <div className="flex items-end justify-between pt-1">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Calendar className="h-3.5 w-3.5" />
                  {formatDate(project.createdAt, "MMM d, yyyy")}
                </div>
                <div className="flex h-8 w-8 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors group-hover:bg-primary group-hover:text-primary-foreground">
                  <ChevronRight className="h-4 w-4" />
                </div>
              </div>
            </CardContent>
          </Card>
        </Link>
      ))}
    </div>
  );

  const renderContractGrid = (items: Contract[]) => (
    <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((contract) => (
        <Card
          key={contract.id}
          className="group relative h-full overflow-hidden transition-colors hover:border-input hover:bg-foreground/[0.03]"
        >
          <Button
            variant="ghost"
            size="icon"
            className="absolute right-4 top-4 z-10 h-8 w-8 text-muted-foreground opacity-100 transition-opacity hover:bg-destructive/10 hover:text-destructive sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
            title="Delete contract"
            aria-label={`Delete ${contract.title}`}
            onClick={() => setContractToDelete(contract)}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
          <Link
            href={`/contracts/${contract.id}`}
            {...navigationIntent({ kind: "contract", id: contract.id })}
            className="block h-full"
          >
            <CardHeader className="space-y-0 pb-4 pr-12">
              <CardTitle className="line-clamp-2">
                {contract.title}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <ContractMatchExcerpt
                match={contract.match}
                search={contractSearch.search}
              />
              {contract.projectTitle ? (
                <div className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    <span className="sr-only">Project: </span>
                    {contract.projectTitle}
                  </span>
                </div>
              ) : null}
              <div className="mb-4 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Calendar className="h-3.5 w-3.5" />
                {formatDate(contract.createdAt, "MMMM d, yyyy")}
              </div>
              <div className="flex items-end justify-between">
                <Badge variant="secondary">
                  {contract.status || "DRAFT"}
                </Badge>
                <div className="flex h-8 w-8 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors group-hover:bg-primary group-hover:text-primary-foreground">
                  <ChevronRight className="h-4 w-4" />
                </div>
              </div>
            </CardContent>
          </Link>
        </Card>
      ))}
    </div>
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
        <p className="mt-0.5 text-[10px]">
          {thread.messageCount} msg
          {thread.messageCount !== 1 ? "s" : ""}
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
          "h-6 w-6 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100",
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
    <div className="flex h-dvh w-full overflow-hidden bg-background text-foreground">
      <aside
        aria-hidden={!sidebarOpen}
        className={cn(
          "flex h-dvh shrink-0 flex-col overflow-hidden border-r bg-background transition-[width] duration-200",
          sidebarOpen ? "w-72" : "w-0 border-r-0",
        )}
      >
        {sidebarOpen ? (
          <>
            <div className="flex h-14 items-center px-3">
              <div className="flex w-full items-center justify-between gap-2">
                <button
                  type="button"
                  className="flex items-center rounded-full px-2 py-1 text-left transition-colors hover:bg-accent"
                  onClick={() => {
                    setActiveTab("chat");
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

            <div className="flex-1 overflow-y-auto w-72">
              <div className="space-y-4 p-2 sm:p-3">
                <Collapsible
                  open={openSections.contracts}
                  onOpenChange={(open) => setSectionOpen("contracts", open)}
                >
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      onClick={() => setActiveTab("contracts")}
                      {...navigationIntent({ kind: "list", list: "contracts" })}
                      aria-label="Contracts"
                      className={cn(
                        "flex w-full items-center rounded-full px-3 py-2 text-left text-nav-label font-semibold uppercase transition-colors hover:text-foreground",
                        activeTab === "contracts"
                          ? "text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      <span className="flex items-center gap-3">
                        <FileText className="h-4 w-4" />
                        <span>Contracts</span>
                      </span>
                      {openSections.contracts ? (
                        <ChevronUp className="ml-auto h-4 w-4 opacity-50" />
                      ) : (
                        <ChevronDown className="ml-auto h-4 w-4 opacity-50" />
                      )}
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="mb-2 mt-1 space-y-0.5 pl-7">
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
                          <p className="mt-0.5 text-[10px]">
                            {contract.status || "DRAFT"}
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
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      onClick={() => setActiveTab("projects")}
                      {...navigationIntent({ kind: "list", list: "projects" })}
                      aria-label="Projects"
                      className={cn(
                        "flex w-full items-center rounded-full px-3 py-2 text-left text-nav-label font-semibold uppercase transition-colors hover:text-foreground",
                        activeTab === "projects"
                          ? "text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      <span className="flex items-center gap-3">
                        <FolderOpen className="h-4 w-4" />
                        <span>Projects</span>
                      </span>
                      {openSections.projects ? (
                        <ChevronUp className="ml-auto h-4 w-4 opacity-50" />
                      ) : (
                        <ChevronDown className="ml-auto h-4 w-4 opacity-50" />
                      )}
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="mb-2 mt-1 space-y-0.5 pl-7">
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
                          <p className="mt-0.5 text-[10px]">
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
                  <div className="flex items-center gap-1">
                    <CollapsibleTrigger asChild>
                      <button
                        type="button"
                        onClick={() => setActiveTab("chat")}
                        {...navigationIntent({ kind: "list", list: "chat" })}
                        aria-label="Chat"
                        className={cn(
                          "flex flex-1 items-center rounded-full px-3 py-2 text-left text-nav-label font-semibold uppercase transition-colors hover:text-foreground",
                          activeTab === "chat"
                            ? "text-foreground"
                            : "text-muted-foreground",
                        )}
                      >
                        <span className="flex items-center gap-3">
                          <MessagesSquare className="h-4 w-4" />
                          <span>Chat</span>
                        </span>
                        {openSections.chat ? (
                          <ChevronUp className="ml-auto h-4 w-4 opacity-50" />
                        ) : (
                          <ChevronDown className="ml-auto h-4 w-4 opacity-50" />
                        )}
                      </button>
                    </CollapsibleTrigger>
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
                  </div>
                  <CollapsibleContent className="mb-2 mt-1 space-y-0.5 pl-7">
                    <button
                      type="button"
                      onClick={selectTemporaryChat}
                      className={cn(
                        "block w-full rounded-md px-3 py-2 text-left text-xs transition-colors",
                        isTemporaryChatSelected
                          ? "bg-accent text-accent-foreground"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      <p className="flex items-center gap-1.5 truncate font-medium">
                        <Clock className="h-3 w-3 shrink-0" />
                        <span>Temporary chat</span>
                      </p>
                      <p className="mt-0.5 text-[10px]">Not saved</p>
                    </button>
                    {canUseSavedWorkspace ? (
                      <ChatSearchField
                        value={chatSearch.input}
                        onChange={chatSearch.setInput}
                        onClear={chatSearch.clear}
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

            <div className="p-3">
              <div className="space-y-1">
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
                      onClick={() => signOut({ returnTo: `${window.location.origin}/` })}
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
          "min-w-0 min-h-0 flex-1 flex flex-col relative",
          activeTab === "chat" ? "overflow-hidden" : "overflow-y-auto",
        )}
      >
        <header className="relative z-20 flex h-14 shrink-0 items-center px-2 gap-0.5">
          {!sidebarOpen && (
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-10 w-10 text-muted-foreground hover:text-foreground"
                onClick={() => setSidebarOpen(true)}
                aria-label="Open sidebar"
              >
                <PanelLeft className="h-5 w-5" />
              </Button>
              {activeTab === "chat" && (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-10 w-10 text-muted-foreground hover:text-foreground"
                    onClick={startNewChat}
                    title="New chat"
                    aria-label="New chat"
                  >
                    <Plus className="h-5 w-5" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-10 w-10 text-muted-foreground hover:text-foreground"
                    onClick={selectTemporaryChat}
                    title="Temporary chat"
                    aria-label="Temporary chat"
                  >
                    <Clock className="h-5 w-5" />
                  </Button>
                </>
              )}
            </div>
          )}

          <div className="flex min-w-0 items-center">
            {activeTab === "chat" && isTemporaryChatSelected && (
              <Button
                variant="ghost"
                size="sm"
                className="shrink-0 gap-2"
                title="New temporary chat"
                aria-label="New temporary chat"
                onClick={startNewTemporaryChat}
              >
                <Plus className="h-4 w-4" />
                <span className="hidden sm:inline">New temporary chat</span>
              </Button>
            )}
            {activeTab === "chat" && (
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
                showBrand={!sidebarOpen}
              />
            )}
          </div>
        </header>

        <div
          className={cn(
            "relative z-10 flex flex-1 min-h-0 flex-col",
            activeTab === "chat" ? "p-0" : "p-6 pt-0 lg:p-10 lg:pt-0",
          )}
        >
          {activeTab !== "chat" && (
            <div className="mb-10 flex flex-col gap-6 pt-6 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="app-eyebrow">Workspace</p>
                <h1 className="app-title mt-3">{tabLabels[activeTab]}</h1>
                <p className="app-lede mt-3">
                  {canUseSavedWorkspace
                    ? `Welcome back, ${user?.firstName?.trim() || "there"}`
                    : "Log in to create and manage saved workspace items."}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {!canUseSavedWorkspace ? (
                  // The empty state below carries the filled pill; Dala allows one per view.
                  <Button asChild variant="outline">
                    <a href="/sign-in">
                      <LogIn className="mr-2 h-4 w-4" />
                      Log in
                    </a>
                  </Button>
                ) : activeTab === "contracts" ? (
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
            </div>
          )}

          {activeTab === "contracts" && canUseSavedWorkspace ? (
            <div className="mb-6 flex flex-col gap-3 lg:flex-row lg:items-end">
              <ContractSearchField
                className="mb-0 w-full lg:flex-1"
                value={contractSearch.input}
                onChange={contractSearch.setInput}
                onClear={contractSearch.clear}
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
                renderContracts={renderContractGrid}
                renderLoadError={(retry) => renderLoadError("contracts", retry)}
              />
            ) : contractsFailed ? (
              renderLoadError("contracts", () => void refetchContracts())
            ) : loadingContracts ? (
              <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
                {[1, 2, 3].map((item) => (
                  <Skeleton key={item} className="h-44 w-full" />
                ))}
              </div>
            ) : standaloneContracts.length === 0 ? (
              <div className="flex min-h-[400px] max-w-xl flex-col items-start justify-center">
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
                <div className="mt-8 flex flex-wrap gap-3">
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
              renderContractGrid(standaloneContracts)
            )
          ) : null}

          {activeTab === "projects" && canUseSavedWorkspace ? (
            <ProjectSearchField
              value={projectSearch.input}
              onChange={projectSearch.setInput}
              onClear={projectSearch.clear}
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
                renderProjects={renderProjectGrid}
                renderLoadError={(retry) => renderLoadError("projects", retry)}
              />
            ) : projectsFailed ? (
              renderLoadError("projects", () => void refetchProjects())
            ) : loadingProjects ? (
              <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
                {[1, 2, 3].map((item) => (
                  <Skeleton key={item} className="h-44 w-full" />
                ))}
              </div>
            ) : !projects || projects.length === 0 ? (
              <div className="flex min-h-[400px] max-w-xl flex-col items-start justify-center">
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
              renderProjectGrid(projects)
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
                landingHero={landingHero}
                initialPrompt={temporaryChatKey === 0 ? initialTemporaryPrompt : undefined}
              />
            </div>
            {canUseSavedWorkspace && (
              <div className={cn("h-full min-h-0", isTemporaryChatSelected && "hidden")}>
                <ChatPanel
                  key={savedChatKey}
                  active={!isTemporaryChatSelected}
                  selectedThreadId={selectedChatThreadId}
                  focusContract={focusContract}
                  focusDraft={focusDraft}
                  onThreadSelected={(threadId) => {
                    if (threadId) selectNewChatThread(threadId);
                    else setSelectedChatThreadId(null);
                  }}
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

export default Dashboard;
