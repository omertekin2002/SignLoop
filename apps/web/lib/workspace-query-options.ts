import { queryOptions } from "@tanstack/react-query";
import { apiClient, ApiRequestError } from "@/lib/api-client";
import type { ChatToolActivity } from "@/lib/chat";
import type { ProjectContextChange } from "@/lib/project-context-used";
import type { AnalysisResult } from "@/lib/schemas";
import type { AnalysisCoverage } from "@/lib/source-citations";

export type AnalysisRecord = {
  id: string;
  riskBadge?: string | null;
  resultJson?: Partial<AnalysisResult> | null;
  llmProvider?: string | null;
  llmModel?: string | null;
  createdAt?: string | Date | null;
};

export type ContractDetail = {
  analysesHasMore?: boolean;
  title?: string | null;
  status?: string | null;
  /** Quality warning for the current extracted text; absent when extraction was clean. */
  extractionWarning?: string | null;
  /** How much of the current text one analysis covers (counts and offsets, never text). */
  analysisCoverage?: AnalysisCoverage | null;
  /** The jurisdiction the owner confirmed; analyses run afterwards may include comparisons. */
  confirmedJurisdiction?: string | null;
  jurisdictionConfirmedAt?: string | Date | null;
  /** The party the owner confirmed they are, from the latest analysis's parties. */
  confirmedParty?: string | null;
  partyConfirmedAt?: string | Date | null;
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
  analyses?: AnalysisRecord[] | null;
  /** The project the contract is in, or null. */
  projectId?: string | null;
  /**
   * The owner's earlier draft this contract revises, with the party confirmed on it; null when it
   * has none or it was deleted.
   */
  revisionOf?: (ContractRevisionLink & { confirmedParty?: string | null }) | null;
  /** The owner's later drafts that revise this contract, oldest first. */
  revisedBy?: ContractRevisedBy[] | null;
  /**
   * How the project's documents changed since the latest analysis read them; null when they didn't
   * (or the contract is in no project, or that analysis has no record of them).
   */
  projectContextChange?: ProjectContextChange | null;
};

/** A link between two drafts of a contract (`GET /api/contracts/:id`'s revisionOf). */
export type ContractRevisionLink = { id: string; title: string };

/** A later draft created as a revision of this contract (`GET /api/contracts/:id`'s revisedBy). */
export type ContractRevisedBy = ContractRevisionLink & { createdAt?: string | null };

export interface ProjectDetail {
  contractsHasMore: boolean;
  contextHasMore: boolean;
  id: string;
  title: string;
  description?: string;
  status: string;
  createdAt: string;
  contracts: Array<{
    id: string;
    title: string;
    status: string;
    createdAt: string;
    analyses?: Array<{ id: string; riskBadge: string }>;
  }>;
  contextDocuments: Array<{
    id: string;
    title: string;
    documentType: string;
    originalFilename?: string;
    fileSize?: number;
    wordCount?: number;
    createdAt: string;
  }>;
}

export type ChatThreadMessage = {
  /** How a unified turn ended, on the reply it left. */
  turn?: import("@/lib/chat-turn-events").SettledTurn;
  computation?: { id: string; threadId: string };
  taskDetails?: { id: string; threadId: string; kind: "browser" };
  files?: import("@/lib/chat-files-shared").ChatFileInfo[];
  /** Versions of files from this chat that a question is about. */
  refs?: import("@/lib/chat-files-shared").ChatFileInfo[];
  toolActivity?: ChatToolActivity[];
  id: string;
  position: number;
  role: "system" | "user" | "assistant";
  content: string;
  createdAt: string;
  model?: string | null;
  provider?: string | null;
  turnId?: string;
  /** Set on the record that ends a turn whose reply was cut off (see ChatMessageRecord). */
  interrupted?: "stopped" | "error";
  /** A focused reply's quotations, each checked against the contract's text when it was saved. */
  quoteChecks?: import("@/lib/chat-quote-checks").ChatQuoteChecks;
  /** Pending write-tool approval requests when an assistant turn paused for confirmation. */
  pendingApprovals?: import("@/lib/chat-approval").PendingToolApproval[];
  /** Set on a reply that ran out of time partway; Continue resumes it in place. */
  paused?: "out_of_time";
  /** Set on a paused reply continued as a background task; `status` once that task ended. */
  escalated?: {
    runId: string;
    status?: "completed" | "partial" | "blocked" | "cancelled" | "failed";
  };
};

/**
 * The contract a saved chat is about, by id. `title` is null once the contract is no longer the
 * user's (deleted); undefined while a new chat's contract is still loading.
 */
export type ChatThreadFocus = {
  contractId: string;
  title?: string | null;
};

export type ChatThreadDetail = {
  activeRun?: { id: string; turnId: string };
  /** The unified turn that works on this chat or waits, as saved when this was read. */
  liveTurn?: import("@/lib/chat-turn-events").LiveTurn;
  /** How hard the chat's next reply thinks; absent before its first unified turn. */
  effort?: import("@/lib/chat-turn-events").ThreadEffort;
  savedFiles?: { id: string; name: string; revision: number; mediaType: string }[];
  id: string;
  title: string;
  messages: ChatThreadMessage[];
  hasMore: boolean;
  /** Absent from detail cached before the thread's first turn was saved. */
  focus?: ChatThreadFocus | null;
  /** The assistant's working checklist for this chat; absent from detail cached before it loads. */
  plan?: import("@/lib/chat-plan").ChatPlan | null;
  /** Messages waiting for a reply of their own, in order. */
  queue?: import("@/lib/chat-turn-events").QueuedMessage[];
};

// Inherit freshness/retry policy from the identity-scoped QueryClient for both
// destination observers and intent prefetches. Never seed these from list summaries.
export function contractDetailOptions(id: string) {
  return queryOptions({
    queryKey: ["contract", id],
    // The detail carries the latest analysis's whole report. Every write to it invalidates it
    // explicitly, so switching back to the tab need not fetch it again.
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) =>
      (await apiClient.get<ContractDetail>(`/contracts/${id}`, { signal })).data,
  });
}

/** One stored analysis of the user's contract, with its result (the detail carries only the latest's). */
export function contractAnalysisOptions(contractId: string, analysisId: string | null) {
  return queryOptions({
    queryKey: ["analysis", contractId, analysisId],
    queryFn: async ({ signal }) =>
      (
        await apiClient.get<AnalysisRecord>(
          `/contracts/${contractId}/analysis/${analysisId}`,
          { signal },
        )
      ).data,
  });
}

export function projectDetailOptions(id: string, contractsOffset = 0, contextOffset = 0) {
  return queryOptions({
    queryKey: ["project", id, contractsOffset, contextOffset],
    queryFn: async ({ signal }) =>
      (await apiClient.get<ProjectDetail>(
        `/projects/${id}?contractsOffset=${contractsOffset}&contextOffset=${contextOffset}`,
        { signal },
      )).data,
  });
}

export function chatThreadOptions(id: string | null) {
  return queryOptions({
    queryKey: ["chat-thread", id],
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(`/api/chat/threads/${id}`, { signal });
      const payload = (await response.json().catch(() => null)) as {
        data?: ChatThreadDetail;
        error?: string;
      } | null;

      if (!response.ok || !payload?.data) {
        throw new ApiRequestError(payload?.error || "Failed to fetch chat thread.", response.status);
      }

      return payload.data;
    },
  });
}
