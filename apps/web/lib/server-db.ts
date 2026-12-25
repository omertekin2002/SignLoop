import { CITATION_MARKER } from "./chat-runs/replay-policy";
import { savedAgentMessages } from "./saved-agent-messages";
import { LIVE_TURN_SQL, parseLiveTurn } from "./chat-turns/live";
import { threadNews, threadNewsSql, type ThreadNews } from "./chat-turns/thread-news";
import { parseQueue, queueSql } from "./chat-turns/queue-rows";
import type { EffortEntry, LiveTurn, QueuedMessage, SettledTurn, ThreadEffort } from "./chat-turn-events";
import { turnHandoffEnabled, turnsEnabled } from "./chat-runs/policy";
import { MAX_SCREENSHOT, validScreenshot } from "./chat-runs/browser/png";
import {
  analysisCoverageOf,
  CONTRACT_ANALYSIS_LIMIT,
  contractAnalysisCoverage,
  contractAnalysisSegments,
  MAX_ANALYSED_SECTIONS,
  MAX_EVIDENCE_QUOTE,
  SOURCE_PAGE_SIZE,
  type AnalysisCoverage,
  type SourceCitation,
} from "@/lib/source-citations";
import { parseContractEvidence, validateContractReplay, STALE_CONTRACT_REPLY, type ContractEvidence, type CurrentContractRevision } from "@/lib/contract-evidence";
import {
  parseAgentMessages,
  parseWebSources,
  MAX_AGENT_STATE_CHARACTERS,
  MAX_SOURCE_CATALOG_CHARACTERS,
} from "@repo/chat-engine/chat-agent-history";
import { countAppliedMigrations, listMigrationFiles, runMigrations } from "../db/migrations.js";
// Applies POSTGRES_LOCAL_PROXY (local PostgreSQL only) before the first query.
import "@/lib/postgres-local-proxy";
import { forgetNames } from "@/lib/turn-files/forget";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  admissionLimits,
  type AccountQuota,
  type AdmissionLimits,
  type AdmissionReason,
  type AdmissionResult,
  type InferenceQuota,
} from "@/lib/inference-policy";
import type { PrimaryModel } from "@/lib/model-settings";
import type { PersonalityMode } from "@/lib/personality-settings";
import { parseChatFileInfos, savedChatFile, type ChatUpload, type ChatFileInfo } from "@/lib/chat-files-shared";
import { parseChatQuoteChecks, type ChatQuoteChecks } from "@/lib/chat-quote-checks";
import {
  parsePendingToolApprovals,
  type PendingToolApproval,
  type TaskApproval,
  type ToolApprovalDecision,
} from "@/lib/chat-approval";
import { bindChatObject, loadChatBytes, stageChatObject, type FileBytes } from "@/lib/chat-file-storage";
import type { GeneratedChatFile } from "@/lib/chat-file-generation";
import {
  parseChatPlan,
  parseChatPlanItems,
  type ChatPlan,
  type ChatPlanItem,
} from "@/lib/chat-plan";
import type { ContractNotes } from "@/lib/contract-notes";
import {
  clarifyItemKeyStatus,
  hasAttachedClarifyDecision,
  type ClarifyDecisionSave,
  type ClarifyDecisionState,
} from "@/lib/clarify-decisions";
import { analysisSourceRevision } from "@/lib/clarify-keys";
import { partyChoices } from "@/lib/contract-party";
import { ProjectContextRecordSchema, type ProjectContextRecord } from "@/lib/schemas";
import type { ProjectContextChange } from "@/lib/project-context-used";
import { isRecord, isUuid } from "@/lib/utils";
import {
  CONTRACT_ADDED_FILTERS,
  CONTRACT_DECISION_FILTERS,
  CONTRACT_SEARCH_EXCERPT_LENGTH,
  CONTRACT_STATUS_FILTERS,
  escapeLikePattern,
  hasContractListFilters,
  searchesContractText,
  type ContractListFilters,
  type ChatSearchMatch,
  type ChatSearchMessageRole,
  type ContractNotesSearchField,
  type ContractSearchMatch,
} from "@/lib/contract-search";
import {
  ChatThreadNotFoundError,
  ContractRevisionChangedError,
  EarlierDraftNotFoundError,
  ProjectNotFoundError,
} from "@/lib/errors";

type JsonObject = Record<string, unknown>;

// Match PostgreSQL's UUID casing when building text keys or comparing returned IDs.
// Owner IDs are case-sensitive text and must not pass through this helper.
function canonicalUuid(id: string): string {
  return id.toLowerCase();
}

export async function claimGenerationOperation(
  userId: string,
  kind: "contract" | "chat",
  id: string,
  seconds: number,
  allowTaskReplay = false,
): Promise<(() => Promise<void>) | null> {
  await ensureSchema();
  const entityKey = `${kind}:${userId}:${canonicalUuid(id)}`;
  const token = randomUUID();
  const { rowCount } = await sql.query(
    `INSERT INTO generation_operations(entity_key, token, expires_at)
     SELECT $1, $2, clock_timestamp() + $3 * interval '1 second'
     WHERE $4 OR NOT EXISTS (
       SELECT 1 FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
       WHERE t.id=$5 AND t.user_id=$6 AND r.completed_at IS NULL
     )
     ON CONFLICT (entity_key) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
     WHERE generation_operations.expires_at < clock_timestamp() RETURNING token`,
    [entityKey, token, seconds, kind !== "chat" || allowTaskReplay, isUuid(id) ? id : null, userId],
  );
  if (!rowCount) return null;
  const release = async () => {
    await sql.query(
      "DELETE FROM generation_operations WHERE entity_key = $1 AND token = $2",
      [entityKey, token],
    );
  };
  if (kind !== "chat" || allowTaskReplay || !isUuid(id)) return release;
  // A chat lease and a saved task exclude each other. The insert above cannot see a task whose
  // acceptance has not committed yet. acceptRun (lib/chat-runs/store.ts) holds the thread row
  // FOR UPDATE while it looks for a live lease and records its run, so wait for any such holder
  // to finish, then look for the run again in a fresh statement. Either that acceptance read this
  // lease, committed before the wait, and refused, or its run is visible now and the lease gives
  // way. The lease commits before the wait (empty-thread cleanup relies on it), and the lock is
  // held only for that one statement, so nothing waits while holding it.
  try {
    await sql.query(
      "SELECT 1 FROM chat_threads WHERE id = $1 AND user_id = $2 FOR KEY SHARE",
      [id, userId],
    );
    const task = await sql.query(
      `SELECT 1 FROM chat_runs r JOIN chat_threads t ON t.id = r.thread_id
       WHERE t.id = $1 AND t.user_id = $2 AND r.completed_at IS NULL LIMIT 1`,
      [id, userId],
    );
    if (!task.rowCount) return release;
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
  await release();
  return null;
}

// Admission windows: a clock hour per principal and a UTC day service-wide. Quota reports read the
// state query below; claims read the same expressions inside claim_chat_admission (migration 028),
// so a report always sees the windows and live slots a claim would. Change both together.
const HOUR_WINDOW = "date_trunc('hour', now())";
const DAY_WINDOW =
  "(date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')";

// Expired slots are excluded here as well as pruned by claims. Epochs are float8 so they arrive as
// numbers; '24 hours' rather than '1 day' keeps the day reset independent of the session time zone.
const ADMISSION_STATE_SQL = `
  SELECT (SELECT count(*)::integer FROM chat_admissions WHERE expires_at > now()) AS active,
    (SELECT count(*)::integer FROM chat_admissions WHERE principal = $1 AND expires_at > now()) AS own,
    coalesce((SELECT requests FROM chat_request_budgets WHERE bucket = 'global' AND window_start = ${DAY_WINDOW}), 0) AS daily,
    coalesce((SELECT requests FROM chat_request_budgets WHERE bucket = $1 AND window_start = ${HOUR_WINDOW}), 0) AS hourly,
    extract(epoch FROM now())::float8 AS "dbNow",
    extract(epoch FROM ${HOUR_WINDOW} + interval '1 hour')::float8 AS "hourResetsAt",
    extract(epoch FROM ${DAY_WINDOW} + interval '24 hours')::float8 AS "dayResetsAt",
    extract(epoch FROM (SELECT min(expires_at) FROM chat_admissions WHERE principal = $1 AND expires_at > now()))::float8 AS "ownSlotFreesAt",
    extract(epoch FROM (SELECT min(expires_at) FROM chat_admissions WHERE expires_at > now()))::float8 AS "anySlotFreesAt"`;

export type AdmissionState = {
  active: number;
  own: number;
  daily: number;
  hourly: number;
  dbNow: number;
  hourResetsAt: number;
  dayResetsAt: number;
  ownSlotFreesAt: number | null;
  anySlotFreesAt: number | null;
};

async function readAdmissionState(principal: string): Promise<AdmissionState> {
  const { rows } = await sql.query<AdmissionState>(
    ADMISSION_STATE_SQL,
    [principal],
  );
  return rows[0]!;
}

function epochToIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function toAccountQuota(
  state: AdmissionState,
  limits: AdmissionLimits,
  claimed = 0,
): AccountQuota {
  const used = state.hourly + claimed;
  return {
    limit: limits.hourlyLimit,
    used,
    remaining: Math.max(0, limits.hourlyLimit - used),
    resetAt: epochToIso(state.hourResetsAt),
    concurrency: { limit: limits.concurrency, inUse: state.own + claimed },
  };
}

// Slots normally free when their request finishes, so a concurrency rejection suggests a short
// wait, or less when an abandoned slot expires sooner. Jitter spreads the retries.
const BUSY_RETRY_SECONDS = 30;
const RETRY_JITTER_SECONDS = 15;

/**
 * Why a claim in `state` is refused, or null when it is admitted. The claim itself is decided in
 * the database by claim_chat_admission (migration 028), which applies exactly these comparisons;
 * this function names the limit and its reset for the response.
 */
export function admissionRejection(
  state: AdmissionState,
  limits: AdmissionLimits,
): { reason: AdmissionReason; resetsAt: number } | null {
  if (state.daily >= limits.globalDailyLimit)
    return { reason: "daily", resetsAt: state.dayResetsAt };
  if (state.hourly >= limits.hourlyLimit)
    return { reason: "hourly", resetsAt: state.hourResetsAt };
  const ownFull = state.own >= limits.concurrency;
  if (!ownFull && state.active < limits.globalConcurrency) return null;
  // Freeing one of the caller's own slots also frees a global one; otherwise any slot will do.
  const slotFreesAt = ownFull ? state.ownSlotFreesAt : state.anySlotFreesAt;
  return {
    reason: "busy",
    resetsAt: Math.min(
      state.dbNow + BUSY_RETRY_SECONDS,
      slotFreesAt ?? Number.POSITIVE_INFINITY,
    ),
  };
}

export async function claimChatAdmission(
  limits: AdmissionLimits,
): Promise<AdmissionResult> {
  await ensureSchema();
  const token = randomUUID();
  // One statement: the function takes the admission lock, prunes, reads the state, and records the
  // claim only when it is admitted, then returns the state as it was before the claim.
  const { rows } = await sql<AdmissionState & { admitted: boolean }>`
    select
      admitted,
      active,
      own,
      daily,
      hourly,
      db_now as "dbNow",
      hour_resets_at as "hourResetsAt",
      day_resets_at as "dayResetsAt",
      own_slot_frees_at as "ownSlotFreesAt",
      any_slot_frees_at as "anySlotFreesAt"
    from claim_chat_admission(
      ${limits.principal}::text,
      ${token}::uuid,
      ${limits.hourlyLimit}::integer,
      ${limits.concurrency}::integer,
      ${limits.globalDailyLimit}::integer,
      ${limits.globalConcurrency}::integer
    )
  `;
  const { admitted, ...state } = rows[0]!;
  if (!admitted) {
    // The database applies admissionRejection's comparisons, so this names the same limit. Should
    // the two ever disagree, the claim was still refused: report the short busy wait.
    const rejection = admissionRejection(state, limits) ?? {
      reason: "busy" as const,
      resetsAt: state.dbNow + BUSY_RETRY_SECONDS,
    };
    return {
      retryAfter:
        Math.max(1, Math.ceil(rejection.resetsAt - state.dbNow)) +
        randomInt(RETRY_JITTER_SECONDS + 1),
      reason: rejection.reason,
      resetAt: epochToIso(rejection.resetsAt),
      quota: toAccountQuota(state, limits),
    };
  }
  return {
    release: async () => {
      await sql.query("DELETE FROM chat_admissions WHERE token = $1", [
        token,
      ]);
    },
    quota: toAccountQuota(state, limits, 1),
  };
}

/**
 * Report a signed-in account's quota without claiming any: one pooled read of the claim's state
 * query, with no admission lock and no writes. Service-wide counts only decide the coarse status
 * and are never returned.
 */
export async function getInferenceQuota(
  userId: string,
): Promise<InferenceQuota> {
  await ensureSchema();
  const limits = admissionLimits(userId);
  const state = await readAdmissionState(limits.principal);
  return {
    account: toAccountQuota(state, limits),
    service:
      state.daily >= limits.globalDailyLimit
        ? "exhausted"
        : state.active >= limits.globalConcurrency
          ? "busy"
          : "ok",
  };
}

/** Claims only objects in Blob: this cleanup would drop another store's row without deleting it. */
export async function claimStorageDeletions(limit = 20) {
  await ensureSchema();
  const token = randomUUID();
  return (
    await sql<{ id: string; storageKey: string; token: string }>`
    WITH pending AS (
      SELECT id FROM storage_deletions WHERE backend = 'blob' AND available_at <= now()
        AND (lease_until IS NULL OR lease_until <= now())
      ORDER BY available_at, created_at, id LIMIT ${Math.max(1, Math.min(100, Math.trunc(limit)))} FOR UPDATE SKIP LOCKED
    ) UPDATE storage_deletions d SET lease_token = ${token}, lease_until = now() + interval '15 minutes'
      FROM pending WHERE d.id = pending.id
      RETURNING d.id, d.storage_key AS "storageKey", d.lease_token AS token
  `
  ).rows;
}

export async function deferStorageDeletion(id: string, token: string) {
  await sql`UPDATE storage_deletions SET attempts = attempts + 1,
    available_at = now() + least(86400, 60 * power(2, least(attempts, 11))) * interval '1 second',
    lease_token = NULL, lease_until = NULL WHERE id = ${id} AND lease_token = ${token}`;
}

/** Register before writing bytes, so failed persistence still leaves a durable cleanup intent. */
export async function createUploadCleanupIntent(storageKey: string) {
  await ensureSchema();
  const { rows } = await sql<{
    id: string;
  }>`INSERT INTO storage_deletions(storage_key, available_at)
    VALUES (${storageKey}, now() + interval '1 hour') RETURNING id`;
  return rows[0]!.id;
}

export type DirectUploadTarget =
  | { kind: "contract"; id: string }
  | { kind: "project"; id: string };

/**
 * Before issuing a client token for a direct-to-Blob upload, record its cleanup intent bound to
 * the owner's contract or project, in one statement. Returns null when the target is not the
 * owner's, or "conflict" when another token for this pathname is still unclaimed.
 */
export async function createDirectUploadIntent(input: {
  userId: string;
  pathname: string;
  cleanupKey: string;
  target: DirectUploadTarget;
}): Promise<{ id: string } | "conflict" | null> {
  await ensureSchema();
  const contractId = input.target.kind === "contract" ? input.target.id : null;
  const projectId = input.target.kind === "project" ? input.target.id : null;
  try {
    const { rows } = await sql<{ id: string }>`
      WITH owned AS (
        SELECT 1 FROM contracts WHERE id = ${contractId}::uuid AND user_id = ${input.userId}
        UNION ALL
        SELECT 1 FROM projects WHERE id = ${projectId}::uuid AND user_id = ${input.userId}
      ), intent AS (
        INSERT INTO storage_deletions(storage_key, available_at)
        SELECT ${input.cleanupKey}, now() + interval '1 hour' WHERE EXISTS (SELECT 1 FROM owned)
        RETURNING id
      )
      INSERT INTO direct_uploads(storage_deletion_id, pathname, contract_id, project_id)
      SELECT id, ${input.pathname}, ${contractId}::uuid, ${projectId}::uuid FROM intent
      RETURNING storage_deletion_id AS id`;
    return rows[0] ?? null;
  } catch (error) {
    // The statement is atomic, so a pathname conflict leaves no intent behind either.
    if ((error as { code?: unknown }).code === "23505") return "conflict";
    throw error;
  }
}

/**
 * The unclaimed cleanup intent of a direct upload issued for this owner's contract or project,
 * or null. Anything else (another owner's or target's pathname, an intent the outbox has started
 * processing) must not be finalized.
 */
export async function findDirectUploadIntent(input: {
  userId: string;
  pathname: string;
  target: DirectUploadTarget;
}): Promise<string | null> {
  await ensureSchema();
  const { rows } =
    input.target.kind === "contract"
      ? await sql<{ id: string }>`
        SELECT d.id FROM direct_uploads u
        JOIN storage_deletions d ON d.id = u.storage_deletion_id
        JOIN contracts c ON c.id = u.contract_id
        WHERE u.pathname = ${input.pathname} AND u.contract_id = ${input.target.id}
          AND c.user_id = ${input.userId}
          AND d.lease_token IS NULL AND d.attempts = 0`
      : await sql<{ id: string }>`
        SELECT d.id FROM direct_uploads u
        JOIN storage_deletions d ON d.id = u.storage_deletion_id
        JOIN projects p ON p.id = u.project_id
        WHERE u.pathname = ${input.pathname} AND u.project_id = ${input.target.id}
          AND p.user_id = ${input.userId}
          AND d.lease_token IS NULL AND d.attempts = 0`;
  return rows[0]?.id ?? null;
}

export async function completeStorageDeletion(id: string, token: string) {
  await sql`DELETE FROM storage_deletions WHERE id = ${id} AND lease_token = ${token}`;
}

export type PaginationOptions = {
  limit?: number;
  offset?: number;
};

export type PaginatedResult<T> = {
  data: T[];
  total: number;
  limit: number;
  offset: number;
};

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const MAX_PAGE_OFFSET = 1_000_000;

function clampPagination(opts?: PaginationOptions): {
  limit: number;
  offset: number;
} {
  // Number.isFinite guards against NaN (e.g. ?limit=abc -> Number(...) === NaN), which the
  // `?? DEFAULT` nullish coalescing does not catch and would otherwise reach the SQL LIMIT.
  const rawLimit = Number.isFinite(opts?.limit)
    ? Math.trunc(opts!.limit as number)
    : DEFAULT_PAGE_LIMIT;
  const rawOffset = Number.isFinite(opts?.offset)
    ? Math.trunc(opts!.offset as number)
    : 0;
  const limit = Math.min(Math.max(rawLimit, 1), MAX_PAGE_LIMIT);
  const offset = Math.min(Math.max(rawOffset, 0), MAX_PAGE_OFFSET);
  return { limit, offset };
}

let schemaReadyPromise: Promise<void> | null = null;

/** A PostgreSQL text[] literal holding exactly `values`, each double-quoted and escaped. */
function textArrayLiteral(values: readonly string[]): string {
  return `{${values.map((value) => `"${value.replace(/["\\]/g, "\\$&")}"`).join(",")}}`;
}

/**
 * Whether schema_migrations already records every migration file: one HTTPS query, with no
 * WebSocket, transaction or lock. Any failure answers false, so the locked path decides.
 */
async function schemaIsCurrent(): Promise<boolean> {
  try {
    const files = await listMigrationFiles();
    const applied = await countAppliedMigrations(
      // The template takes only primitives, so the names go as one quoted text[] literal.
      (names) => sql<{ applied_count: number }>`
        SELECT count(*)::integer AS applied_count
        FROM schema_migrations
        WHERE filename = ANY(${textArrayLiteral(names)}::text[])
      `,
      files,
    );
    return applied === files.length;
  } catch {
    return false;
  }
}

// Runtime setup and the deployment command execute the same versioned migrations. A warm database
// costs one plain read per instance; only a missing migration (or table) opens the locked path.
export async function ensureSchema(): Promise<void> {
  if (process.env.SKIP_SCHEMA_BOOTSTRAP === "1") return;
  schemaReadyPromise ??= (async () => {
    if (await schemaIsCurrent()) return;
    const client = await sql.connect();
    try {
      await runMigrations(client);
    } finally {
      client.release();
    }
  })().catch((error) => {
    schemaReadyPromise = null;
    throw error;
  });
  return schemaReadyPromise;
}

export type AnalysisRecord = {
  id: string;
  contractId: string;
  riskBadge: string | null;
  resultJson: JsonObject;
  llmProvider: string | null;
  llmModel: string | null;
  llmPromptTokens: number | null;
  llmCompletionTokens: number | null;
  processingTimeMs: number | null;
  createdAt: string;
};

export type ContractSummaryRecord = {
  id: string;
  userId: string;
  projectId: string | null;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
};

/** The jurisdiction the owner confirmed for a contract, which lets analyses include comparisons. */
export type ContractJurisdictionRecord = {
  confirmedJurisdiction: string | null;
  jurisdictionConfirmedAt: string | null;
};

/**
 * The party the owner confirmed they are (migration 027), picked from the latest analysis's
 * `parties`. Signed-in chat can read it through get_analysis. Analysis prompts omit it.
 */
export type ContractPartyRecord = {
  confirmedParty: string | null;
  partyConfirmedAt: string | null;
};

export type ContractRecord = ContractSummaryRecord &
  ContractJurisdictionRecord &
  ContractPartyRecord & {
  /** Quality warning for the current extracted text, recorded by its upload. */
  extractionWarning: string | null;
  /** How much of the current text one analysis covers; counts and offsets only, never text. */
  analysisCoverage: AnalysisCoverage;
  analysesHasMore: boolean;
  analyses: AnalysisRecord[];
  /**
   * The owner's earlier draft this contract revises, with the party confirmed on it (a hint for
   * this draft's picker; nothing is copied); null when it has none or it was deleted.
   */
  revisionOf: ContractEarlierDraftRecord | null;
  /** The owner's later drafts that revise this contract, oldest first, at most MAX_REVISED_BY. */
  revisedBy: ContractRevisedByRecord[];
  /**
   * How the contract's project documents changed since its latest analysis read them, from that
   * analysis's `project_context` record (`getProjectContextChange`). Null with nothing to report: a
   * contract in no project, no analysis, an analysis without a valid record, no change, or a later
   * page of the analysis history (`analysisOffset` > 0), which does not hold the latest analysis.
   */
  projectContextChange: ProjectContextChange | null;
};

export type ProjectSummaryRecord = {
  id: string;
  userId: string;
  title: string;
  description: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  contractCount: number;
  contextDocumentCount: number;
};

export type ProjectDetailRecord = {
  contractsHasMore: boolean;
  contextHasMore: boolean;
  id: string;
  userId: string;
  title: string;
  description: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  contracts: Array<{
    id: string;
    title: string;
    status: string;
    createdAt: string;
    analyses: Array<{ id: string; riskBadge: string | null }>;
  }>;
  contextDocuments: Array<{
    id: string;
    title: string;
    documentType: string;
    originalFilename: string | null;
    fileSize: number | null;
    wordCount: number | null;
    createdAt: string;
  }>;
};

export type ProjectContextForAnalysisRecord = {
  id: string;
  title: string;
  documentType: string;
  extractionWarning?: string | null;
  extractedText: string;
  originalCharacterCount: number;
  /**
   * How many readable documents the project has, counted before the limit: the analysis records
   * those past the prompt's cap as not read without fetching them.
   */
  readableDocumentCount: number;
};

export type UserSettingsRecord = {
  userId: string;
  primaryModel: PrimaryModel | null;
  personality: PersonalityMode | null;
  /** What a message sent while a reply is worked on does: join it, or wait its turn. */
  followUp: FollowUp;
  /** The owner starts long work, from its plan. */
  longWorkAsk: boolean;
  /** Whether replies may run Python: by themselves, after asking, or not at all. */
  codeExecution: "auto" | "ask" | "off";
  /** A reply on Auto may raise its thinking level by itself. */
  effortAuto: boolean;
  /** Notifications may name the chat. */
  notifyTitles: boolean;
  updatedAt: string;
};
export type FollowUp = "steer" | "queue";

export type ChatMessageRole = "system" | "user" | "assistant";

/** Why a saved-chat reply ended before its done event: the client went away, or generation failed. */
export type ChatTurnInterruption = "stopped" | "error";

export type ChatMessageRecord = {
  /** Unverified excerpts for task context only. Never part of an SDK exchange or source catalog. */
  temporaryReads?: string;
  /** Fetch job evidence on demand from a saved assistant reply. */
  computation?: { id: string; threadId: string };
  taskDetails?: { id: string; threadId: string; kind: "browser" };
  files?: ChatFileInfo[];
  /** Versions of files from this chat that a question is about. */
  refs?: ChatFileInfo[];
  agentMessages?: import("ai").ModelMessage[];
  contractEvidence?: ContractEvidence[];
  webSources?: import("@repo/chat-engine/gemini-search").WebSearchSource[];
  toolActivity?: unknown;
  id: string;
  threadId: string;
  role: ChatMessageRole;
  content: string;
  position: number;
  createdAt: string;
  // The model/provider that generated an assistant message, persisted in metadata_json so the
  // "generated by" label survives thread re-hydration and reloads (null for user/older messages).
  model: string | null;
  provider: string | null;
  /** The client's turn id, carried by a saved turn's user message. */
  turnId?: string;
  /**
   * Set on the record that ends an interrupted turn: the partial reply, or the question when no
   * reply text streamed. Such a turn is not a saved answer; a retry replaces it.
   */
  interrupted?: ChatTurnInterruption;
  /** A focused reply's quotations, each checked against the contract's text when it was saved. */
  quoteChecks?: ChatQuoteChecks;
  /** Pending owner-approval tool requests when an assistant turn paused before finishing. */
  pendingApprovals?: PendingToolApproval[];
  /** What a unified turn left on its reply (lib/chat-turns/settle.ts). */
  turn?: SettledTurn;
  /** The chat holds a unified turn: model calls that replay this message are never traced. */
  restricted?: true;
  /** Set on an assistant reply that ran out of time partway; Continue resumes it in place. */
  paused?: "out_of_time";
  /**
   * Set on a paused reply that was continued as a background task: without a status while the
   * task runs, with one once it ended (the reply then holds the task's answer, or is paused again).
   */
  escalated?: {
    runId: string;
    status?: "completed" | "partial" | "blocked" | "cancelled" | "failed";
  };
};

export type ChatThreadSummaryRecord = {
  id: string;
  userId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
};

export type ChatThreadDetailRecord = {
  activeRun?: { id: string; turnId: string };
  /** The unified turn at work or waiting in this chat, as of this read. */
  liveTurn?: LiveTurn;
  /** Absent from a chat without unified turns. */
  effort?: ThreadEffort;
  id: string;
  userId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessageRecord[];
  hasMore: boolean;
  /** The agent's working checklist for this chat (update_plan), or null when it has none. */
  plan: ChatPlan | null;
  /** Messages waiting for a turn of their own, in order. */
  queue?: QueuedMessage[];
};

type UploadedContractFileInput = {
  storageIntentId?: string;
  userId: string;
  contractId: string;
  projectId: string | null;
  title: string;
  fileName: string;
  storageKey: string;
  bucket: string;
  contentType: string;
  sizeBytes: number;
  extractionMethod: string | null;
  extractionConfidence: number | null;
};

type NewAnalysisInput = {
  userId: string;
  contractId: string;
  expectedRevision: string;
  riskBadge: string | null;
  resultJson: JsonObject;
  llmProvider: string | null;
  llmModel: string | null;
  llmPromptTokens?: number | null;
  llmCompletionTokens?: number | null;
  processingTimeMs?: number | null;
};

type NewContextDocumentInput = {
  storageIntentId?: string;
  userId: string;
  projectId: string;
  title: string;
  documentType: string;
  storageKey: string;
  bucket: string;
  originalFilename: string;
  contentType: string;
  sizeBytes: number;
  extractionWarning?: string | null;
  extractedText: string;
  wordCount: number;
};

function parseJsonObject(value: unknown): JsonObject {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object") {
        return parsed as JsonObject;
      }
      return {};
    } catch {
      return {};
    }
  }

  if (typeof value === "object") {
    return value as JsonObject;
  }

  return {};
}

// Raw analyses row shape (snake_case columns aliased to camelCase). Declared once and shared by
// mapAnalysisRow and the fetch helper instead of repeating the 10-field inline type per query.
type AnalysisRow = {
  id: string;
  contractId: string;
  riskBadge: string | null;
  resultJson: unknown;
  llmProvider: string | null;
  llmModel: string | null;
  llmPromptTokens: number | null;
  llmCompletionTokens: number | null;
  processingTimeMs: number | null;
  createdAt: string;
};

// Fetch history metadata and only the latest result body for the detail page. The analysis endpoint uses
// a single lateral-join snapshot instead, so its contract status and latest result cannot drift.
// Owner-scoped through the contract, so it may run alongside the contract's own read.
async function fetchAnalysisRowsByContractId(
  userId: string,
  contractId: string,
  offset = 0,
): Promise<AnalysisRow[]> {
  const baseQuery = `
    select
      a.id,
      a.contract_id as "contractId",
      a.risk_badge as "riskBadge",
      case when row_number() over (order by a.created_at desc, a.id desc) = 1
        then a.result_json else null end as "resultJson",
      a.llm_provider as "llmProvider",
      a.llm_model as "llmModel",
      a.llm_prompt_tokens as "llmPromptTokens",
      a.llm_completion_tokens as "llmCompletionTokens",
      a.processing_time_ms as "processingTimeMs",
      a.created_at as "createdAt"
    from analyses a
    join contracts c on c.id = a.contract_id
    where a.contract_id = $1
      and c.user_id = $3
    order by a.created_at desc, a.id desc LIMIT 51 OFFSET $2`;

  const { rows } = await sql.query<AnalysisRow>(baseQuery, [
    contractId,
    clampPagination({ offset }).offset,
    userId,
  ]);

  return rows;
}

export async function getAnalysisForUser(
  userId: string,
  contractId: string,
  analysisId: string,
): Promise<AnalysisRecord | null> {
  await ensureSchema();
  const { rows } = await sql<AnalysisRow>`
    SELECT a.id, a.contract_id AS "contractId", a.risk_badge AS "riskBadge", a.result_json AS "resultJson",
      a.llm_provider AS "llmProvider", a.llm_model AS "llmModel", a.llm_prompt_tokens AS "llmPromptTokens",
      a.llm_completion_tokens AS "llmCompletionTokens", a.processing_time_ms AS "processingTimeMs", a.created_at AS "createdAt"
    FROM analyses a JOIN contracts c ON c.id = a.contract_id
    WHERE a.id = ${analysisId} AND c.id = ${contractId} AND c.user_id = ${userId}
  `;
  return rows[0] ? mapAnalysisRow(rows[0]) : null;
}

function mapAnalysisRow(row: AnalysisRow): AnalysisRecord {
  const resultJson = parseJsonObject(row.resultJson);

  return {
    id: row.id,
    contractId: row.contractId,
    riskBadge: row.riskBadge,
    resultJson,
    llmProvider: row.llmProvider,
    llmModel: row.llmModel,
    llmPromptTokens: row.llmPromptTokens,
    llmCompletionTokens: row.llmCompletionTokens,
    processingTimeMs: row.processingTimeMs,
    createdAt: row.createdAt,
  };
}

/**
 * A list row; `projectTitle` names the contract's project, or is null for a standalone contract.
 * `match` says where a searched contract matched, and is absent when the list was not searched.
 */
export type ContractListItemRecord = ContractSummaryRecord & {
  projectTitle: string | null;
  match?: ContractSearchMatch;
};

type ContractListRow = Omit<ContractListItemRecord, "match"> & {
  matchIn: ContractSearchMatch["in"] | null;
  snippet: string | null;
  /** The matched decision's state, for a decision match. */
  decisionState: ClarifyDecisionState | null;
  /** The matched notes field, for a notes match. */
  notesField: ContractNotesSearchField | null;
};

function contractSearchMatch(row: ContractListRow): ContractSearchMatch | undefined {
  const snippet = row.snippet ?? "";
  switch (row.matchIn) {
    case null:
      return undefined;
    case "title":
      return { in: "title" };
    case "decision":
      return { in: "decision", snippet, state: row.decisionState ?? "open" };
    case "notes":
      return { in: "notes", snippet, field: row.notesField ?? "acceptance_reasons" };
    case "finding":
      return { in: "finding", snippet };
    case "question":
      return { in: "question", snippet };
    case "text":
      return { in: "text", snippet };
  }
}

type DecisionFilterCandidateRow = {
  id: string;
  resultJson: unknown;
  decisions: { itemKey: string; sourceRevision: string; state: ClarifyDecisionState }[];
};

/**
 * The owner's contracts whose page shows at least one of their decisions in `state` on an item of
 * the latest analysis's "Before you sign" checklist, by the page's own rule
 * (`hasAttachedClarifyDecision`), so the decisions filter can't claim what the page doesn't show.
 * One owner-scoped query picks the candidates: contracts with a decision in that state on the
 * revision their latest analysis read, where that analysis names the contract, as
 * `analysisSourceRevision` checks (a contract with no analysis, or no revision, is never one). Only
 * those candidates' latest `result_json` is returned, with every decision on that revision, so the
 * matcher sees what the page sees there; decisions on earlier revisions never attach to an item.
 */
async function contractIdsWithAttachedDecision(
  userId: string,
  state: ClarifyDecisionState,
): Promise<string[]> {
  const { rows } = await sql<DecisionFilterCandidateRow>`
    select
      c.id,
      a.result_json as "resultJson",
      (
        select coalesce(json_agg(json_build_object(
          'itemKey', d.item_key, 'sourceRevision', d.source_revision, 'state', d.state
        ) order by d.created_at, d.id), '[]'::json)
        from clarify_decisions d
        where d.user_id = ${userId} and d.contract_id = c.id
          and d.source_revision = latest.source ->> 'revision'
      ) as decisions
    from contracts c
    cross join lateral (
      select a.id, a.result_json -> 'source' as source
      from analyses a
      where a.contract_id = c.id
      order by a.created_at desc, a.id desc
      limit 1
    ) latest
    join analyses a on a.id = latest.id
    where c.user_id = ${userId}
      and lower(latest.source ->> 'contract_id') = lower(c.id::text)
      and exists (
        select 1 from clarify_decisions d
        where d.user_id = ${userId} and d.contract_id = c.id
          and d.state = ${state}::text
          and d.source_revision = latest.source ->> 'revision'
      )
  `;
  return rows
    .filter((row) => hasAttachedClarifyDecision(row.id, row.resultJson, row.decisions, state))
    .map((row) => row.id);
}

export async function listContractsByUserId(
  userId: string,
  pagination?: PaginationOptions,
  standalone = false,
  search: string | null = null,
  filters: ContractListFilters = {},
): Promise<PaginatedResult<ContractListItemRecord>> {
  await ensureSchema();

  const { limit, offset } = clampPagination(pagination);
  // A search or a filter covers every contract the owner has, so either ignores the standalone
  // filter. A search matches titles; once it is long enough, it also matches the owner's own words
  // about a contract (decisions on its "Before you sign" items and its notes), what its latest
  // analysis flagged (its findings and the questions it said to ask) and its text.
  const pattern = search ? `%${escapeLikePattern(search)}%` : null;
  const searchText = search !== null && searchesContractText(search);
  const standaloneOnly = standalone && pattern === null && !hasContractListFilters(filters);
  // Only the presets' own values reach the SQL, whatever the caller passed.
  const status = filters.status ? CONTRACT_STATUS_FILTERS[filters.status].status : null;
  const addedDays = filters.added ? CONTRACT_ADDED_FILTERS[filters.added].days : null;
  const decisionState = filters.decisions
    ? CONTRACT_DECISION_FILTERS[filters.decisions].state
    : null;
  const decisionMatches = decisionState
    ? await contractIdsWithAttachedDecision(userId, decisionState)
    : null;
  if (decisionMatches?.length === 0) return { data: [], total: 0, limit, offset };
  // A uuid[] literal ('{id,id}'): the template takes only primitives, and the ids are PostgreSQL's
  // own uuid text, so they need no quoting.
  const decisionIds = decisionMatches ? `{${decisionMatches.join(",")}}` : null;

  // Both queries share one predicate. `own` says whether the owner's decisions or notes on a
  // contract match; every subquery is scoped by owner as well as contract, and decisions from
  // earlier analyses count, because they are still the owner's words. The owner's words are checked
  // before the contract text, so a contract they match skips the text scan. `ana` says whether the
  // latest analysis's findings (type or explanation) or questions to ask match: only those
  // human-readable strings, never quotations, locations or other JSON, and only in arrays, so an
  // older or malformed analysis simply doesn't match. A contract it matches skips the text scan too.
  // The page is chosen first, and counted in the same pass (count(*) over () sees every matching
  // contract before the limit applies); only then is the text that matched picked for each row (the
  // decision, the notes field, the analysis's finding or question, or the contract text) and one
  // excerpt cut from it, so long text is read for at most one page of rows and only the bounded
  // excerpt leaves the database. The excerpt finds the match with lower() on both sides, as ILIKE
  // compares, and is widened only when the search itself is longer than the usual excerpt.
  const { rows } = await sql<ContractListRow & { totalCount: number }>`
      select
        page.id,
        page."userId",
        page."projectId",
        page.title,
        page.status,
        page."createdAt",
        page."updatedAt",
        page."projectTitle",
        page."matchIn",
        page."totalCount",
        hit.state as "decisionState",
        hit.field as "notesField",
        case when hit.source is not null then (
          select
            case when w.start > 1 then '…' else '' end
            || btrim(regexp_replace(substring(hit.source from w.start for w.width), '[[:space:]]+', ' ', 'g'))
            || case when w.start + w.width <= w.total then '…' else '' end
          from (
            select
              greatest(1, least(m.pos - (m.width - m.term_length) / 2, m.total - m.width + 1)) as start,
              m.width,
              m.total
            from (
              select
                strpos(lower(hit.source), lower(${search}::text)) as pos,
                char_length(${search}::text) as term_length,
                greatest(${CONTRACT_SEARCH_EXCERPT_LENGTH}::integer, char_length(${search}::text)) as width,
                char_length(hit.source) as total
            ) m
          ) w
        ) end as snippet
      from (
        select
          c.id,
          c.user_id as "userId",
          c.project_id as "projectId",
          c.title,
          c.status,
          c.created_at as "createdAt",
          c.updated_at as "updatedAt",
          p.title as "projectTitle",
          c.text_content,
          case
            when ${pattern}::text is null then null
            when c.title ilike ${pattern}::text escape '\\' then 'title'
            when own.in_decision then 'decision'
            when own.in_notes then 'notes'
            when ana.in_finding then 'finding'
            when ana.in_question then 'question'
            else 'text'
          end as "matchIn",
          count(*) over ()::integer as "totalCount"
        from contracts c
        left join projects p on p.id = c.project_id and p.user_id = ${userId}
        cross join lateral (
          select
            ${searchText}::boolean and exists (
              select 1 from clarify_decisions d
              where d.user_id = ${userId} and d.contract_id = c.id
                and (d.reason ilike ${pattern}::text escape '\\' or d.item_label ilike ${pattern}::text escape '\\')
            ) as in_decision,
            ${searchText}::boolean and exists (
              select 1 from contract_notes n
              where n.user_id = ${userId} and n.contract_id = c.id
                and (n.acceptance_reasons ilike ${pattern}::text escape '\\' or n.open_questions ilike ${pattern}::text escape '\\')
            ) as in_notes
        ) own
        left join lateral (
          select
            exists (
              select 1
              from jsonb_array_elements(
                case when jsonb_typeof(latest.result_json -> 'red_flags') = 'array'
                  then latest.result_json -> 'red_flags' else '[]'::jsonb end
              ) f
              where jsonb_typeof(f) = 'object'
                and (
                  (jsonb_typeof(f -> 'type') = 'string' and f ->> 'type' ilike ${pattern}::text escape '\\')
                  or (jsonb_typeof(f -> 'explanation') = 'string' and f ->> 'explanation' ilike ${pattern}::text escape '\\')
                )
            ) as in_finding,
            exists (
              select 1
              from jsonb_array_elements(
                case when jsonb_typeof(latest.result_json -> 'next_actions' -> 'questions_to_ask') = 'array'
                  then latest.result_json -> 'next_actions' -> 'questions_to_ask' else '[]'::jsonb end
              ) q
              where jsonb_typeof(q) = 'string' and q #>> '{}' ilike ${pattern}::text escape '\\'
            ) as in_question
          from (
            select a.result_json
            from analyses a
            where a.contract_id = c.id
            order by a.created_at desc, a.id desc
            limit 1
          ) latest
          where ${searchText}::boolean
        ) ana on true
        where c.user_id = ${userId}
          and (${standaloneOnly} = false or c.project_id is null)
          and (
            ${pattern}::text is null
            or c.title ilike ${pattern}::text escape '\\'
            or own.in_decision
            or own.in_notes
            or ana.in_finding
            or ana.in_question
            or (${searchText}::boolean and c.text_content ilike ${pattern}::text escape '\\')
          )
          and (${status}::text is null or c.status = ${status}::text)
          and (${addedDays}::integer is null or c.created_at >= now() - make_interval(days => ${addedDays}::integer))
          -- The contracts whose page shows a decision in the filter's state on an item, chosen
          -- above by the page's own matcher; null when the list isn't filtered by decisions.
          and (${decisionIds}::text is null or c.id = any(${decisionIds}::uuid[]))
        order by c.created_at desc, c.id desc
        limit ${limit} offset ${offset}
      ) page
      -- The text an excerpt is cut from: the most recently updated matching decision (its reason
      -- when that matched, else its saved item label), the matching notes field (reasons first), the
      -- latest analysis's first matching finding in stored order (its explanation when that matched,
      -- else its type) or first matching question, or the contract text. At most one branch applies
      -- to a row.
      left join lateral (
        (
          select
            d.state,
            null::text as field,
            case when d.reason ilike ${pattern}::text escape '\\' then d.reason else d.item_label end as source
          from clarify_decisions d
          where page."matchIn" = 'decision'
            and d.user_id = ${userId} and d.contract_id = page.id
            and (d.reason ilike ${pattern}::text escape '\\' or d.item_label ilike ${pattern}::text escape '\\')
          order by d.updated_at desc, d.id desc
          limit 1
        )
        union all
        select
          null::text,
          case when n.acceptance_reasons ilike ${pattern}::text escape '\\' then 'acceptance_reasons' else 'open_questions' end,
          case when n.acceptance_reasons ilike ${pattern}::text escape '\\' then n.acceptance_reasons else n.open_questions end
        from contract_notes n
        where page."matchIn" = 'notes' and n.user_id = ${userId} and n.contract_id = page.id
        union all
        (
          select
            null::text,
            null::text,
            case when jsonb_typeof(f.value -> 'explanation') = 'string' and f.value ->> 'explanation' ilike ${pattern}::text escape '\\'
              then f.value ->> 'explanation' else f.value ->> 'type' end
          from (
            select a.result_json
            from analyses a
            where page."matchIn" = 'finding' and a.contract_id = page.id
            order by a.created_at desc, a.id desc
            limit 1
          ) latest
          cross join lateral jsonb_array_elements(
            case when jsonb_typeof(latest.result_json -> 'red_flags') = 'array'
              then latest.result_json -> 'red_flags' else '[]'::jsonb end
          ) with ordinality as f(value, position)
          where jsonb_typeof(f.value) = 'object'
            and (
              (jsonb_typeof(f.value -> 'type') = 'string' and f.value ->> 'type' ilike ${pattern}::text escape '\\')
              or (jsonb_typeof(f.value -> 'explanation') = 'string' and f.value ->> 'explanation' ilike ${pattern}::text escape '\\')
            )
          order by f.position
          limit 1
        )
        union all
        (
          select null::text, null::text, q.value #>> '{}'
          from (
            select a.result_json
            from analyses a
            where page."matchIn" = 'question' and a.contract_id = page.id
            order by a.created_at desc, a.id desc
            limit 1
          ) latest
          cross join lateral jsonb_array_elements(
            case when jsonb_typeof(latest.result_json -> 'next_actions' -> 'questions_to_ask') = 'array'
              then latest.result_json -> 'next_actions' -> 'questions_to_ask' else '[]'::jsonb end
          ) with ordinality as q(value, position)
          where jsonb_typeof(q.value) = 'string' and q.value #>> '{}' ilike ${pattern}::text escape '\\'
          order by q.position
          limit 1
        )
        union all
        select null::text, null::text, page.text_content
        where page."matchIn" = 'text'
      ) hit on true
      order by page."createdAt" desc, page.id desc
    `;

  // An empty page past the end carries no count; only then is the predicate counted on its own.
  const countMatching = async () =>
    (
      await sql<{ count: number }>`
      select count(*)::integer as count
      from contracts c
      cross join lateral (
        select
          ${searchText}::boolean and exists (
            select 1 from clarify_decisions d
            where d.user_id = ${userId} and d.contract_id = c.id
              and (d.reason ilike ${pattern}::text escape '\\' or d.item_label ilike ${pattern}::text escape '\\')
          ) as in_decision,
          ${searchText}::boolean and exists (
            select 1 from contract_notes n
            where n.user_id = ${userId} and n.contract_id = c.id
              and (n.acceptance_reasons ilike ${pattern}::text escape '\\' or n.open_questions ilike ${pattern}::text escape '\\')
          ) as in_notes
      ) own
      left join lateral (
        select
          exists (
            select 1
            from jsonb_array_elements(
              case when jsonb_typeof(latest.result_json -> 'red_flags') = 'array'
                then latest.result_json -> 'red_flags' else '[]'::jsonb end
            ) f
            where jsonb_typeof(f) = 'object'
              and (
                (jsonb_typeof(f -> 'type') = 'string' and f ->> 'type' ilike ${pattern}::text escape '\\')
                or (jsonb_typeof(f -> 'explanation') = 'string' and f ->> 'explanation' ilike ${pattern}::text escape '\\')
              )
          ) as in_finding,
          exists (
            select 1
            from jsonb_array_elements(
              case when jsonb_typeof(latest.result_json -> 'next_actions' -> 'questions_to_ask') = 'array'
                then latest.result_json -> 'next_actions' -> 'questions_to_ask' else '[]'::jsonb end
            ) q
            where jsonb_typeof(q) = 'string' and q #>> '{}' ilike ${pattern}::text escape '\\'
          ) as in_question
        from (
          select a.result_json
          from analyses a
          where a.contract_id = c.id
          order by a.created_at desc, a.id desc
          limit 1
        ) latest
        where ${searchText}::boolean
      ) ana on true
      where c.user_id = ${userId}
        and (${standaloneOnly} = false or c.project_id is null)
        and (
          ${pattern}::text is null
          or c.title ilike ${pattern}::text escape '\\'
          or own.in_decision
          or own.in_notes
          or ana.in_finding
          or ana.in_question
          or (${searchText}::boolean and c.text_content ilike ${pattern}::text escape '\\')
        )
        and (${status}::text is null or c.status = ${status}::text)
        and (${addedDays}::integer is null or c.created_at >= now() - make_interval(days => ${addedDays}::integer))
        -- The same decision predicate as the page query's.
        and (${decisionIds}::text is null or c.id = any(${decisionIds}::uuid[]))
    `
    ).rows[0]?.count ?? 0;
  const total = rows[0] ? rows[0].totalCount : offset > 0 ? await countMatching() : 0;

  return {
    data: rows.map((row): ContractListItemRecord => {
      const { matchIn, snippet, decisionState, notesField, totalCount, ...item } = row;
      const match = contractSearchMatch(row);
      return match ? { ...item, match } : item;
    }),
    total,
    limit,
    offset,
  };
}

/** The earlier draft a contract revises (migration 026), or null when it has none or it was deleted. */
export type ContractRevisionLink = { id: string; title: string };

/** The earlier draft on a contract's page: the link plus the party the owner confirmed on it. */
export type ContractEarlierDraftRecord = ContractRevisionLink & { confirmedParty: string | null };

/** A later contract created as a revised draft of this one. */
export type ContractRevisedByRecord = { id: string; title: string; createdAt: string };

/** "Revised by" lists at most this many later drafts, oldest first. */
export const MAX_REVISED_BY = 20;

export type CreatedContractRecord = ContractSummaryRecord & {
  revisionOf: ContractRevisionLink | null;
};

/**
 * Create a draft contract. `revisionOf` links it to the owner's earlier draft it revises: the link
 * is checked and set in the insert itself and never changes afterwards (there is no update path),
 * so another user's contract and a missing one both throw EarlierDraftNotFoundError.
 */
export async function createContractForUser(input: {
  userId: string;
  title: string;
  projectId?: string | null;
  revisionOf?: string | null;
}): Promise<CreatedContractRecord> {
  await ensureSchema();

  const validatedProjectId: string | null = input.projectId ?? null;
  const revisionOf: string | null = input.revisionOf ?? null;

  // The insert checks the project's ownership itself (checked_owner below), so there is no separate
  // pre-check; when it inserts nothing, the branch after it tells a missing project apart.
  // Owner-rooted inserts share-lock the owner's application_users row; see deleteAccountForUser.
  // The destination project (when set) is share-locked before the earlier draft, matching
  // deleteProjectForUser's lock order (projects, then cascading contracts) so the two can't
  // deadlock. Both are read through the locked owner so the owner is always locked first, in
  // deleteAccountForUser's order.
  let rows: CreatedContractRecord[];
  try {
    ({ rows } = await sql<CreatedContractRecord>`
      with owner as materialized (
        select id
        from application_users
        where id = ${input.userId}
        for share
      ),
      project_lock as materialized (
        select p.id
        from owner o
        join projects p on p.user_id = o.id
        where ${validatedProjectId}::uuid is not null
          and p.id = ${validatedProjectId}::uuid
        for share of p
      ),
      checked_owner as materialized (
        select o.id, p.id as project_id
        from owner o
        left join project_lock p on true
        where ${validatedProjectId}::uuid is null or p.id is not null
      ),
      earlier as materialized (
        select c.id, c.title
        from checked_owner o
        join contracts c on c.user_id = o.id
        where ${revisionOf}::uuid is not null
          and c.id = ${revisionOf}::uuid
        for share of c
      ),
      inserted as (
        insert into contracts (
          user_id,
          project_id,
          title,
          status,
          revision_of
        )
        select o.id, o.project_id, ${input.title}, 'DRAFT', (select id from earlier)
        from checked_owner o
        where ${revisionOf}::uuid is null or exists (select 1 from earlier)
        returning
          id,
          user_id,
          project_id,
          title,
          status,
          revision_of,
          created_at,
          updated_at
      )
      select
        i.id,
        i.user_id as "userId",
        i.project_id as "projectId",
        i.title,
        i.status,
        case when e.id is null then null else json_build_object('id', e.id, 'title', e.title) end
          as "revisionOf",
        i.created_at as "createdAt",
        i.updated_at as "updatedAt"
      from inserted i
      left join earlier e on e.id = i.revision_of
    `);
  } catch (error) {
    // The project or the earlier draft was deleted between its check and the insert.
    if ((error as { code?: string }).code === "23503") {
      const constraint = (error as { constraint?: string }).constraint;
      if (constraint === "contracts_revision_of_fkey") throw new EarlierDraftNotFoundError();
      if (constraint === "contracts_project_fk") throw new ProjectNotFoundError();
      // A driver that leaves the constraint out: the project is the one checked apart from the insert.
      if (constraint === undefined && validatedProjectId) throw new ProjectNotFoundError();
      if (constraint === undefined && revisionOf) throw new EarlierDraftNotFoundError();
    }
    throw error;
  }

  const created = rows[0];
  if (!created) {
    if (
      validatedProjectId &&
      !(await isProjectOwnedByUser(input.userId, validatedProjectId))
    ) {
      throw new ProjectNotFoundError();
    }
    // Without its owner row the owner's contracts are gone too, so the earlier draft is missing.
    if (revisionOf) throw new EarlierDraftNotFoundError();
    throw new Error("Failed to create contract");
  }

  return created;
}

// Stored coverage (contracts.analysis_coverage_json, migration 028) is trusted only for the text
// revision and the segmentation it was computed with. The key follows the limits that shape the
// segments; bump its version when contractAnalysisSegments itself changes.
const ANALYSIS_COVERAGE_KEY = `v1:${CONTRACT_ANALYSIS_LIMIT}:${MAX_ANALYSED_SECTIONS}`;

/** The text's identity as CONTRACT_CONTENT_REVISION and contracts.text_revision compute it. */
function contractTextRevision(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/** What contracts.analysis_coverage_json holds for `text`: counts and offsets only, never text. */
function storedAnalysisCoverage(
  text: string,
  revision = contractTextRevision(text),
): AnalysisCoverage & { key: string; revision: string } {
  return {
    key: ANALYSIS_COVERAGE_KEY,
    revision,
    ...analysisCoverageOf(contractAnalysisSegments(text)),
  };
}

function parseStoredCoverage(value: unknown): AnalysisCoverage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { characterCount, sectionCount, analysedSectionCount, uncoveredFrom } =
    value as Record<string, unknown>;
  const isCount = (count: unknown): count is number =>
    Number.isSafeInteger(count) && (count as number) >= 0;
  if (
    !isCount(characterCount) ||
    !isCount(sectionCount) ||
    !isCount(analysedSectionCount) ||
    !(uncoveredFrom === null || isCount(uncoveredFrom))
  ) {
    return null;
  }
  return { characterCount, sectionCount, analysedSectionCount, uncoveredFrom };
}

export async function getContractByIdForUser(
  userId: string,
  contractId: string,
  analysisOffset = 0,
): Promise<ContractRecord | null> {
  await ensureSchema();

  // The warning and coverage belong to the active text (the warning is saved with it by each
  // upload), so the page can show them before any analysis exists. The text itself stays out of
  // this response. Coverage is read as stored with the text; only a contract without a current
  // stored coverage (one uploaded before migration 028) is counted here, and its text is read
  // only when it is longer than one section, to count its sections, then the result is stored.
  // The three reads are owner-scoped and independent, so they run together.
  const [{ rows: contractRows }, analysisRows, { rows: revisedBy }] = await Promise.all([
    sql<
      ContractSummaryRecord &
        ContractJurisdictionRecord &
        ContractPartyRecord & {
          extractionWarning: string | null;
          storedCoverage: unknown;
          characterCount: number | null;
          sectionedText: string | null;
          textRevision: string | null;
          revisionOf: ContractEarlierDraftRecord | null;
        }
    >`
      select
        c.id,
        c.user_id as "userId",
        c.project_id as "projectId",
        c.title,
        c.status,
        c.extraction_warning as "extractionWarning",
        case when k.cached then c.analysis_coverage_json end as "storedCoverage",
        case when not k.cached
          then coalesce(char_length(c.text_content), 0)::integer
        end as "characterCount",
        case
          when not k.cached and char_length(c.text_content) > ${CONTRACT_ANALYSIS_LIMIT}::integer
            then c.text_content
        end as "sectionedText",
        case
          when not k.cached and char_length(c.text_content) > ${CONTRACT_ANALYSIS_LIMIT}::integer
            then c.text_revision
        end as "textRevision",
        c.confirmed_jurisdiction as "confirmedJurisdiction",
        c.jurisdiction_confirmed_at as "jurisdictionConfirmedAt",
        c.confirmed_party as "confirmedParty",
        c.party_confirmed_at as "partyConfirmedAt",
        c.created_at as "createdAt",
        c.updated_at as "updatedAt",
        (
          select json_build_object('id', e.id, 'title', e.title, 'confirmedParty', e.confirmed_party)
          from contracts e
          where e.id = c.revision_of
            and e.user_id = c.user_id
        ) as "revisionOf"
      from contracts c
      cross join lateral (
        select coalesce(
          c.analysis_coverage_json->>'key' = ${ANALYSIS_COVERAGE_KEY}::text
            and c.analysis_coverage_json->>'revision' = c.text_revision,
          false
        ) as cached
      ) k
      where c.id = ${contractId}
        and c.user_id = ${userId}
      limit 1
    `,
    fetchAnalysisRowsByContractId(userId, contractId, analysisOffset),
    sql<ContractRevisedByRecord>`
      select id, title, created_at as "createdAt"
      from contracts
      where revision_of = ${contractId}
        and user_id = ${userId}
      order by created_at asc, id asc
      limit ${MAX_REVISED_BY}
    `,
  ]);

  const row = contractRows[0];
  if (!row) {
    return null;
  }
  const { storedCoverage, characterCount, sectionedText, textRevision, ...contract } = row;
  const analysisCoverage =
    parseStoredCoverage(storedCoverage) ??
    (await countAnalysisCoverage(userId, contractId, characterCount, sectionedText, textRevision));

  const analyses = analysisRows.slice(0, 50).map(mapAnalysisRow);
  // The first page's first row is the latest analysis, the only one whose result it holds.
  const latestRecord =
    contract.projectId && clampPagination({ offset: analysisOffset }).offset === 0
      ? ProjectContextRecordSchema.safeParse(analyses[0]?.resultJson?.project_context)
      : null;
  const projectContextChange =
    contract.projectId && latestRecord?.success
      ? await getProjectContextChange(
          userId,
          contract.projectId,
          latestRecord.data,
          analyses[0]?.createdAt ?? null,
        )
      : null;

  return {
    ...contract,
    analysisCoverage,
    analyses,
    analysesHasMore: analysisRows.length > 50,
    revisedBy,
    projectContextChange,
  };
}

/**
 * How the project's context documents differ from what an analysis's `project_context` record says
 * it read, or null when they don't. Context documents are only ever added or deleted, so:
 *
 * - removed: documents the record lists by id that are no longer in the project (titles from the
 *   record). Deleting a document the analysis never read (counted in `notRead`) is no change.
 * - added: readable documents (non-blank text, as `getProjectContextForAnalysis` reads them) the
 *   record doesn't list that sort ahead of its oldest listed document still in the project, in the
 *   prompt's order (`created_at desc, id desc`). The listed documents were a prefix of that order,
 *   so this skips the ones counted in `notRead` and catches one added while the analysis ran. When
 *   none of the listed documents is left (or it listed none), position can't tell those apart:
 *   every readable unlisted document created after the analysis (`analyzedAt`) is added, and of the
 *   older ones, those beyond the `notRead` count.
 *
 * One owner-scoped query. It reads only ids, dates and whether each text is blank, never returning
 * the text. Listed documents were read, so their text isn't checked; any other is checked on its
 * first 256 characters, and trimmed whole only when those are all spaces.
 */
export async function getProjectContextChange(
  userId: string,
  projectId: string,
  record: ProjectContextRecord,
  analyzedAt: string | Date | null,
): Promise<ProjectContextChange | null> {
  // Only an id shaped like one of ours can name a document; anything else is left out of both counts.
  const listed = record.documents.filter((document) => isUuid(document.id));
  // A uuid[] literal: the template takes only primitives, and the ids are checked UUIDs.
  const listedIds = `{${[...new Set(listed.map((document) => document.id!.toLowerCase()))].join(",")}}`;
  const analyzedAtDate = analyzedAt ? new Date(analyzedAt) : null;
  const after =
    analyzedAtDate && !Number.isNaN(analyzedAtDate.getTime())
      ? analyzedAtDate.toISOString()
      : null;
  const { rows } = await sql<{
    presentIds: string[];
    addedAhead: number;
    unlistedAfter: number;
    unlistedBefore: number;
    hasBoundary: boolean;
  }>`
    with docs as (
      select
        cd.id,
        cd.created_at,
        cd.id = any(${listedIds}::uuid[]) as listed,
        -- Readable as getProjectContextForAnalysis reads it (btrim strips spaces only). left() fetches
        -- just the start of a long stored text, so the whole text is trimmed only when that is blank.
        case
          when cd.id = any(${listedIds}::uuid[]) then true
          when left(cd.extracted_text, 256) ~ '[^ ]' then true
          else nullif(btrim(cd.extracted_text), '') is not null
        end as readable
      from context_documents cd
      inner join projects p on p.id = cd.project_id
      where cd.project_id = ${projectId}
        and p.user_id = ${userId}
    ),
    boundary as (
      select created_at, id
      from docs
      where listed
      order by created_at asc, id asc
      limit 1
    )
    select
      coalesce(array_agg(d.id::text) filter (where d.listed), '{}') as "presentIds",
      (count(*) filter (
        where d.readable and not d.listed
          and (b.id is null or (d.created_at, d.id) > (b.created_at, b.id))
      ))::integer as "addedAhead",
      (count(*) filter (
        where d.readable and not d.listed
          and ${after}::timestamptz is not null and d.created_at > ${after}::timestamptz
      ))::integer as "unlistedAfter",
      (count(*) filter (
        where d.readable and not d.listed
          and (${after}::timestamptz is null or d.created_at <= ${after}::timestamptz)
      ))::integer as "unlistedBefore",
      coalesce(bool_or(b.id is not null), false) as "hasBoundary"
    from docs d
    left join boundary b on true
  `;
  const row = rows[0];
  const present = new Set((row?.presentIds ?? []).map((id) => id.toLowerCase()));
  const removed = listed.flatMap((document) =>
    present.has(document.id!.toLowerCase())
      ? []
      : [{ id: document.id!, title: document.title }],
  );
  const added = row
    ? row.hasBoundary
      ? row.addedAhead
      : row.unlistedAfter + Math.max(0, row.unlistedBefore - record.notRead)
    : 0;
  return added > 0 || removed.length > 0 ? { added, removed } : null;
}

/**
 * Coverage for a contract without a current stored one. A text longer than one section is
 * segmented, and the result is stored for its revision (only while that is still the contract's
 * text), so the next read skips the text. Storing is best effort: the page never fails on it.
 */
async function countAnalysisCoverage(
  userId: string,
  contractId: string,
  characterCount: number | null,
  sectionedText: string | null,
  textRevision: string | null,
): Promise<AnalysisCoverage> {
  if (characterCount === null) {
    // A stored coverage carried the current key and revision but was malformed: count afresh.
    const { rows } = await sql<{ text: string | null }>`
      select text_content as text from contracts where id = ${contractId} and user_id = ${userId}
    `;
    const text = rows[0]?.text ?? "";
    return analysisCoverageOf(contractAnalysisSegments(text));
  }
  const coverage = await contractAnalysisCoverage(characterCount, () => sectionedText ?? "");
  if (sectionedText !== null && textRevision) {
    const stored = { key: ANALYSIS_COVERAGE_KEY, revision: textRevision, ...coverage };
    try {
      await sql`
        update contracts
        set analysis_coverage_json = ${JSON.stringify(stored)}::jsonb
        where id = ${contractId}
          and user_id = ${userId}
          and text_revision = ${textRevision}
      `;
    } catch (error) {
      console.error(
        "Storing a contract's analysis coverage failed:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return coverage;
}

export type ContractMetaRecord = ContractSummaryRecord & {
  /** Whether the stored text has a non-whitespace character; uploads refuse such a contract. */
  hasText: boolean;
};

// Lightweight read for callers that need only contract metadata (e.g. the upload route reads
// projectId/title and whether it already has text). Avoids transferring text_content and
// scanning/hydrating every analysis row.
export async function getContractMetaForUser(
  userId: string,
  contractId: string,
): Promise<ContractMetaRecord | null> {
  await ensureSchema();

  const { rows } = await sql<ContractMetaRecord>`
    select
      id,
      user_id as "userId",
      project_id as "projectId",
      title,
      status,
      created_at as "createdAt",
      updated_at as "updatedAt",
      (text_content ~ '[^[:space:]]') is true as "hasText"
    from contracts
    where id = ${contractId}
      and user_id = ${userId}
    limit 1
  `;

  return rows[0] ?? null;
}

// Identity of the stored text, matching contractSourceRevision. Chat receipts and the source viewer
// use it; updated_at also moves on analysis and project-context changes, so it stays the analysis
// concurrency revision only.
const CONTRACT_CONTENT_REVISION = `'sha256:' || encode(digest(convert_to(coalesce(text_content, ''), 'UTF8'), 'sha256'), 'hex')`;
// The same identity as stored with the text (migration 028's trigger keeps text_revision equal to
// the expression above whenever the text is written); the expression covers a row without one.
export const CONTRACT_TEXT_REVISION = `coalesce(text_revision, ${CONTRACT_CONTENT_REVISION})`;
const CONTRACT_UPDATED_REVISION = `to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;

export type ChatContractSummaryRecord = {
  revision: string;
  id: string;
  title: string;
  status: string;
  projectId: string | null;
  /** The driver parses timestamptz into a Date, which is not a JSON value a tool may return. */
  updatedAt: Date;
  characterCount: number;
  extractionWarning: string | null;
};

/**
 * The contract a saved chat is about: only what the chat's system note names (never its text,
 * which the model reads through read_contract). The jurisdiction is the owner's confirmed one;
 * a proposed jurisdiction is never included.
 */
export type ChatFocusContractRecord = {
  id: string;
  title: string;
  confirmedJurisdiction: string | null;
};

/** The owner's contract for a chat's focus, or null when it is missing or another user's. */
export async function getChatFocusContractForUser(
  userId: string,
  contractId: string,
): Promise<ChatFocusContractRecord | null> {
  await ensureSchema();
  const { rows } = await sql<ChatFocusContractRecord>`
    select id, title, confirmed_jurisdiction as "confirmedJurisdiction"
    from contracts
    where id = ${contractId}
      and user_id = ${userId}
    limit 1
  `;
  return rows[0] ?? null;
}

/*
 * The contract a saved thread is about is the `focusContractId` on its earliest user message that
 * carries one, so a later turn naming another id never moves it. chat_threads.focus_contract_id
 * stores exactly that text. While a first focused task is in progress, the pending user message
 * supplies its focus. Migration 028's triggers on chat_messages recompute it by the same rule
 * whenever a message that could decide it is written or removed. Both a thread's restored focus
 * and a contract's chat list read the column, so the two cannot disagree.
 */

/**
 * The focus a saved thread took from its stored turns: the contract id on its earliest focused
 * user message, and that contract while the owner still has it (null once it was deleted). Null
 * when the thread has no focus, or is missing or another user's.
 */
export async function getChatThreadFocusForUser(
  userId: string,
  threadId: string,
): Promise<{
  contractId: string;
  contract: ChatFocusContractRecord | null;
} | null> {
  await ensureSchema();
  const { rows } = await sql.query<{
    contractId: string;
    id: string | null;
    title: string | null;
    confirmedJurisdiction: string | null;
  }>(
    `select
      t.focus_contract_id as "contractId",
      c.id,
      c.title,
      c.confirmed_jurisdiction as "confirmedJurisdiction"
    from chat_threads t
    left join contracts c
      on c.id::text = t.focus_contract_id
      and c.user_id = $1
    where t.id = $2
      and t.user_id = $1
      and t.focus_contract_id is not null`,
    [userId, threadId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    contractId: row.contractId,
    contract:
      row.id && row.title !== null
        ? {
            id: row.id,
            title: row.title,
            confirmedJurisdiction: row.confirmedJurisdiction,
          }
        : null,
  };
}

// Bounded listing for the chat agent's list_contracts tool: metadata only, newest first.
export async function listContractsForChat(
  userId: string,
  options: { offset?: number; query?: string } = {},
): Promise<{
  contracts: ChatContractSummaryRecord[];
  nextOffset: number | null;
}> {
  await ensureSchema();
  const limit = 50;
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const query = options.query?.trim() ?? "";

  const { rows } = await sql.query<ChatContractSummaryRecord>(
    `select
      id,
      title,
      status,
      ${CONTRACT_TEXT_REVISION} as revision,
      project_id as "projectId",
      updated_at as "updatedAt",
      coalesce(char_length(text_content), 0)::integer as "characterCount",
      extraction_warning as "extractionWarning"
    from contracts
    where user_id = $1
      and strpos(lower(title), lower($2)) > 0
    order by updated_at desc, id desc
    limit $3
    offset $4`,
    [userId, query, limit + 1, offset],
  );

  return {
    contracts: rows.slice(0, limit),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

export type ChatContractTextRecord = {
  revision: string;
  id: string;
  title: string;
  status: string;
  text: string | null;
  extractionWarning: string | null;
};

export type ChatContractRevisionRecord = {
  id: string;
  title: string;
  revision: string;
  updatedAt: string;
};

/** Lightweight owner-scoped contract identity and text revision for chat tool receipts. */
export async function getContractRevisionForUser(
  userId: string,
  contractId: string,
): Promise<ChatContractRevisionRecord | null> {
  await ensureSchema();

  const { rows } = await sql.query<ChatContractRevisionRecord>(
    `select
      id,
      title,
      ${CONTRACT_TEXT_REVISION} as revision,
      updated_at as "updatedAt"
    from contracts
    where id = $1
      and user_id = $2
    limit 1`,
    [contractId, userId],
  );

  return rows[0] ?? null;
}

// Owner-scoped text read for the chat agent's read_contract tool.
export async function getContractTextForUser(
  userId: string,
  contractId: string,
): Promise<ChatContractTextRecord | null> {
  await ensureSchema();

  const { rows } = await sql.query<ChatContractTextRecord>(
    `select
      id,
      title,
      status,
      ${CONTRACT_TEXT_REVISION} as revision,
      text_content as "text",
      extraction_warning as "extractionWarning"
    from contracts
    where id = $1
      and user_id = $2
    limit 1`,
    [contractId, userId],
  );

  return rows[0] ?? null;
}

/** Offsets are Unicode code points, matching PostgreSQL substring/char_length. */
export async function getContractWindowForUser(
  userId: string,
  contractId: string,
  offset: number,
) {
  await ensureSchema();
  const start = Math.max(0, Math.min(2_000_000, Math.trunc(offset)));
  const { rows } = await sql.query<
    ChatContractTextRecord & { characterCount: number }
  >(
    `SELECT id, title, status,
      ${CONTRACT_TEXT_REVISION} AS revision,
      substring(text_content FROM $3::integer FOR 12000) AS text,
      coalesce(char_length(text_content), 0)::integer AS "characterCount",
      extraction_warning AS "extractionWarning"
    FROM contracts WHERE id = $1 AND user_id = $2 LIMIT 1`,
    [contractId, userId, start + 1],
  );
  return rows[0] ?? null;
}

/**
 * One owner-scoped snapshot; a changed revision never returns replacement text.
 *
 * A highlight needs the analysed revision and an exact quote at the citation's offsets, which bind
 * it to this contract's text. It is deliberately not limited to the segments sent for analysis:
 * citations only come from stored reports, where verifyQuote already checked them against those
 * segments, and the segment layout has changed (head and tail, then selected middle passages, then
 * consecutive sections), so a window check would drop highlights from older reports.
 */
export async function getContractSourceForUser(input: {
  userId: string;
  contractId: string;
  offset: number;
  revision: string | null;
  analysisId?: string;
  citation?: SourceCitation;
}): Promise<{
  revision: string;
  text: string | null;
  totalCharacters: number;
  extractionWarning: string | null;
  highlightMatches: boolean;
} | null> {
  await ensureSchema();
  const { rows } = await sql.query<{
    revision: string;
    text: string | null;
    totalCharacters: number;
    extractionWarning: string | null;
    highlightMatches: boolean;
  }>(`
    WITH source AS MATERIALIZED (
      SELECT text_content, extraction_warning,
        ${CONTRACT_TEXT_REVISION} AS revision,
        coalesce(char_length(text_content), 0)::integer AS total
      FROM contracts c WHERE c.id = $1 AND c.user_id = $2
        AND ($8::uuid IS NULL OR EXISTS (
          SELECT 1 FROM analyses a WHERE a.id = $8 AND a.contract_id = c.id
        ))
    )
    SELECT revision, total AS "totalCharacters", extraction_warning AS "extractionWarning",
      CASE WHEN $3::text IS NULL OR revision = $3
        THEN coalesce(substring(text_content FROM $4::integer + 1 FOR ${SOURCE_PAGE_SIZE}), '')
        ELSE NULL END AS text,
      coalesce(revision = $3 AND $5::integer >= 0 AND $6::integer > $5
        AND $6 <= total AND $6 - $5 <= ${MAX_EVIDENCE_QUOTE}
        AND substring(text_content FROM $5::integer + 1 FOR $6::integer - $5::integer) = $7,
        false) AS "highlightMatches"
    FROM source`, [
    input.contractId, input.userId, input.revision, input.offset,
    input.citation?.start ?? null, input.citation?.end ?? null,
    input.citation?.quote ?? null, input.analysisId ?? null,
  ]);
  return rows[0] ?? null;
}

/**
 * `getContractSourceForUser`'s highlightMatches, decided from a page it already returned (read
 * without a citation) when the citation lies inside that page: the requested revision is the
 * page's, the offsets are in order, inside the text and at most MAX_EVIDENCE_QUOTE apart, and the
 * quotation is exactly the page's text between them, in code points. undefined when the citation
 * reaches outside the page, so only that query can tell.
 */
export function citationMatchesSourcePage(
  citation: SourceCitation,
  revision: string | null,
  offset: number,
  page: { revision: string; text: string | null; totalCharacters: number },
): boolean | undefined {
  if (
    revision === null ||
    page.revision !== revision ||
    page.text === null ||
    !(citation.start >= 0) ||
    !(citation.end > citation.start) ||
    citation.end > page.totalCharacters ||
    citation.end - citation.start > MAX_EVIDENCE_QUOTE
  ) {
    return false;
  }
  const characters = Array.from(page.text);
  if (citation.start < offset || citation.end > offset + characters.length) return undefined;
  return (
    characters.slice(citation.start - offset, citation.end - offset).join("") === citation.quote
  );
}

export type ContractAnalysisGate = {
  status: string;
  hasText: boolean;
  latestAnalysisId: string | null;
};

export type ContractWithLatestAnalysisRecord = ContractSummaryRecord & {
  text: string | null;
  extractionWarning: string | null;
  /** Passed to the analysis as its region; null keeps regional comparisons withheld. */
  confirmedJurisdiction: string | null;
  revision: string;
  latestAnalysis: { id: string } | null;
};

// Idempotency probe for POST /analyze. Status, a non-empty-text flag, and the latest analysis id
// are enough to return "already exists". The contract body and result_json stay in the database.
export async function getContractAnalysisGateForUser(
  userId: string,
  contractId: string,
): Promise<ContractAnalysisGate | null> {
  await ensureSchema();

  const { rows } = await sql<ContractAnalysisGate>`
    select
      c.status,
      (c.text_content ~ '[^[:space:]]') is true as "hasText",
      latest.id as "latestAnalysisId"
    from contracts c
    left join lateral (
      select a.id
      from analyses a
      where a.contract_id = c.id
      order by a.created_at desc, a.id desc
      limit 1
    ) latest on true
    where c.id = ${contractId}
      and c.user_id = ${userId}
    limit 1
  `;

  return rows[0] ?? null;
}

// Text plus revision for a run that is about to call the model. The latest analysis id is only
// the race re-check (a result may have landed after the gate); its JSON is not loaded.
export async function getContractWithLatestAnalysisForUser(
  userId: string,
  contractId: string,
): Promise<ContractWithLatestAnalysisRecord | null> {
  await ensureSchema();

  const { rows } = await sql<
    ContractSummaryRecord & {
      text: string | null;
      extractionWarning: string | null;
      confirmedJurisdiction: string | null;
      revision: string;
      analysisId: string | null;
    }
  >`
    select
      c.id,
      c.user_id as "userId",
      c.project_id as "projectId",
      c.title,
      c.status,
      c.text_content as "text",
      c.extraction_warning as "extractionWarning",
      c.confirmed_jurisdiction as "confirmedJurisdiction",
      to_char(
        c.updated_at at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US'
      ) as "revision",
      c.created_at as "createdAt",
      c.updated_at as "updatedAt",
      latest.id as "analysisId"
    from contracts c
    left join lateral (
      select a.id
      from analyses a
      where a.contract_id = c.id
      order by a.created_at desc, a.id desc
      limit 1
    ) latest on true
    where c.id = ${contractId}
      and c.user_id = ${userId}
    limit 1
  `;

  const row = rows[0];
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    title: row.title,
    status: row.status,
    text: row.text,
    extractionWarning: row.extractionWarning,
    confirmedJurisdiction: row.confirmedJurisdiction,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    latestAnalysis: row.analysisId ? { id: row.analysisId } : null,
  };
}

export type ContractWithLatestAnalysisResultRecord = Omit<
  ContractWithLatestAnalysisRecord,
  "latestAnalysis"
> & {
  latestAnalysis: { id: string; createdAt: string; resultJson: JsonObject } | null;
};

/**
 * The same contract read as `getContractWithLatestAnalysisForUser`, with the latest analysis's
 * stored result and creation time, in one owner-scoped query, for a reader (a draft comparison)
 * that needs the result itself rather than only the race re-check.
 */
export async function getContractWithLatestAnalysisResultForUser(
  userId: string,
  contractId: string,
): Promise<ContractWithLatestAnalysisResultRecord | null> {
  await ensureSchema();

  const { rows } = await sql<
    ContractSummaryRecord & {
      text: string | null;
      extractionWarning: string | null;
      confirmedJurisdiction: string | null;
      revision: string;
      analysisId: string | null;
      analysisCreatedAt: string | null;
      analysisResultJson: unknown;
    }
  >`
    select
      c.id,
      c.user_id as "userId",
      c.project_id as "projectId",
      c.title,
      c.status,
      c.text_content as "text",
      c.extraction_warning as "extractionWarning",
      c.confirmed_jurisdiction as "confirmedJurisdiction",
      to_char(
        c.updated_at at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US'
      ) as "revision",
      c.created_at as "createdAt",
      c.updated_at as "updatedAt",
      latest.id as "analysisId",
      latest.created_at as "analysisCreatedAt",
      latest.result_json as "analysisResultJson"
    from contracts c
    left join lateral (
      select a.id, a.created_at, a.result_json
      from analyses a
      where a.contract_id = c.id
      order by a.created_at desc, a.id desc
      limit 1
    ) latest on true
    where c.id = ${contractId}
      and c.user_id = ${userId}
    limit 1
  `;

  const row = rows[0];
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    title: row.title,
    status: row.status,
    text: row.text,
    extractionWarning: row.extractionWarning,
    confirmedJurisdiction: row.confirmedJurisdiction,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    latestAnalysis:
      row.analysisId && row.analysisCreatedAt !== null
        ? {
            id: row.analysisId,
            createdAt: row.analysisCreatedAt,
            resultJson: parseJsonObject(row.analysisResultJson),
          }
        : null,
  };
}

/** The owner's contract as an approved change finds it, read under the contract's row lock. */
export type ContractMutationLock = {
  title: string;
  /** The text revision, as getContractRevisionForUser reports it. */
  revision: string;
  /** The latest analysis and the text revision it names (null when it names none). */
  latestAnalysis: { id: string; sourceRevision: string | null } | null;
};

/**
 * Lock the owner's contract inside the caller's open transaction on `client` before an approved
 * change. It share-locks the owner's application_users row first (fencing deleteAccountForUser, in
 * its lock order), then locks the contract row FOR UPDATE, which holds off uploads, analysis
 * creation and deletion, and contract deletion until that transaction ends. The latest analysis is
 * read in a separate statement, so READ COMMITTED takes a fresh snapshot once the lock is granted.
 * Null when the owner or the contract is gone or not theirs. It never begins, commits or rolls back.
 */
export async function lockContractMutationTarget(
  client: VercelPoolClient,
  userId: string,
  contractId: string,
): Promise<ContractMutationLock | null> {
  // A malformed id would fail the uuid comparison and abort the caller's transaction.
  if (!isUuid(contractId)) return null;
  const { rowCount: ownerExists } = await client.query(
    "SELECT id FROM application_users WHERE id = $1 FOR SHARE",
    [userId],
  );
  if (!ownerExists) return null;
  const { rows: contracts } = await client.query<{ title: string; revision: string }>(
    `SELECT title, ${CONTRACT_TEXT_REVISION} AS revision
     FROM contracts
     WHERE id = $1 AND user_id = $2
     FOR UPDATE`,
    [contractId, userId],
  );
  const contract = contracts[0];
  if (!contract) return null;
  const { rows: analyses } = await client.query<{ id: string; source: unknown }>(
    `SELECT id, result_json->'source' AS source
     FROM analyses
     WHERE contract_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [contractId],
  );
  const latest = analyses[0];
  return {
    title: contract.title,
    revision: contract.revision,
    latestAnalysis: latest
      ? {
          id: latest.id,
          sourceRevision: analysisSourceRevision(contractId, { source: latest.source }),
        }
      : null,
  };
}

export type SetContractJurisdictionResult =
  | ({ status: "saved" } & ContractJurisdictionRecord)
  /** Another save changed the confirmed jurisdiction after expectedUpdatedAt. */
  | ({ status: "conflict" } & ContractJurisdictionRecord)
  /** The contract is missing or another user's. */
  | { status: "not_found" };

/**
 * Confirm, change, or clear (null) the owner's jurisdiction for a contract; null when the contract
 * is not theirs. It describes the contract rather than its text, so the analysis revision
 * (updated_at) is left alone; each analysis records the jurisdiction it ran with instead.
 * When `expectedUpdatedAt` is supplied (null when unconfirmed, or the last read
 * `jurisdictionConfirmedAt`), performs optimistic concurrency and returns a conflict instead of
 * overwriting a newer change.
 */
export async function setContractJurisdictionForUser(input: {
  userId: string;
  contractId: string;
  jurisdiction: string | null;
}): Promise<ContractJurisdictionRecord | null>;
export async function setContractJurisdictionForUser(input: {
  userId: string;
  contractId: string;
  jurisdiction: string | null;
  expectedUpdatedAt: string | null;
}): Promise<SetContractJurisdictionResult>;
export async function setContractJurisdictionForUser(input: {
  userId: string;
  contractId: string;
  jurisdiction: string | null;
  expectedUpdatedAt?: string | null;
}): Promise<ContractJurisdictionRecord | null | SetContractJurisdictionResult> {
  await ensureSchema();

  if (input.expectedUpdatedAt === undefined) {
    const { rows } = await sql<ContractJurisdictionRecord>`
      update contracts
      set confirmed_jurisdiction = ${input.jurisdiction}::text,
        jurisdiction_confirmed_at = case
          when ${input.jurisdiction}::text is null then null
          else greatest(
            date_trunc('milliseconds', now()),
            coalesce(jurisdiction_confirmed_at, '-infinity'::timestamptz) + interval '1 millisecond'
          )
        end
      where id = ${input.contractId}
        and user_id = ${input.userId}
      returning
        confirmed_jurisdiction as "confirmedJurisdiction",
        jurisdiction_confirmed_at as "jurisdictionConfirmedAt"
    `;
    return rows[0] ?? null;
  }

  return setContractJurisdictionWithClient(sql, {
    userId: input.userId,
    contractId: input.contractId,
    jurisdiction: input.jurisdiction,
    expectedUpdatedAt: input.expectedUpdatedAt,
  });
}

/**
 * setContractJurisdictionForUser's guarded save (with `expectedUpdatedAt`) on `client`, which may
 * be a connection inside the caller's transaction: it never begins, commits or rolls back.
 */
export async function setContractJurisdictionWithClient(
  client: Pick<VercelPoolClient, "query">,
  input: {
    userId: string;
    contractId: string;
    jurisdiction: string | null;
    expectedUpdatedAt: string | null;
  },
): Promise<SetContractJurisdictionResult> {
  const { rows } = await client.query<ContractJurisdictionRecord>(
    `update contracts
    set confirmed_jurisdiction = $1::text,
      jurisdiction_confirmed_at = case
        when $1::text is null then null
        else greatest(
          date_trunc('milliseconds', now()),
          coalesce(jurisdiction_confirmed_at, '-infinity'::timestamptz) + interval '1 millisecond'
        )
      end
    where id = $2
      and user_id = $3
      and (
        ($4::timestamptz is null and jurisdiction_confirmed_at is null)
        or (
          $4::timestamptz is not null
          and date_trunc('milliseconds', jurisdiction_confirmed_at) =
            date_trunc('milliseconds', $4::timestamptz)
        )
      )
    returning
      confirmed_jurisdiction as "confirmedJurisdiction",
      jurisdiction_confirmed_at as "jurisdictionConfirmedAt"`,
    [input.jurisdiction, input.contractId, input.userId, input.expectedUpdatedAt],
  );
  const saved = rows[0];
  if (saved) return { status: "saved", ...saved };
  const { rows: current } = await client.query<ContractJurisdictionRecord>(
    `select
      confirmed_jurisdiction as "confirmedJurisdiction",
      jurisdiction_confirmed_at as "jurisdictionConfirmedAt"
    from contracts
    where id = $1
      and user_id = $2
    limit 1`,
    [input.contractId, input.userId],
  );
  const row = current[0];
  return row ? { status: "conflict", ...row } : { status: "not_found" };
}

export type SetContractPartyResult =
  | ({ status: "saved" } & ContractPartyRecord)
  /** Another save changed the confirmed party after expectedUpdatedAt. */
  | ({ status: "conflict" } & ContractPartyRecord)
  /** The contract is missing or another user's. */
  | { status: "not_found" }
  /** The party is not one of the latest analysis's parties, or the contract has no analysis. */
  | { status: "not_listed" };

/**
 * Confirm, change, or clear (null) the party the owner says they are in a contract. A party must
 * be one of the latest analysis's parties (`partyChoices`); the update re-checks that the latest
 * analysis is still the one read, so a re-analysis landing in between cannot slip a stale name
 * in. Like the jurisdiction, it describes the contract rather than its text, so the analysis
 * revision (updated_at) is left alone, and a revised draft never inherits it.
 * When `expectedUpdatedAt` is supplied (null when unconfirmed, or the last read `partyConfirmedAt`),
 * performs optimistic concurrency and returns `conflict` instead of overwriting a newer change.
 */
export async function setContractPartyForUser(input: {
  userId: string;
  contractId: string;
  party: string | null;
  expectedUpdatedAt?: string | null;
}): Promise<SetContractPartyResult> {
  await ensureSchema();
  return setContractPartyWithClient(sql, input);
}

/**
 * setContractPartyForUser's checks and save on `client`, which may be a connection inside the
 * caller's transaction: it never begins, commits or rolls back.
 */
export async function setContractPartyWithClient(
  client: Pick<VercelPoolClient, "query">,
  input: {
    userId: string;
    contractId: string;
    party: string | null;
    expectedUpdatedAt?: string | null;
  },
): Promise<SetContractPartyResult> {
  let latestAnalysisId: string | null = null;
  if (input.party !== null) {
    const { rows } = await client.query<{ analysisId: string | null; parties: unknown }>(
      `select latest.id as "analysisId", latest.parties
      from contracts c
      left join lateral (
        select a.id, a.result_json->'parties' as parties
        from analyses a
        where a.contract_id = c.id
        order by a.created_at desc, a.id desc
        limit 1
      ) latest on true
      where c.id = $1
        and c.user_id = $2
      limit 1`,
      [input.contractId, input.userId],
    );
    const row = rows[0];
    if (!row) return { status: "not_found" };
    if (!row.analysisId || !partyChoices(row.parties).includes(input.party)) {
      return { status: "not_listed" };
    }
    latestAnalysisId = row.analysisId;
  }

  const checkExpected = input.expectedUpdatedAt !== undefined;
  const expected = input.expectedUpdatedAt ?? null;
  const { rows } = await client.query<ContractPartyRecord>(
    `update contracts c
    set confirmed_party = $1::text,
      party_confirmed_at = case
        when $1::text is null then null
        else greatest(
          date_trunc('milliseconds', now()),
          coalesce(c.party_confirmed_at, '-infinity'::timestamptz) + interval '1 millisecond'
        )
      end
    where c.id = $2
      and c.user_id = $3
      and (
        $4::uuid is null
        or (
          select a.id
          from analyses a
          where a.contract_id = c.id
          order by a.created_at desc, a.id desc
          limit 1
        ) = $4::uuid
      )
      and (
        not $5::boolean
        or ($6::timestamptz is null and c.party_confirmed_at is null)
        or (
          $6::timestamptz is not null
          and date_trunc('milliseconds', c.party_confirmed_at) =
            date_trunc('milliseconds', $6::timestamptz)
        )
      )
    returning
      c.confirmed_party as "confirmedParty",
      c.party_confirmed_at as "partyConfirmedAt"`,
    [
      input.party,
      input.contractId,
      input.userId,
      latestAnalysisId,
      checkExpected,
      expected,
    ],
  );
  const saved = rows[0];
  if (saved) return { status: "saved", ...saved };
  // Nothing updated: distinguish missing contract, concurrency conflict, and replaced analysis.
  const { rows: still } = await client.query<
    ContractPartyRecord & { latestAnalysisId: string | null }
  >(
    `select
      c.confirmed_party as "confirmedParty",
      c.party_confirmed_at as "partyConfirmedAt",
      (
        select a.id
        from analyses a
        where a.contract_id = c.id
        order by a.created_at desc, a.id desc
        limit 1
      ) as "latestAnalysisId"
    from contracts c
    where c.id = $1
      and c.user_id = $2
    limit 1`,
    [input.contractId, input.userId],
  );
  const existing = still[0];
  if (!existing) return { status: "not_found" };
  if (
    latestAnalysisId !== null &&
    existing.latestAnalysisId?.toLowerCase() !== latestAnalysisId.toLowerCase()
  ) {
    return { status: "not_listed" };
  }
  if (checkExpected) {
    return {
      status: "conflict",
      confirmedParty: existing.confirmedParty,
      partyConfirmedAt: existing.partyConfirmedAt,
    };
  }
  return input.party === null ? { status: "not_found" } : { status: "not_listed" };
}

/** A contract's notes; empty with null timestamps until the owner first saves them. */
export type ContractNotesRecord = ContractNotes & {
  contractId: string;
  createdAt: string | null;
  updatedAt: string | null;
};

export type SaveContractNotesResult =
  | { status: "saved"; notes: ContractNotesRecord }
  /** Another save landed after expectedUpdatedAt; `notes` is what is stored now. */
  | { status: "conflict"; notes: ContractNotesRecord }
  | { status: "not_found" };

const CONTRACT_NOTES_COLUMNS = `contract_id AS "contractId", acceptance_reasons AS "acceptanceReasons",
  open_questions AS "openQuestions", created_at AS "createdAt", updated_at AS "updatedAt"`;

async function readContractNotes(
  client: Pick<VercelPoolClient, "query">,
  userId: string,
  contractId: string,
): Promise<ContractNotesRecord | null> {
  const { rows } = await client.query<ContractNotesRecord>(
    `SELECT c.id AS "contractId", coalesce(n.acceptance_reasons, '') AS "acceptanceReasons",
       coalesce(n.open_questions, '') AS "openQuestions", n.created_at AS "createdAt",
       n.updated_at AS "updatedAt"
     FROM contracts c LEFT JOIN contract_notes n ON n.contract_id = c.id
     WHERE c.id = $1 AND c.user_id = $2`,
    [contractId, userId],
  );
  return rows[0] ?? null;
}

/** The owner's notes for a contract, or null when the contract is not theirs. */
export async function getContractNotesForUser(
  userId: string,
  contractId: string,
): Promise<ContractNotesRecord | null> {
  await ensureSchema();
  return readContractNotes(sql, userId, contractId);
}

/**
 * Save the owner's notes for a contract when `expectedUpdatedAt` is still the stored revision
 * (null: no notes saved yet), so a save from a stale tab cannot overwrite a newer one. A mismatch
 * changes nothing and returns the stored notes as a conflict.
 */
export async function saveContractNotesForUser(
  userId: string,
  contractId: string,
  notes: ContractNotes,
  expectedUpdatedAt: string | null,
): Promise<SaveContractNotesResult> {
  await ensureSchema();
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    const result = await saveContractNotesInTransaction(
      client,
      userId,
      contractId,
      notes,
      expectedUpdatedAt,
    );
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    // The contract was deleted between the ownership check and the insert's foreign-key check.
    if ((error as { code?: string }).code === "23503") return { status: "not_found" };
    throw error;
  } finally {
    client.release();
  }
}

/**
 * saveContractNotesForUser's save inside the caller's open transaction on `client`; it never
 * begins, commits or rolls back. A contract deleted concurrently fails the first save's
 * foreign-key check (23503) and aborts that transaction, so a caller that must keep it usable
 * locks the contract row first.
 */
export async function saveContractNotesInTransaction(
  client: VercelPoolClient,
  userId: string,
  contractId: string,
  notes: ContractNotes,
  expectedUpdatedAt: string | null,
): Promise<SaveContractNotesResult> {
  // The first save is an owner-rooted insert: it share-locks the owner's application_users row
  // (see deleteAccountForUser) and takes its owner from the contract itself.
  const { rows } =
    expectedUpdatedAt === null
      ? await client.query<ContractNotesRecord>(
          `INSERT INTO contract_notes(contract_id, user_id, acceptance_reasons, open_questions)
           SELECT c.id, c.user_id, $3, $4
           FROM contracts c JOIN application_users u ON u.id = c.user_id
           WHERE c.id = $1 AND c.user_id = $2
           FOR SHARE OF u
           ON CONFLICT (contract_id) DO NOTHING
           RETURNING ${CONTRACT_NOTES_COLUMNS}`,
          [contractId, userId, notes.acceptanceReasons, notes.openQuestions],
        )
      : await client.query<ContractNotesRecord>(
          `UPDATE contract_notes
           SET acceptance_reasons = $3, open_questions = $4,
             updated_at = greatest(date_trunc('milliseconds', now()), updated_at + interval '1 millisecond')
           WHERE contract_id = $1 AND user_id = $2 AND updated_at = $5::timestamptz
           RETURNING ${CONTRACT_NOTES_COLUMNS}`,
          [contractId, userId, notes.acceptanceReasons, notes.openQuestions, expectedUpdatedAt],
        );
  const saved = rows[0];
  if (saved) return { status: "saved", notes: saved };
  const current = await readContractNotes(client, userId, contractId);
  return current ? { status: "conflict", notes: current } : { status: "not_found" };
}

/** The owner's decision on one "Before you sign" item (migration 025). */
export type ClarifyDecisionRecord = {
  id: string;
  contractId: string;
  /** The analysis it was last saved on; null once that analysis is replaced or deleted. */
  analysisId: string | null;
  itemKey: string;
  /** The analysed text's revision, read from that analysis by the server. */
  sourceRevision: string;
  state: ClarifyDecisionState;
  reason: string;
  itemLabel: string;
  createdAt: string;
  updatedAt: string;
};

export type ClarifyDecisionInput = Omit<
  ClarifyDecisionSave,
  "expectedUpdatedAt" | "requireLatestAnalysis"
>;

export type SaveClarifyDecisionResult =
  | { status: "saved"; decision: ClarifyDecisionRecord }
  /** Another save landed after expectedUpdatedAt; `decision` is what is stored now, if anything. */
  | { status: "conflict"; decision: ClarifyDecisionRecord | null }
  /** The contract or analysis is missing or not the owner's. */
  | { status: "not_found" }
  /** The analysis has no source revision, so no decision made on it could ever match. */
  | { status: "no_revision" }
  /** `requireLatestAnalysis` was requested, and a newer analysis has since been stored. */
  | { status: "stale_analysis" }
  /** The key names no item of the analysis's checklist, or more than one. */
  | { status: "unknown_item" | "ambiguous_item" };

export type DeleteClarifyDecisionResult =
  | { status: "deleted" }
  | { status: "conflict"; decision: ClarifyDecisionRecord }
  | { status: "not_found" };

const CLARIFY_DECISION_COLUMNS = `id, contract_id AS "contractId", analysis_id AS "analysisId",
  item_key AS "itemKey", source_revision AS "sourceRevision", state, reason,
  item_label AS "itemLabel", created_at AS "createdAt", updated_at AS "updatedAt"`;

/**
 * Every decision on the owner's contract, oldest first, or null when the contract is not theirs.
 * Decisions on items a re-analysis no longer lists are included; matching them to the current
 * checklist is `matchClarifyDecisions`'s job.
 */
export async function listClarifyDecisionsForUser(
  userId: string,
  contractId: string,
): Promise<ClarifyDecisionRecord[] | null> {
  await ensureSchema();
  // One read: the owner's contract, joined to its decisions. No row means the contract is not the
  // owner's; a single row without a decision means it has none.
  const { rows } = await sql.query<
    { [K in keyof ClarifyDecisionRecord]: ClarifyDecisionRecord[K] | null }
  >(
    `SELECT d.id, d.contract_id AS "contractId", d.analysis_id AS "analysisId",
       d.item_key AS "itemKey", d.source_revision AS "sourceRevision", d.state, d.reason,
       d.item_label AS "itemLabel", d.created_at AS "createdAt", d.updated_at AS "updatedAt"
     FROM contracts c
     LEFT JOIN clarify_decisions d ON d.contract_id = c.id AND d.user_id = $2
     WHERE c.id = $1 AND c.user_id = $2
     ORDER BY d.created_at, d.id`,
    [contractId, userId],
  );
  if (!rows.length) return null;
  return rows.filter((row): row is ClarifyDecisionRecord => row.id !== null);
}

/**
 * Save the owner's decision on one item of an analysis's "Before you sign" checklist. The source
 * revision is read from the stored analysis, never taken from the client, and the key must name
 * exactly one item of that analysis's checklist. With `expectedUpdatedAt` null this creates the
 * decision; otherwise it updates the one stored for (contract, key, revision) while
 * `expectedUpdatedAt` is still its revision, so a save from a stale tab cannot overwrite a newer
 * one. A mismatch changes nothing and returns what is stored as a conflict.
 */
export async function saveClarifyDecisionForUser(
  userId: string,
  contractId: string,
  input: ClarifyDecisionInput,
  expectedUpdatedAt: string | null,
  options: { requireLatestAnalysis?: boolean } = {},
): Promise<SaveClarifyDecisionResult> {
  await ensureSchema();
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    const result = await saveClarifyDecisionInTransaction(
      client,
      userId,
      contractId,
      input,
      expectedUpdatedAt,
      options,
    );
    // Only a save or a conflict read anything worth keeping; every other outcome wrote nothing.
    await client.query(
      result.status === "saved" || result.status === "conflict" ? "COMMIT" : "ROLLBACK",
    );
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    // The contract or analysis was deleted between the ownership check and the foreign-key check.
    if ((error as { code?: string }).code === "23503") return { status: "not_found" };
    throw error;
  } finally {
    client.release();
  }
}

/**
 * saveClarifyDecisionForUser's checks and save inside the caller's open transaction on `client`;
 * it never begins, commits or rolls back, and writes nothing unless it returns `saved`. A contract
 * or analysis deleted concurrently fails the insert's foreign-key check (23503) and aborts that
 * transaction, so a caller that must keep it usable locks the contract row first (analyses are
 * only created and deleted under that lock).
 */
export async function saveClarifyDecisionInTransaction(
  client: VercelPoolClient,
  userId: string,
  contractId: string,
  input: ClarifyDecisionInput,
  expectedUpdatedAt: string | null,
  options: { requireLatestAnalysis?: boolean } = {},
): Promise<SaveClarifyDecisionResult> {
  // The insert below is owner-rooted, so this read share-locks the owner's application_users row
  // (see deleteAccountForUser) before anything is written.
  const { rows: analyses } = await client.query<{ resultJson: unknown }>(
    `SELECT a.result_json AS "resultJson"
     FROM analyses a
     JOIN contracts c ON c.id = a.contract_id
     JOIN application_users u ON u.id = c.user_id
     WHERE a.id = $1 AND c.id = $2 AND c.user_id = $3
     FOR SHARE OF u`,
    [input.analysisId, contractId, userId],
  );
  const analysis = analyses[0];
  if (!analysis) return { status: "not_found" };
  if (options.requireLatestAnalysis) {
    // Share-lock the contract after the owner (matching deleteAccountForUser's order), then read
    // the latest analysis in a separate statement so PostgreSQL takes a fresh READ COMMITTED
    // snapshot after any concurrent createAnalysisForContract commits.
    const { rowCount: contractExists } = await client.query(
      `SELECT id FROM contracts WHERE id = $1 AND user_id = $2 FOR SHARE`,
      [contractId, userId],
    );
    if (!contractExists) return { status: "not_found" };
    const { rows: latestRows } = await client.query<{ latestId: string }>(
      `SELECT id AS "latestId"
       FROM analyses
       WHERE contract_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [contractId],
    );
    const latestId = latestRows[0]?.latestId;
    if (!latestId) return { status: "not_found" };
    if (latestId.toLowerCase() !== input.analysisId.toLowerCase()) {
      return { status: "stale_analysis" };
    }
  }
  const resultJson = parseJsonObject(analysis.resultJson);
  const sourceRevision = analysisSourceRevision(contractId, resultJson);
  if (!sourceRevision) return { status: "no_revision" };
  const item = clarifyItemKeyStatus(contractId, resultJson, input.itemKey);
  if (item !== "ok") {
    return { status: item === "unknown" ? "unknown_item" : "ambiguous_item" };
  }

  const { rows } =
    expectedUpdatedAt === null
      ? await client.query<ClarifyDecisionRecord>(
          `INSERT INTO clarify_decisions(contract_id, user_id, item_key, source_revision,
             analysis_id, state, reason, item_label)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (contract_id, item_key, source_revision) DO NOTHING
           RETURNING ${CLARIFY_DECISION_COLUMNS}`,
          [
            contractId,
            userId,
            input.itemKey,
            sourceRevision,
            input.analysisId,
            input.state,
            input.reason,
            input.itemLabel,
          ],
        )
      : await client.query<ClarifyDecisionRecord>(
          `UPDATE clarify_decisions
           SET analysis_id = $5, state = $6, reason = $7, item_label = $8,
             updated_at = greatest(date_trunc('milliseconds', now()), updated_at + interval '1 millisecond')
           WHERE contract_id = $1 AND user_id = $2 AND item_key = $3 AND source_revision = $4
             AND updated_at = $9::timestamptz
           RETURNING ${CLARIFY_DECISION_COLUMNS}`,
          [
            contractId,
            userId,
            input.itemKey,
            sourceRevision,
            input.analysisId,
            input.state,
            input.reason,
            input.itemLabel,
            expectedUpdatedAt,
          ],
        );
  const saved = rows[0];
  if (saved) return { status: "saved", decision: saved };
  const current =
    (
      await client.query<ClarifyDecisionRecord>(
        `SELECT ${CLARIFY_DECISION_COLUMNS} FROM clarify_decisions
         WHERE contract_id = $1 AND user_id = $2 AND item_key = $3 AND source_revision = $4`,
        [contractId, userId, input.itemKey, sourceRevision],
      )
    ).rows[0] ?? null;
  return { status: "conflict", decision: current };
}

/**
 * Delete one of the owner's decisions while `expectedUpdatedAt` is still its revision, including
 * one whose item a re-analysis no longer lists. A mismatch changes nothing and returns the stored
 * decision as a conflict.
 */
export async function deleteClarifyDecisionForUser(
  userId: string,
  contractId: string,
  decisionId: string,
  expectedUpdatedAt: string,
): Promise<DeleteClarifyDecisionResult> {
  await ensureSchema();
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(
      `DELETE FROM clarify_decisions
       WHERE id = $1 AND contract_id = $2 AND user_id = $3 AND updated_at = $4::timestamptz`,
      [decisionId, contractId, userId, expectedUpdatedAt],
    );
    const current = rowCount
      ? null
      : (
          await client.query<ClarifyDecisionRecord>(
            `SELECT ${CLARIFY_DECISION_COLUMNS} FROM clarify_decisions
             WHERE id = $1 AND contract_id = $2 AND user_id = $3`,
            [decisionId, contractId, userId],
          )
        ).rows[0] ?? null;
    await client.query("COMMIT");
    if (rowCount) return { status: "deleted" };
    return current ? { status: "conflict", decision: current } : { status: "not_found" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * "has_text": the contract already holds text. A contract's text is write-once, so its analyses,
 * decisions and chats never quote text that's gone; a revised draft is a new contract.
 */
export type ContractUploadSaveResult = "saved" | "has_text" | "not_found";

export async function saveContractUploadForUser(
  input: UploadedContractFileInput & {
    text: string;
    extractionWarning?: string | null;
  },
): Promise<ContractUploadSaveResult> {
  await ensureSchema();

  // The analysis coverage is stored with the text it describes, so the contract page never has to
  // read the text back to count it. The trigger from migration 028 sets text_revision from the same
  // text, and the coverage names that revision, so a later text change makes it visibly stale.
  const coverage = JSON.stringify(storedAnalysisCoverage(input.text));

  // Commit extracted text, file metadata, and cancellation of the cleanup intent atomically.
  // An uncertain commit result must never trigger immediate deletion of the uploaded object.
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    // Only an empty or whitespace-only contract takes the text. A concurrent upload into the same
    // contract waits on the row lock and then re-checks this condition against the committed text.
    const { rowCount } = await client.query(
      `UPDATE contracts
       SET text_content = $1, status = 'DRAFT', updated_at = clock_timestamp(), extraction_warning = $4,
         analysis_coverage_json = $5::jsonb
       WHERE id = $2 AND user_id = $3
         AND (text_content ~ '[^[:space:]]') IS NOT TRUE`,
      [
        input.text,
        input.contractId,
        input.userId,
        input.extractionWarning ?? null,
        coverage,
      ],
    );

    if (!rowCount) {
      // Roll back without consuming the upload intent, so the cleanup outbox deletes the file.
      const { rowCount: ownedCount } = await client.query(
        `SELECT 1 FROM contracts WHERE id = $1 AND user_id = $2`,
        [input.contractId, input.userId],
      );
      await client.query("ROLLBACK");
      return ownedCount ? "has_text" : "not_found";
    }

    // storage_key is canonical; blob_path remains null for new rows while legacy reads coalesce.
    await client.query(
      `INSERT INTO contract_files (
         user_id, project_id, contract_id, title, file_name, storage_key, bucket,
         content_type, size_bytes, extraction_method, extraction_confidence
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        input.userId,
        input.projectId,
        input.contractId,
        input.title,
        input.fileName,
        input.storageKey,
        input.bucket,
        input.contentType,
        input.sizeBytes,
        input.extractionMethod,
        input.extractionConfidence,
      ],
    );

    await consumeUploadIntent(client, input.storageIntentId);
    await client.query("COMMIT");
    return "saved";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function createAnalysisForContract(
  input: NewAnalysisInput,
): Promise<{ id: string }> {
  await ensureSchema();

  // Insert the analysis and flip the contract to ANALYZED atomically in one transaction (on a
  // single checked-out connection) so a crash can't leave an analysis row without the status flip.
  const client = await sql.connect();
  try {
    await client.query("BEGIN");

    // Lock and compare the exact revision that was sent to the model. A re-upload or another
    // completed analysis changes updated_at, so stale/concurrent work cannot mark a newer revision
    // ANALYZED or insert a duplicate result for the same starting snapshot.
    const { rowCount: lockedRevisionCount } = await client.query(
      `SELECT id
       FROM contracts
       WHERE id = $1
         AND user_id = $2
         AND to_char(
           updated_at at time zone 'UTC',
           'YYYY-MM-DD"T"HH24:MI:SS.US'
         ) = $3
       FOR UPDATE`,
      [input.contractId, input.userId, input.expectedRevision],
    );

    if (!lockedRevisionCount) {
      throw new ContractRevisionChangedError();
    }

    const { rows: analysisRows } = await client.query<{ id: string }>(
      `INSERT INTO analyses (
         contract_id, risk_badge, result_json,
         llm_provider, llm_model, llm_prompt_tokens, llm_completion_tokens, processing_time_ms
       )
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        input.contractId,
        input.riskBadge,
        JSON.stringify(input.resultJson),
        input.llmProvider,
        input.llmModel,
        input.llmPromptTokens ?? null,
        input.llmCompletionTokens ?? null,
        input.processingTimeMs ?? null,
      ],
    );

    const created = analysisRows[0];
    if (!created) {
      throw new Error("Contract not found");
    }

    await client.query(
      `UPDATE contracts SET status = 'ANALYZED', updated_at = now()
       WHERE id = $1 AND user_id = $2`,
      [input.contractId, input.userId],
    );

    await client.query("COMMIT");
    return created;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function deleteAnalysisForContract(input: {
  userId: string;
  contractId: string;
  analysisId?: string;
  keepAnalysisId?: string;
}): Promise<boolean> {
  await ensureSchema();
  if (!input.analysisId && !input.keepAnalysisId)
    throw new Error("An analysis ID is required");

  // Delete the analysis and, if it was the contract's last one, revert the contract status — in a
  // single transaction so the contract can't be left badged ANALYZED with zero analyses.
  const client = await sql.connect();
  try {
    await client.query("BEGIN");

    const locked = await client.query(
      "SELECT id FROM contracts WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [input.contractId, input.userId],
    );
    if (!locked.rowCount) {
      await client.query("ROLLBACK");
      return false;
    }

    const latest = await client.query<{ id: string }>(
      "SELECT id FROM analyses WHERE contract_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
      [input.contractId],
    );
    const deletingLatest = Boolean(
      input.analysisId && latest.rows[0]?.id === canonicalUuid(input.analysisId),
    );

    const { rows } = await client.query<{ id: string }>(
      `DELETE FROM analyses
       USING contracts
       WHERE (($1::uuid IS NOT NULL AND analyses.id = $1)
           OR ($4::uuid IS NOT NULL AND (analyses.created_at, analyses.id) <
             (SELECT created_at, id FROM analyses WHERE id = $4 AND contract_id = $2)))
         AND analyses.contract_id = $2
         AND contracts.id = analyses.contract_id
         AND contracts.user_id = $3
       RETURNING analyses.id`,
      [
        input.analysisId ?? null,
        input.contractId,
        input.userId,
        input.keepAnalysisId ?? null,
      ],
    );

    if (!rows[0]) {
      await client.query("ROLLBACK");
      return false;
    }

    // Removing the current result cannot promote an older evidence snapshot to current.
    await client.query(
      `UPDATE contracts
       SET status = 'DRAFT', updated_at = now()
       WHERE id = $1 AND user_id = $2
         AND ($3 OR NOT EXISTS (SELECT 1 FROM analyses WHERE contract_id = $1))`,
      [input.contractId, input.userId, deletingLatest],
    );

    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Saved turns that read a contract the owner no longer has would replay its excerpts to the model.
// Dropping the turn's agent state leaves the visible reply in place. Only turns that name one of
// the contracts just deleted ($2, lowercase uuid text) are rewritten: replay re-checks every receipt
// against the owner's current contracts anyway, so this removes the deleted text from storage
// without reading the owner's whole chat history on every delete. A message without agent state or
// receipts can name no contract, so it is skipped before its JSON is walked.
const SCRUB_DELETED_CONTRACT_REPLAY = `
  UPDATE chat_messages m SET metadata_json =
    (m.metadata_json - 'agentMessages' - 'webSources' - 'pendingApprovals' - 'paused')
    || '{"contractEvidenceInvalid":true}'::jsonb
    || CASE WHEN m.metadata_json ?| array['pendingApprovals', 'paused']
            THEN '{"checkpointExpired":true}'::jsonb ELSE '{}'::jsonb END
  FROM chat_threads t
  WHERE t.id = m.thread_id AND t.user_id = $1
    AND m.metadata_json ?| array['agentMessages', 'contractEvidence']
    AND EXISTS (
      SELECT 1
      FROM (
        SELECT v FROM jsonb_path_query(m.metadata_json, '$.agentMessages[*].content[*].input.contractId') AS old(v)
        UNION ALL
        SELECT v FROM jsonb_path_query(m.metadata_json, '$.contractEvidence[*].id') AS receipt(v)
      ) AS ref(v)
      WHERE lower(btrim(ref.v #>> '{}')) = ANY($2::text[])
    )`;

// A run `r` that is about one of the contracts in $2, or a unified turn that read one in any chat.
const RUN_READ_CONTRACT = `(r.focus_json->>'contractId'=ANY($2::text[])
  OR (r.runtime_version>=4 AND r.work_json->'contracts' ?| $2::text[]))`;

/** When one of the contracts in $2 first reached chat `t`: by an attachment, a reply that read it, or
 * its focus. Null when none did. */
const CONTRACT_REACHED_CHAT = `least(
      (SELECT min(f.created_at) FROM chat_workspace_files f WHERE f.thread_id=t.id AND f.source_contract_id::text=ANY($2::text[])),
      (SELECT min(coalesce(r.started_at,r.created_at)) FROM chat_runs r WHERE r.thread_id=t.id AND ${RUN_READ_CONTRACT}),
      (SELECT min(m.created_at) FROM chat_messages m WHERE m.thread_id=t.id AND EXISTS (
        SELECT 1 FROM jsonb_path_query(m.metadata_json,'$.contractEvidence[*].id') AS ref(v) WHERE lower(ref.v #>> '{}')=ANY($2::text[])))
    )`;

/** A saved message without the files in $2 among those under `key`. */
const WITHOUT_FILES = (column: string) =>
  `(SELECT coalesce(jsonb_agg(v ORDER BY n),'[]') FROM jsonb_array_elements(${column}) WITH ORDINALITY AS x(v,n) WHERE v->>'id'<>ALL($2::text[]))`;

/**
 * Files that replies made and shared (chat_shared_files) follow the workspace's rule below: every one
 * made since the contract reached the chat may hold its text, so it goes, with its previews, and with
 * its place on the replies and in the queue. The reply's words stay, as they always do.
 */
async function purgeSharedFiles(client: VercelPoolClient, userId: string, contractIds: string[]) {
  const { rows } = await client.query<{ id: string }>(
    `SELECT s.id FROM chat_shared_files s JOIN chat_threads t ON t.id=s.thread_id
     WHERE t.user_id=$1 AND s.created_at>=${CONTRACT_REACHED_CHAT}`,
    [userId, contractIds],
  );
  if (!rows.length) return;
  const ids = rows.map(({ id }) => id);
  // Where a message had named one of them, so that code could read it.
  await client.query("DELETE FROM chat_workspace_files WHERE chat_file_id=ANY($1::uuid[])", [ids]);
  await client.query("DELETE FROM chat_files WHERE id=ANY($1::uuid[])", [ids]);
  for (const key of ["files", "refs"])
    await client.query(
      `UPDATE chat_messages m SET metadata_json=jsonb_set(m.metadata_json,'{${key}}',${WITHOUT_FILES(`m.metadata_json->'${key}'`)})
       FROM chat_threads t WHERE t.id=m.thread_id AND t.user_id=$1 AND jsonb_typeof(m.metadata_json->'${key}')='array'
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(m.metadata_json->'${key}') AS v WHERE v->>'id'=ANY($2::text[]))`,
      [userId, ids],
    );
  // Messages added to an earlier reply name them once more, inside its record.
  await client.query(
    `UPDATE chat_messages m SET metadata_json=jsonb_set(m.metadata_json,'{turn,steers}',(
       SELECT jsonb_agg(CASE WHEN jsonb_typeof(s->'refs')='array' THEN jsonb_set(s,'{refs}',${WITHOUT_FILES("s->'refs'")}) ELSE s END ORDER BY n)
       FROM jsonb_array_elements(m.metadata_json#>'{turn,steers}') WITH ORDINALITY AS y(s,n)))
     FROM chat_threads t WHERE t.id=m.thread_id AND t.user_id=$1 AND jsonb_typeof(m.metadata_json#>'{turn,steers}')='array'
       AND EXISTS (SELECT 1 FROM jsonb_path_query(m.metadata_json,'$.turn.steers[*].refs[*].id') AS v(id) WHERE id#>>'{}'=ANY($2::text[]))`,
    [userId, ids],
  );
  // A waiting message keeps its place. Without its file it means something else, so its owner decides.
  await client.query(
    `UPDATE chat_thread_queue q SET artifact_refs=${WITHOUT_FILES("q.artifact_refs")},files_json=${WITHOUT_FILES("q.files_json")},
       blocked_reason='file_gone',next_wake_at='infinity' FROM chat_threads t
     WHERE t.id=q.thread_id AND t.user_id=$1
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(q.artifact_refs||q.files_json) AS v WHERE v->>'id'=ANY($2::text[]))`,
    [userId, ids],
  );
  // A reply that names one depends on the contract and goes with it. This is for any that does not.
  await client.query(
    `UPDATE chat_turn_inbox i SET artifact_refs=${WITHOUT_FILES("i.artifact_refs")} FROM chat_runs r, chat_threads t
     WHERE r.id=i.run_id AND t.id=r.thread_id AND t.user_id=$1
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(i.artifact_refs) AS v WHERE v->>'id'=ANY($2::text[]))`,
    [userId, ids],
  );
  for (const key of ["files", "refs"])
    await client.query(
      `UPDATE chat_runs r SET input_json=jsonb_set(r.input_json,'{${key}}',${WITHOUT_FILES(`r.input_json->'${key}'`)})
       FROM chat_threads t WHERE t.id=r.thread_id AND t.user_id=$1 AND r.runtime_version>=4 AND jsonb_typeof(r.input_json->'${key}')='array'
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.input_json->'${key}') AS v WHERE v->>'id'=ANY($2::text[]))`,
      [userId, ids],
    );
}

/** Visuals follow the same rule: one made since the contract reached the chat may hold its text. */
async function purgeVisuals(client: VercelPoolClient, userId: string, contractIds: string[]) {
  const { rows } = await client.query<{ id: string }>(
    `DELETE FROM chat_visuals v USING chat_threads t
     WHERE t.id=v.thread_id AND t.user_id=$1 AND v.created_at>=${CONTRACT_REACHED_CHAT} RETURNING v.id`,
    [userId, contractIds],
  );
  if (!rows.length) return;
  await client.query(
    `UPDATE chat_messages m SET metadata_json=jsonb_set(m.metadata_json,'{turn,visuals}',${WITHOUT_FILES("m.metadata_json#>'{turn,visuals}'")})
     FROM chat_threads t WHERE t.id=m.thread_id AND t.user_id=$1 AND jsonb_typeof(m.metadata_json#>'{turn,visuals}')='array'
       AND EXISTS (SELECT 1 FROM jsonb_path_query(m.metadata_json,'$.turn.visuals[*].id') AS v(id) WHERE id#>>'{}'=ANY($2::text[]))`,
    [userId, rows.map(({ id }) => id)],
  );
}

/**
 * What a chat's Python workspace may have made of the contracts in $2, deleted with them. From the
 * moment a contract first reached the chat, by an attachment, a reply that read it or its focus, any
 * cell may have quoted it and any file may hold a copy, so all of those go. So do files fetched from the
 * web since, because the choice of an address can say something too. Uploads stay, and so do files from
 * before. The machine is given up in the same transaction: nothing
 * it still does can be saved, and the next cell starts on a new one.
 */
const PURGE_CONTRACT_WORKSPACE = `
  WITH tainted AS MATERIALIZED (
    SELECT t.id, ${CONTRACT_REACHED_CHAT} AS since
    FROM chat_threads t WHERE t.user_id=$1 AND (EXISTS (SELECT 1 FROM chat_python_cells c WHERE c.thread_id=t.id)
      OR EXISTS (SELECT 1 FROM chat_workspace_files f WHERE f.thread_id=t.id))),
  ended AS (UPDATE chat_sandbox_sessions s SET state='stopping',lease_until=NULL,lease_generation=lease_generation+1,stop_reason='contract_deleted'
    FROM tainted WHERE s.thread_id=tainted.id AND tainted.since IS NOT NULL AND s.state NOT IN ('gone','lost') RETURNING s.name),
  due AS (UPDATE chat_sandbox_cleanup c SET due_at=clock_timestamp() FROM ended WHERE c.name=ended.name),
  files AS (DELETE FROM chat_workspace_files f USING tainted WHERE f.thread_id=tainted.id
    AND (f.source_contract_id::text=ANY($2::text[]) OR (f.origin IN ('sandbox','display','log','download') AND f.created_at>=tainted.since)))
  DELETE FROM chat_python_cells c USING tainted WHERE c.thread_id=tainted.id AND tainted.since IS NOT NULL
    AND coalesce(c.started_at,clock_timestamp())>=tainted.since`;

/**
 * Run `deleteOwned` and scrub the owner's saved chat turns that read any contract it deleted, in
 * one transaction: a failed scrub keeps everything, including the deleted rows.
 */
async function deleteOwnedAndScrubChatReplay(
  userId: string,
  deleteOwned: (client: VercelPoolClient) => Promise<string[] | null>,
): Promise<{ deleted: boolean }> {
  await ensureSchema();
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    // Match task writers' owner -> thread -> run -> contract order. Once this
    // exclusive lock is held no worker can begin or commit another mutation.
    await client.query("SELECT id FROM application_users WHERE id=$1 FOR UPDATE",[userId]);
    // null: nothing of the owner's was found. Otherwise, the contract ids that went with it.
    const contractIds = await deleteOwned(client);
    if (!contractIds) {
      await client.query("ROLLBACK");
      return { deleted: false };
    }
    if (contractIds.length) {
      // First, while the runs still say which contracts they read.
      await forgetNames(client, userId, contractIds, CONTRACT_REACHED_CHAT);
      await purgeSharedFiles(client, userId, contractIds);
      await purgeVisuals(client, userId, contractIds);
      await client.query(PURGE_CONTRACT_WORKSPACE, [userId, contractIds]);
      // Drop private reads, approvals and unfinished drafts, including queued
      // work. Existing visible replies and their downloads follow the saved
      // chat policy. The file triggers reclaim unreferenced objects.
      const affected = await client.query<{id:string}>(
        `SELECT t.id FROM chat_threads t WHERE t.user_id=$1 AND EXISTS (
          SELECT 1 FROM chat_runs r WHERE r.thread_id=t.id AND ${RUN_READ_CONTRACT}
        ) ORDER BY t.id FOR UPDATE`,[userId,contractIds]);
      if (affected.rowCount) {
        const threads=affected.rows.map(t=>t.id);
        // A unified turn's question is already in the chat. Without its run nothing will answer it.
        await client.query(
          `UPDATE chat_messages m SET metadata_json=coalesce(m.metadata_json,'{}'::jsonb) || '{"interrupted":true,"interruptedReason":"error"}'::jsonb
           FROM chat_runs r WHERE r.thread_id=ANY($1::uuid[]) AND ${RUN_READ_CONTRACT}
             AND r.runtime_version>=4 AND r.completed_at IS NULL AND m.id=r.user_message_id AND m.thread_id=r.thread_id`,[threads,contractIds]);
        await client.query(
          `DELETE FROM chat_admissions WHERE slot_kind IN ('task','turn') AND token IN (
             SELECT r.slot_token FROM chat_runs r WHERE r.thread_id=ANY($1::uuid[])
               AND ${RUN_READ_CONTRACT} AND r.slot_token IS NOT NULL)`,[threads,contractIds]);
        await client.query(
          `DELETE FROM chat_runs r WHERE r.thread_id=ANY($1::uuid[]) AND ${RUN_READ_CONTRACT}`,[threads,contractIds]);
        await client.query(
          `UPDATE chat_threads t SET plan_json=NULL,plan_updated_at=NULL,
            focus_contract_id=CASE WHEN EXISTS (SELECT 1 FROM chat_messages m WHERE m.thread_id=t.id)
              THEN t.focus_contract_id ELSE NULL END
           WHERE t.id=ANY($1::uuid[]) AND t.user_id=$2`,[threads,userId]);
      }
      await client.query(SCRUB_DELETED_CONTRACT_REPLAY, [userId, contractIds]);
    }
    await client.query("COMMIT");
    return { deleted: true };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function deleteContractForUser(input: {
  userId: string;
  contractId: string;
}): Promise<{ deleted: boolean }> {
  return deleteOwnedAndScrubChatReplay(input.userId, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      "DELETE FROM contracts WHERE id = $1 AND user_id = $2 RETURNING id::text AS id",
      [input.contractId, input.userId],
    );
    return rows.length ? rows.map((row) => row.id) : null;
  });
}

export async function createProjectForUser(input: {
  userId: string;
  title: string;
  description?: string | null;
}): Promise<ProjectSummaryRecord> {
  await ensureSchema();

  const { rows } = await sql<ProjectSummaryRecord>`
    insert into projects (
      user_id,
      title,
      description,
      status
    )
    select id, ${input.title}, ${input.description ?? null}::text, 'active'
    from application_users where id = ${input.userId} for share
    returning
      id,
      user_id as "userId",
      title,
      description,
      status,
      created_at as "createdAt",
      updated_at as "updatedAt",
      0::integer as "contractCount",
      0::integer as "contextDocumentCount"
  `;

  const created = rows[0];
  if (!created) {
    throw new Error("Failed to create project");
  }

  return created;
}

export async function listProjectsByUserId(
  userId: string,
  pagination?: PaginationOptions,
  search: string | null = null,
): Promise<PaginatedResult<ProjectSummaryRecord>> {
  await ensureSchema();

  const { limit, offset } = clampPagination(pagination);
  const pattern = search ? `%${escapeLikePattern(search)}%` : null;

  // The page is chosen and counted in one pass (count(*) over () sees every matching project before
  // the limit applies); the per-project counts are taken only for the page's rows.
  const { rows } = await sql<ProjectSummaryRecord & { totalCount: number }>`
      select
        page.id,
        page."userId",
        page.title,
        page.description,
        page.status,
        page."createdAt",
        page."updatedAt",
        (
          select count(*)::integer
          from contracts c
          where c.project_id = page.id
            and c.user_id = ${userId}
        ) as "contractCount",
        (
          select count(*)::integer
          from context_documents cd
          where cd.project_id = page.id
        ) as "contextDocumentCount",
        page."totalCount"
      from (
        select
          p.id,
          p.user_id as "userId",
          p.title,
          p.description,
          p.status,
          p.created_at as "createdAt",
          p.updated_at as "updatedAt",
          count(*) over ()::integer as "totalCount"
        from projects p
        where p.user_id = ${userId}
          and (${pattern}::text is null or p.title ilike ${pattern}::text escape '\\')
        order by p.created_at desc, p.id desc
        limit ${limit} offset ${offset}
      ) page
      order by page."createdAt" desc, page.id desc
    `;

  // An empty page past the end carries no count; only then is the predicate counted on its own.
  const total = rows[0]
    ? rows[0].totalCount
    : offset > 0
      ? ((
          await sql<{ count: number }>`
            select count(*)::integer as count
            from projects p
            where p.user_id = ${userId}
              and (${pattern}::text is null or p.title ilike ${pattern}::text escape '\\')
          `
        ).rows[0]?.count ?? 0)
      : 0;

  return {
    data: rows.map(({ totalCount, ...project }) => project),
    total,
    limit,
    offset,
  };
}

// Cheapest possible ownership probe: one indexed lookup, no child rows. Prefer this over
// getProjectByIdForUser wherever only the boolean matters — that function also reads a page of
// contracts (with their latest analyses) and a page of context documents.
export async function isProjectOwnedByUser(
  userId: string,
  projectId: string,
): Promise<boolean> {
  await ensureSchema();

  const { rows } = await sql<{ id: string }>`
    select id
    from projects
    where id = ${projectId}
      and user_id = ${userId}
    limit 1
  `;

  return !!rows[0];
}

export async function getProjectByIdForUser(
  userId: string,
  projectId: string,
  options: { contractsOffset?: number; contextOffset?: number } = {},
): Promise<ProjectDetailRecord | null> {
  await ensureSchema();

  // The project, one page of its contracts (each with its latest analysis) and one page of its
  // context documents are read at once. Each read is scoped by owner on its own, so a project the
  // owner doesn't have yields no contracts or documents, and the result is discarded anyway.
  const [{ rows: projectRows }, { rows: contractRows }, contextDocuments] = await Promise.all([
    sql<{
      id: string;
      userId: string;
      title: string;
      description: string | null;
      status: string;
      createdAt: string;
      updatedAt: string;
    }>`
      select
        id,
        user_id as "userId",
        title,
        description,
        status,
        created_at as "createdAt",
        updated_at as "updatedAt"
      from projects
      where id = ${projectId}
        and user_id = ${userId}
      limit 1
    `,
    // The sentinel row (the 51st) says whether there are more; its latest analysis is looked up
    // too, which costs one indexed probe. Each probe reads only the newest analysis.
    sql<{
      id: string;
      title: string;
      status: string;
      createdAt: string;
      analysisId: string | null;
      riskBadge: string | null;
    }>`
      select
        page.id,
        page.title,
        page.status,
        page."createdAt",
        latest.id as "analysisId",
        latest.risk_badge as "riskBadge"
      from (
        select
          id,
          title,
          status,
          created_at as "createdAt"
        from contracts
        where project_id = ${projectId}
          and user_id = ${userId}
        order by created_at desc, id desc
        limit 51 offset ${clampPagination({ offset: options.contractsOffset }).offset}
      ) page
      left join lateral (
        select a.id, a.risk_badge
        from analyses a
        where a.contract_id = page.id
        order by a.created_at desc, a.id desc
        limit 1
      ) latest on true
      order by page."createdAt" desc, page.id desc
    `,
    listProjectContextDocumentsForUser(userId, projectId, options.contextOffset, 51),
  ]);

  const project = projectRows[0];
  if (!project) {
    return null;
  }

  const contracts = contractRows.slice(0, 50).map(({ analysisId, riskBadge, ...contract }) => ({
    ...contract,
    analyses: analysisId ? [{ id: analysisId, riskBadge }] : [],
  }));

  return {
    ...project,
    contracts,
    contractsHasMore: contractRows.length > 50,
    contextHasMore: contextDocuments.length > 50,
    contextDocuments: contextDocuments.slice(0, 50),
  };
}

/**
 * Fetch only the small, ownership-scoped context excerpt needed by contract analysis. Keeping the
 * bound in SQL prevents a large context upload from being transferred wholesale just to be sliced
 * for the model prompt. Both the beginning and end are retained for definitions and late clauses.
 */
export async function listProjectContextDocumentsForUser(
  userId: string,
  projectId: string,
  offset = 0,
  limit = 50,
): Promise<ProjectDetailRecord["contextDocuments"]> {
  await ensureSchema();
  return (
    await sql<ProjectDetailRecord["contextDocuments"][number]>`
    SELECT cd.id, cd.title, cd.document_type AS "documentType", cd.original_filename AS "originalFilename",
      cd.size_bytes AS "fileSize", cd.word_count AS "wordCount", cd.created_at AS "createdAt"
    FROM context_documents cd JOIN projects p ON p.id = cd.project_id
    WHERE p.id = ${projectId} AND p.user_id = ${userId} ORDER BY cd.created_at DESC, cd.id DESC
    LIMIT ${Math.min(51, Math.max(1, limit))} OFFSET ${clampPagination({ offset }).offset}
  `
  ).rows;
}

export async function getProjectContextForAnalysis(
  userId: string,
  projectId: string,
): Promise<ProjectContextForAnalysisRecord[]> {
  await ensureSchema();

  // Match the analysis prompt's per-document budget (MAX_CONTEXT_DOCUMENT_PROMPT_CHARS in
  // lib/analysis.ts) exactly. Selecting more only moved bytes that buildBoundedExcerpt trimmed
  // again on arrival — and that second trim stacked a second "omitted from the middle" marker
  // describing the same gap. The marker is counted against the budget here so the returned value
  // lands on the limit rather than just over it, which would re-trigger the trim it replaces.
  const omissionMarker = "\n\n[Context excerpt omitted from the middle]\n\n";
  const maxDocumentCharacters = 3_000;
  const headCharacters = Math.ceil(
    (maxDocumentCharacters - omissionMarker.length) * 0.65,
  );
  const tailCharacters =
    maxDocumentCharacters - omissionMarker.length - headCharacters;
  // Prioritize recently added evidence. Fetch one sentinel beyond the prompt's eight-document cap
  // so the prompt can disclose omissions without transferring the whole project collection.
  const maxDocuments = 9;

  const { rows } = await sql<ProjectContextForAnalysisRecord>`
    select
      cd.id,
      cd.title,
      cd.extraction_warning as "extractionWarning",
      cd.document_type as "documentType",
      case
        when char_length(cd.extracted_text) > ${maxDocumentCharacters}
          then left(cd.extracted_text, ${headCharacters})
            || ${omissionMarker}
            || right(cd.extracted_text, ${tailCharacters})
        else cd.extracted_text
      end as "extractedText",
      char_length(cd.extracted_text)::integer as "originalCharacterCount",
      (count(*) over ())::integer as "readableDocumentCount"
    from context_documents cd
    inner join projects p on p.id = cd.project_id
    where cd.project_id = ${projectId}
      and p.user_id = ${userId}
      and nullif(btrim(cd.extracted_text), '') is not null
    order by cd.created_at desc, cd.id desc
    limit ${maxDocuments}
  `;

  return rows;
}

export async function addContextDocumentToProject(
  input: NewContextDocumentInput,
): Promise<{ id: string }> {
  await ensureSchema();

  // Insert only if the project is owned by the user — folds the ownership check into the write so
  // there's no separate round-trip. No inserted row ⇒ the project doesn't exist / isn't owned.
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: string }>(
      `insert into context_documents (
       project_id, title, document_type, storage_key, bucket,
       original_filename, content_type, size_bytes, extracted_text, word_count, extraction_warning
     )
     select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $12
     where exists (select 1 from projects where id = $1 and user_id = $11)
     returning id`,
      [
        input.projectId,
        input.title,
        input.documentType,
        input.storageKey,
        input.bucket,
        input.originalFilename,
        input.contentType,
        input.sizeBytes,
        input.extractedText,
        input.wordCount,
        input.userId,
        input.extractionWarning ?? null,
      ],
    );

    const created = rows[0];
    if (!created) {
      throw new ProjectNotFoundError();
    }

    await consumeUploadIntent(client, input.storageIntentId);
    await client.query("COMMIT");
    return created;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function consumeUploadIntent(client: VercelPoolClient, id?: string) {
  if (!id) return;
  const result = await client.query(
    "DELETE FROM storage_deletions WHERE id = $1 AND lease_token IS NULL AND attempts = 0 RETURNING id",
    [id],
  );
  if (!result.rowCount)
    throw new Error("Upload cleanup has already started. Please upload again.");
}

export async function deleteContextDocumentFromProject(input: {
  userId: string;
  projectId: string;
  documentId: string;
}): Promise<{ deleted: boolean }> {
  await ensureSchema();

  // Join projects so ownership is enforced in the DELETE itself (no separate pre-check round-trip).
  const { rows } = await sql<{ id: string }>`
    delete from context_documents cd
    using projects p
    where cd.id = ${input.documentId}
      and cd.project_id = ${input.projectId}
      and p.id = cd.project_id
      and p.user_id = ${input.userId}
    returning cd.id
  `;

  if (!rows[0]) {
    return { deleted: false };
  }

  return { deleted: true };
}

export async function deleteProjectForUser(input: {
  userId: string;
  projectId: string;
}): Promise<{ deleted: boolean }> {
  return deleteOwnedAndScrubChatReplay(input.userId, async (client) => {
    // Lock the project first, as its delete would. A contract can only join it through the foreign
    // key, whose check waits on this lock, so the contracts read next are exactly those its delete
    // cascades to.
    const { rowCount } = await client.query(
      "SELECT 1 FROM projects WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [input.projectId, input.userId],
    );
    if (!rowCount) return null;
    const { rows } = await client.query<{ ids: string[]; deleted: number }>(
      `WITH doomed AS MATERIALIZED (SELECT id FROM contracts WHERE project_id = $1),
         gone AS (DELETE FROM projects WHERE id = $1 AND user_id = $2 RETURNING id)
       SELECT array(SELECT id::text FROM doomed) AS ids, (SELECT count(*)::integer FROM gone) AS deleted`,
      [input.projectId, input.userId],
    );
    return rows[0]?.deleted ? rows[0].ids : null;
  });
}

// Children go before their parents and are scoped through an owned parent, so legacy rows behind
// foreign keys that migration 012 could not validate are removed too. Deleting contract files and
// context documents queues their stored objects in the storage_deletions outbox (012's triggers).
const DELETE_ACCOUNT_STATEMENTS = [
  "DELETE FROM chat_messages m USING chat_threads t WHERE t.id = m.thread_id AND t.user_id = $1",
  // Cascades to chat_attachments, chat_visuals, chat_files, chat_file_objects (private cleanup outbox) and tasks (chat_runs), whose commands,
  // events, actions, attempts, source captures, draft files and frozen browser page cache
  // (chat_browser_copies, an operational cache never exported) cascade from the run in turn, and so
  // do a unified turn's events, replay bodies and inbox. The thread also takes its queue, workspace
  // (chat_sandbox_sessions, chat_python_cells, chat_workspace_files), what is known about shared files
  // (chat_shared_files, with chat_files), previews and upload bindings;
  // its machines' cleanup intents stay and become due at once. The
  // thread row locks before its runs, and a worker still writing a run is waited for and swept.
  // Its delayed writes then fail their foreign keys or match no row, so nothing is recreated.
  "DELETE FROM chat_threads WHERE user_id = $1",
  "DELETE FROM analyses a USING contracts c WHERE c.id = a.contract_id AND c.user_id = $1",
  "DELETE FROM contract_files WHERE user_id = $1 OR contract_id IN (SELECT id FROM contracts WHERE user_id = $1)",
  "DELETE FROM contract_notes WHERE user_id = $1",
  "DELETE FROM clarify_decisions WHERE user_id = $1",
  "DELETE FROM contracts WHERE user_id = $1",
  "DELETE FROM context_documents d USING projects p WHERE p.id = d.project_id AND p.user_id = $1",
  "DELETE FROM projects WHERE user_id = $1",
  "DELETE FROM user_settings WHERE user_id = $1",
  "DELETE FROM push_subscriptions WHERE user_id = $1",
  // Lease keys are `<kind>:<owner>:<uuid>`; strip the 37-character `:<uuid>` to compare exactly.
  `DELETE FROM generation_operations
   WHERE left(entity_key, length(entity_key) - 37) IN ('contract:' || $1, 'chat:' || $1)`,
];

/**
 * Delete everything an owner has in one transaction. Stored objects are queued in the outbox and
 * removed by storage cleanup, never inline. Repeating the call deletes whatever is left. Saved chat
 * replay needs no scrubbing, because the threads go with the contracts they cite.
 *
 * Every owner-rooted insert (contracts, projects, settings, chat threads, contract notes,
 * clarify decisions)
 * share-locks the owner's application_users row, and every other owned row hangs off one of those.
 * Locking that row first waits for writes already under way, so the deletes below see them, and
 * blocks new ones until commit. Once the row is gone they insert nothing, so a request
 * authenticated before the deletion cannot recreate data afterwards. `keepLogin` keeps the row and the WorkOS mapping, so that a
 * retry after a failed WorkOS deletion resolves the session to the same owner and sweeps any late
 * writes; the final call removes them and retains a hashed subject revocation so stale sessions
 * cannot provision a new owner.
 */
export async function deleteAccountForUser(
  userId: string,
  options: { keepLogin?: boolean } = {},
): Promise<void> {
  await ensureSchema();
  const { principal } = admissionLimits(userId);
  const { removeCalendarConnection } = await import("./chat-runs/calendar/connection");
  let revoke: (() => Promise<boolean>) | undefined;
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM application_users WHERE id = $1 FOR UPDATE", [userId]);
    revoke = await removeCalendarConnection(client, userId);
    for (const statement of DELETE_ACCOUNT_STATEMENTS) {
      await client.query(statement, [userId]);
    }
    // Admission rows are keyed by the one-way hash of the owner ID.
    await client.query("DELETE FROM chat_admissions WHERE principal = $1", [principal]);
    await client.query("DELETE FROM chat_request_budgets WHERE bucket IN ($1, 'tasks:' || $1, 'sandbox:' || $1, 'cells:' || $1, 'workspaces:' || $1, 'previews:' || $1)", [principal]);
    if (!options.keepLogin) {
      await client.query(
        `INSERT INTO revoked_auth_identities(provider, subject_hash)
         SELECT provider, sha256(convert_to(subject, 'UTF8'))
         FROM auth_identities WHERE user_id = $1
         ON CONFLICT DO NOTHING`,
        [userId],
      );
      await client.query("DELETE FROM auth_identities WHERE user_id = $1", [userId]);
      await client.query("DELETE FROM application_users WHERE id = $1", [userId]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  // The local grant and in-flight consent are already gone. Never keep a
  // credential or an owner lock while retrying a remote revocation.
  await revoke?.().catch(() => false);
}

export type AccountExportContractFile = {
  id: string;
  contractId: string | null;
  fileName: string;
  contentType: string | null;
  sizeBytes: number | null;
  extractionMethod: string | null;
  extractionConfidence: number | null;
  createdAt: string;
  /** Internal object location, for reading the bytes; never part of the archive. */
  storageKey: string | null;
};

export type AccountExportContextDocument = {
  id: string;
  projectId: string;
  title: string;
  documentType: string;
  originalFilename: string | null;
  contentType: string | null;
  sizeBytes: number | null;
  wordCount: number | null;
  extractedText: string | null;
  extractionWarning: string | null;
  createdAt: string;
  updatedAt: string;
  /** Internal object location, for reading the bytes; never part of the archive. */
  storageKey: string | null;
};

/** One reply made as a unified turn. Its question and answer are among the chat's messages. */
export type AccountExportTurn = {
  id: string;
  threadId: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  workedMs: number | null;
  effortTrail: EffortEntry[];
  /** What a turn that had not ended had written so far. */
  liveReply?: { answerText: string; commentary: string[] };
  /** What the owner added, answered and decided while it worked. */
  addedMessages?: unknown[];
  questions?: unknown[];
  approvals?: unknown[];
};
type QueuedExport = {
  threadId: string;
  text: string;
  files: ChatFileInfo[];
  /** Versions of files it is about. */
  versions?: ChatFileInfo[];
  /** The level it waits to be answered at; null for Auto. */
  level: string | null;
  createdAt: string;
};

/** One version of a file that a chat's Python workspace made or fetched. An upload is among the chat's
 * files already, and a chart or a log says which cell made it. */
export type AccountExportWorkspaceFile = {
  threadId: string;
  id: string;
  path: string;
  revision: number;
  origin: string;
  mediaType: string;
  sizeBytes: number;
  /** SHA-256 of the bytes, in hex. */
  digest: string;
  createdAt: string;
  /** False when its bytes ended with the machine, so only its name is left. */
  saved: boolean;
  /** Of a file fetched from the web: the address it came from, and what it was called there. */
  source?: string;
  sourceName?: string;
};
export type AccountExportCell = {
  threadId: string;
  cell: number;
  description: string | null;
  code: string;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number | null;
  stdout: string | null;
  stderr: string | null;
  result: string | null;
  error: string | null;
};

export type AccountExportVisual = { id: string; threadId: string; title: string; description: string; createdAt: string };
export type AccountExportData = {
  chatVisuals?: AccountExportVisual[];
  workspaceFiles?: AccountExportWorkspaceFile[];
  pythonCells?: AccountExportCell[];
  chatTurns?: AccountExportTurn[];
  /** Messages still waiting to be sent, in order. */
  chatQueue?: QueuedExport[];
  calendarConnection?: { email: string; canSend: boolean; connectedAt: string };
  calendarDrafts?: Array<{ runId: string; id: string; invitation: import("./chat-runs/calendar/types").CalendarInvitation; createdAt:string }>;
  contracts: Array<{
    id: string;
    projectId: string | null;
    title: string;
    status: string;
    textContent: string | null;
    extractionWarning: string | null;
    confirmedJurisdiction: string | null;
    jurisdictionConfirmedAt: string | null;
    confirmedParty: string | null;
    partyConfirmedAt: string | null;
    /** The id of the earlier draft this contract revises, or null. */
    revisionOf: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
  contractFiles: AccountExportContractFile[];
  contractNotes: Array<ContractNotes & { contractId: string; createdAt: string; updatedAt: string }>;
  clarifyDecisions: ClarifyDecisionRecord[];
  analyses: AnalysisRecord[];
  projects: Array<{
    id: string;
    title: string;
    description: string | null;
    status: string;
    createdAt: string;
    updatedAt: string;
  }>;
  contextDocuments: AccountExportContextDocument[];
  chatThreads: Array<{
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    /** The chat's working checklist (update_plan), or null. */
    plan: ChatPlan | null;
  }>;
  chatMessages: Array<Omit<ChatMessageRecord, "agentMessages" | "contractEvidence" | "temporaryReads">>;
  chatFiles: Array<{
    id: string;
    fileId: string;
    revision: number;
    digest: string;
    threadId: string;
    filename: string;
    mediaType: string;
    sizeBytes: number;
    warning: string | null;
    createdAt: string;
    /** Only a file that a reply made: the version it was changed from, and what its check said. */
    basedOnRevision?: number;
    check?: string;
  }>;
  chatImages: Array<{ id: string; threadId: string; sizeBytes: number; createdAt: string }>;
  chatRuns: AccountExportChatRun[];
  /** The owner's commands to a task, with only their kind and any text they typed. */
  chatRunInstructions: Array<{
    runId: string;
    kind: ChatRunInstructionKind;
    text: string | null;
    createdAt: string;
  }>;
  /** The task's progress updates, as the chat showed them. */
  chatRunProgress: Array<{ runId: string; status: string; message: string; createdAt: string }>;
  /** What the owner was shown and decided, without signatures, raw tool results or authorization material. */
  chatRunActions: Array<{
    runId: string;
    id: string;
    tool: string;
    effect: string;
    state: string;
    receiptSummary: string | null;
    proposal: TaskApproval | null;
    approved: boolean | null;
    decidedAt: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
  chatRunJobs: Array<{
    runId: string;
    id: string;
    tool: string;
    goalVersion: number;
    status: string;
    summary: string;
    scriptVersion: string;
    inputVersions: string[];
    outputVersion: string | null;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    checks: number;
    createdAt: string;
  }>;
  chatRunSources: Array<{
    runId: string;
    id: string;
    url: string;
    title: string;
    /** The HTTP status the page answered with. */
    httpStatus: number;
    passage: string;
    /** SHA-256 of the passage, in hex. */
    digest: string;
    capturedAt: string;
    /** What the browser showed when it captured the page. Only browser captures have it. */
    browserState?: string;
    /** The capture's PNG, whose bytes are read with getChatRunScreenshotForUser. */
    screenshot?: { sizeBytes: number; digest: string };
    /** The browser session (browser_open action id) this capture belongs to. */
    browserSession?: string;
    /** The address the page showed when the browser captured it. */
    browserLocation?: string;
    /** The confirmed steps that led to this capture. */
    browserSteps?: Array<{ label: string; url?: string }>;
  }>;
  /** Every draft file version; bytes are read one at a time with getChatRunFileForUser. */
  chatRunFiles: Array<{
    runId: string;
    id: string;
    fileId: string;
    revision: number;
    filename: string;
    mediaType: string;
    sizeBytes: number;
    /** SHA-256 of the bytes, in hex. */
    digest: string;
    /** True once the version was delivered as the chat download with the same id. */
    published: boolean;
    createdAt: string;
  }>;
  /** `notify`: some browser gets notifications. Which ones is a credential, and stays out. */
  settings: (Omit<UserSettingsRecord, "userId"> & { notify: boolean }) | null;
};

export type AccountExportRunRequirement = {
  id: string;
  /** Which of the owner's instructions it came from: 0 is the request, then each change. */
  instruction: number | null;
  criterion: string;
  evidence: string | null;
  dependsOn: string[];
  exception: string | null;
};

export type AccountExportRunCheck = {
  requirementId: string;
  goalVersion: number | null;
  status: string;
  feedback: string | null;
  sourceIds: string[];
};

/** The latest result of one check, without the digests of what it read and judged. */
export type AccountExportRunRecord = {
  /** null for a check of the whole reply, such as its citations. */
  requirementId: string | null;
  /** What was checked, such as "row:<product>" or "file:<name>". */
  subject: string;
  goalVersion: number | null;
  /** The family of checks it belongs to, such as "comparison" or "files". */
  check: string;
  result: string;
  feedback: string | null;
  note: string | null;
  /** The ids of the captured sources that support the result. */
  evidence: string[];
};

/** An earlier check result that stopped counting, and why. */
export type AccountExportRunInvalidation = {
  requirementId: string | null;
  subject: string;
  goalVersion: number | null;
  reason: string;
  detail: string | null;
};

/** What kept a requirement from being met, and how to unblock it. */
export type AccountExportRunBlocker = {
  requirementId: string;
  subject: string;
  goalVersion: number | null;
  reason: string;
  unblock: string | null;
};

const optionalString = (value: unknown) => (typeof value === "string" ? value : null);
const stringList = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const optionalVersion = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null);

// Named fields only. Anything else a checkpoint keeps beside them stays private.
function exportRunRequirements(value: unknown): AccountExportRunRequirement[] {
  return (Array.isArray(value) ? value : []).flatMap((item) =>
    isRecord(item) && typeof item.id === "string" && typeof item.criterion === "string"
      ? [{
          id: item.id,
          instruction: Number.isSafeInteger(item.instruction) ? (item.instruction as number) : null,
          criterion: item.criterion,
          evidence: optionalString(item.evidence),
          dependsOn: stringList(item.dependsOn),
          exception: optionalString(item.exception),
        }]
      : [],
  );
}

function exportRunChecks(value: unknown): AccountExportRunCheck[] {
  return (Array.isArray(value) ? value : []).flatMap((item) =>
    isRecord(item) && typeof item.requirementId === "string" && typeof item.status === "string"
      ? [{
          requirementId: item.requirementId,
          goalVersion: Number.isSafeInteger(item.goalVersion) ? (item.goalVersion as number) : null,
          status: item.status,
          feedback: optionalString(item.feedback),
          sourceIds: stringList(item.sourceIds),
        }]
      : [],
  );
}

// Check records keep their input sets, output digests, verifier, failure kind, verified row and
// sequence private, as the checkpoint keeps its coverage, review points, strikes and summary.
function exportRunRecords(value: unknown): AccountExportRunRecord[] {
  return (Array.isArray(value) ? value : []).flatMap((item) =>
    isRecord(item) && typeof item.subject === "string" && typeof item.family === "string"
      && typeof item.result === "string"
      ? [{
          requirementId: optionalString(item.requirementId),
          subject: item.subject,
          goalVersion: optionalVersion(item.goalVersion),
          check: item.family,
          result: item.result,
          feedback: optionalString(item.feedback),
          note: optionalString(item.note),
          evidence: stringList(item.evidence),
        }]
      : [],
  );
}

function exportRunInvalidations(value: unknown): AccountExportRunInvalidation[] {
  return (Array.isArray(value) ? value : []).flatMap((item) =>
    isRecord(item) && typeof item.subject === "string" && typeof item.reason === "string"
      ? [{
          requirementId: optionalString(item.requirementId),
          subject: item.subject,
          goalVersion: optionalVersion(item.goalVersion),
          reason: item.reason,
          detail: optionalString(item.detail),
        }]
      : [],
  );
}

function exportRunBlockers(value: unknown): AccountExportRunBlocker[] {
  return (Array.isArray(value) ? value : []).flatMap((item) =>
    isRecord(item) && typeof item.requirementId === "string" && typeof item.subject === "string"
      && typeof item.reason === "string"
      ? [{
          requirementId: item.requirementId,
          subject: item.subject,
          goalVersion: optionalVersion(item.goalVersion),
          reason: item.reason,
          unblock: optionalString(item.unblock),
        }]
      : [],
  );
}

// Owner command kinds. Any other command body is internal and stays out of the export.
const CHAT_RUN_INSTRUCTION_KINDS = ["cancel_job", "pause", "resume", "stop", "steer", "queue_next", "approval", "reconcile"] as const;
export type ChatRunInstructionKind = (typeof CHAT_RUN_INSTRUCTION_KINDS)[number];

/**
 * A background task from a saved chat: what the owner asked for, the goal's requirements and
 * checks, its check history, blockers, assumptions and optional ideas, and where it got to.
 * Leases, dispatch and workflow state, digests, usage, the private checkpoint and its candidate
 * answers are never read.
 */
export type AccountExportChatRun = {
  id: string;
  threadId: string;
  status: string;
  /** The latest progress line the chat showed. */
  statusMessage: string;
  budgetMinutes: number;
  goalVersion: number;
  requestText: string | null;
  /** Descriptors of the files attached to the request, whose bytes export with the chat's files. */
  requestFiles: ChatFileInfo[];
  requirements: AccountExportRunRequirement[];
  /** Each requirement's checks, without the verifier or the digest of the answer it checked. */
  checks: AccountExportRunCheck[];
  /** The latest result of each check SignLoop ran on the task's work. */
  records: AccountExportRunRecord[];
  /** Earlier check results that stopped counting, and why. */
  invalidations: AccountExportRunInvalidation[];
  blockers: AccountExportRunBlocker[];
  assumptions: string[];
  /** Optional ideas the task suggested and did not do. */
  improvements: string[];
  userMessageId: string | null;
  assistantMessageId: string | null;
  createdAt: string;
  startedAt: string | null;
  deadlineAt: string | null;
  completedAt: string | null;
};

// Every query is scoped to the owner, directly or through an owned parent, with the same reach as
// DELETE_ACCOUNT_STATEMENTS. Operational rows (leases, admissions, budgets, the storage outbox and
// the login mapping) are never read, nor are a task's leases, dispatch state, attempts, usage,
// private checkpoint, tool inputs and results, or its frozen browser page cache
// (chat_browser_copies, a cascaded operational cache dropped when a run ends and never exported).
// Chat file, image, task draft and screenshot bytes stay in the database; the archive loads them
// one at a time with getChatFileForUser, getChatImageForUser, getChatRunFileForUser and
// getChatRunScreenshotForUser.
const ACCOUNT_EXPORT_QUERIES = {
  contracts: `SELECT id, project_id AS "projectId", title, status, text_content AS "textContent",
      extraction_warning AS "extractionWarning", confirmed_jurisdiction AS "confirmedJurisdiction",
      jurisdiction_confirmed_at AS "jurisdictionConfirmedAt", confirmed_party AS "confirmedParty",
      party_confirmed_at AS "partyConfirmedAt", revision_of AS "revisionOf",
      created_at AS "createdAt", updated_at AS "updatedAt"
    FROM contracts WHERE user_id = $1 ORDER BY created_at, id`,
  contractFiles: `SELECT id, contract_id AS "contractId", file_name AS "fileName",
      content_type AS "contentType", size_bytes AS "sizeBytes", extraction_method AS "extractionMethod",
      extraction_confidence AS "extractionConfidence", created_at AS "createdAt",
      coalesce(storage_key, blob_path) AS "storageKey"
    FROM contract_files
    WHERE user_id = $1 OR contract_id IN (SELECT id FROM contracts WHERE user_id = $1)
    ORDER BY created_at, id`,
  contractNotes: `SELECT ${CONTRACT_NOTES_COLUMNS}
    FROM contract_notes WHERE user_id = $1 ORDER BY created_at, contract_id`,
  clarifyDecisions: `SELECT ${CLARIFY_DECISION_COLUMNS}
    FROM clarify_decisions WHERE user_id = $1 ORDER BY created_at, id`,
  analyses: `SELECT a.id, a.contract_id AS "contractId", a.risk_badge AS "riskBadge",
      a.result_json AS "resultJson", a.llm_provider AS "llmProvider", a.llm_model AS "llmModel",
      a.llm_prompt_tokens AS "llmPromptTokens", a.llm_completion_tokens AS "llmCompletionTokens",
      a.processing_time_ms AS "processingTimeMs", a.created_at AS "createdAt"
    FROM analyses a JOIN contracts c ON c.id = a.contract_id
    WHERE c.user_id = $1 ORDER BY a.created_at, a.id`,
  projects: `SELECT id, title, description, status, created_at AS "createdAt", updated_at AS "updatedAt"
    FROM projects WHERE user_id = $1 ORDER BY created_at, id`,
  contextDocuments: `SELECT d.id, d.project_id AS "projectId", d.title, d.document_type AS "documentType",
      d.original_filename AS "originalFilename", d.content_type AS "contentType",
      d.size_bytes AS "sizeBytes", d.word_count AS "wordCount", d.extracted_text AS "extractedText",
      d.extraction_warning AS "extractionWarning", d.created_at AS "createdAt",
      d.updated_at AS "updatedAt", d.storage_key AS "storageKey"
    FROM context_documents d JOIN projects p ON p.id = d.project_id
    WHERE p.user_id = $1 ORDER BY d.created_at, d.id`,
  chatThreads: `SELECT id, title, created_at AS "createdAt", updated_at AS "updatedAt",
      plan_json AS plan, plan_updated_at AS "planUpdatedAt", effort_level AS "thinkingLevel"
    FROM chat_threads WHERE user_id = $1 ORDER BY created_at, id`,
  // The model's private tool transcript (agentMessages) is replay state, not conversation.
  chatMessages: `SELECT m.id, m.thread_id AS "threadId", m.role, m.content, m.position,
      m.created_at AS "createdAt", m.metadata_json - 'agentMessages' AS metadata
    FROM chat_messages m JOIN chat_threads t ON t.id = m.thread_id
    WHERE t.user_id = $1 ORDER BY m.thread_id, m.position, m.created_at`,
  chatFiles: `SELECT f.id, f.file_id AS "fileId", f.revision, f.digest, f.thread_id AS "threadId", f.filename, f.media_type AS "mediaType",
      f.size_bytes AS "sizeBytes", f.warning, f.created_at AS "createdAt", s.base_revision AS "basedOnRevision", s.state AS "check"
    FROM chat_files f JOIN chat_threads t ON t.id = f.thread_id LEFT JOIN chat_shared_files s ON s.id = f.id
    WHERE t.user_id = $1 ORDER BY f.created_at, f.id`,
  chatVisuals: `SELECT v.id, v.thread_id AS "threadId", v.title, v.description, v.created_at AS "createdAt"
    FROM chat_visuals v JOIN chat_threads t ON t.id = v.thread_id
    WHERE t.user_id = $1 ORDER BY v.created_at, v.id`,
  chatImages: `SELECT a.id, a.thread_id AS "threadId", octet_length(a.image_data) AS "sizeBytes",
      a.created_at AS "createdAt"
    FROM chat_attachments a JOIN chat_threads t ON t.id = a.thread_id
    WHERE t.user_id = $1 ORDER BY a.created_at, a.id`,
  // Only named JSON fields are read from a task's input and checkpoint. Its ledgers below follow
  // the task's order, so each groups under its task in one pass. A unified turn is not a task: its
  // question and answer are messages, and chatTurns lists it by status and time only.
  chatRuns: `SELECT r.id, r.thread_id AS "threadId", r.status, r.last_message AS "statusMessage",
      r.budget_minutes AS "budgetMinutes", r.goal_version AS "goalVersion",
      CASE WHEN jsonb_typeof(r.input_json->'text') = 'string' THEN r.input_json->>'text' END AS "requestText",
      r.input_json->'files' AS "requestFiles", r.work_json->'requirements' AS requirements,
      r.work_json->'checks' AS checks, r.work_json->'records' AS records,
      r.work_json->'invalidations' AS invalidations, r.work_json->'blockers' AS blockers,
      r.work_json->'assumptions' AS assumptions, r.work_json->'improvements' AS improvements,
      r.user_message_id AS "userMessageId",
      r.assistant_message_id AS "assistantMessageId", r.created_at AS "createdAt",
      r.started_at AS "startedAt", r.deadline_at AS "deadlineAt", r.completed_at AS "completedAt"
    FROM chat_runs r JOIN chat_threads t ON t.id = r.thread_id
    WHERE t.user_id = $1 AND r.runtime_version < 4 ORDER BY r.created_at, r.id`,
  // A turn's events, saved steps, usage and lease are working state and never exported. One that has
  // not ended adds the text it had shown.
  chatTurns: `SELECT r.id, r.thread_id AS "threadId", r.status, r.started_at AS "startedAt",
      r.completed_at AS "completedAt", r.work_json#>'{settled,workedMs}' AS "workedMs",
      coalesce(r.work_json#>'{settled,effortTrail}', '[]'::jsonb) AS "effortTrail",
      CASE WHEN r.completed_at IS NULL THEN ${LIVE_TURN_SQL} END AS live,
      (SELECT coalesce(jsonb_agg(CASE WHEN i.artifact_refs = '[]' THEN '{}'::jsonb ELSE jsonb_build_object('versions', i.artifact_refs) END
          || jsonb_build_object('text', i.text, 'createdAt', i.created_at,
          'read', i.seq <= coalesce((r.work_json->>'consumedInbox')::integer, 0)) ORDER BY i.seq), '[]')
        FROM chat_turn_inbox i WHERE i.run_id = r.id) AS "addedMessages",
      (SELECT coalesce(jsonb_agg(jsonb_build_object('question', a.input_json->'question',
          'options', a.input_json->'options', 'waited', a.input_json->'blocking',
          'answer', a.result_json->'answer') ORDER BY a.batch, a.ordinal), '[]')
        FROM chat_run_actions a WHERE a.run_id = r.id AND a.tool = 'ask_owner') AS questions,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('tool', a.tool, 'state', a.state,
          'proposal', (a.approval_json->'preview') - 'operationId' - 'goalVersion' - 'cost', 'input', a.input_json,
          'approved', a.approved, 'decidedAt', a.decided_at, 'summary', a.receipt_json->'summary')
          ORDER BY a.batch, a.ordinal), '[]')
        FROM chat_run_actions a WHERE a.run_id = r.id AND a.approval_json IS NOT NULL) AS approvals
    FROM chat_runs r JOIN chat_threads t ON t.id = r.thread_id
    WHERE t.user_id = $1 AND r.runtime_version >= 4 ORDER BY r.created_at, r.id`,
  chatQueue: `SELECT q.thread_id AS "threadId", q.text, q.level, q.files_json AS files, q.artifact_refs AS versions, q.created_at AS "createdAt"
    FROM chat_thread_queue q JOIN chat_threads t ON t.id = q.thread_id
    WHERE t.user_id = $1 ORDER BY q.thread_id, q.position`,
  // Digests of receipts, sessions, machine names and object keys are working state and stay out.
  workspaceFiles: `SELECT f.thread_id AS "threadId", f.id, f.path, f.revision, f.origin, f.media_type AS "mediaType",
      f.size_bytes::float8 AS "sizeBytes", f.digest, f.created_at AS "createdAt", f.sync_state = 'stored' AS saved,
      CASE WHEN f.origin='download' THEN f.source_revision END AS source, CASE WHEN f.origin='download' THEN f.display_name END AS "sourceName"
    FROM chat_workspace_files f JOIN chat_threads t ON t.id = f.thread_id
    WHERE t.user_id = $1 AND NOT f.deleted AND f.origin <> 'upload' ORDER BY f.thread_id, f.path, f.revision`,
  pythonCells: `SELECT c.thread_id AS "threadId", c.seq AS cell, c.description, c.code, c.status,
      c.started_at AS "startedAt", c.finished_at AS "finishedAt", c.elapsed_ms AS "elapsedMs", c.stdout, c.stderr,
      c.result_text AS result, c.error_json->>'detail' AS error
    FROM chat_python_cells c JOIN chat_threads t ON t.id = c.thread_id
    WHERE t.user_id = $1 ORDER BY c.thread_id, c.seq`,
  chatRunInstructions: `SELECT c.run_id AS "runId", c.body->>'type' AS kind,
      CASE WHEN jsonb_typeof(c.body->'text') = 'string' THEN c.body->>'text' END AS text,
      c.created_at AS "createdAt"
    FROM chat_run_commands c JOIN chat_runs r ON r.id = c.run_id JOIN chat_threads t ON t.id = r.thread_id
    WHERE t.user_id = $1 AND r.runtime_version < 4
      AND c.body->>'type' IN (${CHAT_RUN_INSTRUCTION_KINDS.map((kind) => `'${kind}'`).join(", ")})
    ORDER BY r.created_at, r.id, c.seq`,
  chatRunProgress: `SELECT e.run_id AS "runId", e.status, e.message, e.created_at AS "createdAt"
    FROM chat_run_events e JOIN chat_runs r ON r.id = e.run_id JOIN chat_threads t ON t.id = r.thread_id
    WHERE t.user_id = $1 ORDER BY r.created_at, r.id, e.seq`,
  // Reads and private drafts need no decision. A receipt contributes only its public summary.
  chatRunActions: `SELECT a.run_id AS "runId", a.id, a.tool, a.effect, a.state,
      a.approval_json->'preview' AS proposal, a.approved, a.decided_at AS "decidedAt",
      CASE WHEN jsonb_typeof(a.receipt_json->'summary') = 'string'
        THEN left(a.receipt_json->>'summary', 2000) END AS "receiptSummary",
      a.created_at AS "createdAt", a.updated_at AS "updatedAt"
    FROM chat_run_actions a JOIN chat_runs r ON r.id = a.run_id JOIN chat_threads t ON t.id = r.thread_id
    WHERE t.user_id = $1 AND r.runtime_version < 4 AND a.effect IN ('local', 'external')
      AND (a.approval_json IS NOT NULL OR a.state IN ('succeeded', 'failed', 'unknown', 'denied'))
    ORDER BY r.created_at, r.id, a.batch, a.ordinal`,
  // Only public result fields and references to the owner's archived file versions.
  chatRunJobs: `SELECT a.run_id AS "runId", a.id, a.tool, a.goal_version AS "goalVersion",
      a.receipt_json->>'status' AS status, left(a.receipt_json->>'summary',500) AS summary,
      a.receipt_json#>>'{script,id}' AS "scriptVersion",
      ARRAY(SELECT v->>'id' FROM jsonb_array_elements(a.receipt_json->'inputs') AS v) AS "inputVersions",
      a.receipt_json#>>'{output,id}' AS "outputVersion", a.receipt_json->'exitCode' AS "exitCode",
      left(a.receipt_json->>'stdout',8192) AS stdout, left(a.receipt_json->>'stderr',8192) AS stderr,
      jsonb_array_length(a.receipt_json->'checks') AS checks, a.created_at AS "createdAt"
    FROM chat_run_actions a JOIN chat_runs r ON r.id = a.run_id JOIN chat_threads t ON t.id = r.thread_id
    WHERE t.user_id = $1 AND a.tool IN ('run_code','run_tests') AND a.receipt_json->>'kind'='compute-v1'
    ORDER BY r.created_at, r.id, a.batch, a.ordinal`,
  // A screenshot contributes its size and digest. octet_length reads the stored size, not the bytes.
  chatRunSources: `SELECT s.run_id AS "runId", s.id, s.source_url AS url, s.title, s.status AS "httpStatus",
      s.passage, s.digest, s.captured_at AS "capturedAt", s.browser_state AS "browserState",
      CASE WHEN s.screenshot IS NOT NULL THEN jsonb_build_object(
        'sizeBytes', octet_length(s.screenshot), 'digest', s.screenshot_digest) END AS screenshot,
      s.browser_session AS "browserSession", s.browser_location AS "browserLocation",
      s.browser_steps AS "browserSteps"
    FROM chat_run_sources s JOIN chat_runs r ON r.id = s.run_id JOIN chat_threads t ON t.id = r.thread_id
    WHERE t.user_id = $1 ORDER BY r.created_at, r.id, s.captured_at, s.id`,
  // Publishing keeps a version's id as its chat download's id (migration 030).
  chatRunFiles: `SELECT f.run_id AS "runId", f.id, f.file_id AS "fileId", f.revision, f.filename,
      f.media_type AS "mediaType", f.size_bytes AS "sizeBytes", f.digest,
      EXISTS (SELECT 1 FROM chat_files cf WHERE cf.id = f.id AND cf.thread_id = r.thread_id) AS published,
      f.created_at AS "createdAt"
    FROM chat_run_files f JOIN chat_runs r ON r.id = f.run_id JOIN chat_threads t ON t.id = r.thread_id
    WHERE t.user_id = $1 ORDER BY r.created_at, r.id, f.created_at, f.revision, f.id`,
  settings: `SELECT primary_model AS "primaryModel", personality, follow_up AS "followUp",
      long_work_ask AS "longWorkAsk", effort_auto AS "effortAuto", code_execution AS "codeExecution",
      EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id = $1) AS notify, notify_titles AS "notifyTitles", updated_at AS "updatedAt"
    FROM user_settings WHERE user_id = $1`,
} as const;

/**
 * Read everything an owner keeps in SignLoop for a data export, from one consistent snapshot.
 * File bytes are not loaded here: stored objects are read by key and chat files and images by ID
 * while the archive streams.
 */
export async function getAccountExportForUser(userId: string): Promise<AccountExportData> {
  await ensureSchema();
  const client = await sql.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const read = async <T extends Record<string, unknown>>(query: string) =>
      (await client.query<T>(query, [userId])).rows;
    const calendar = (await read<NonNullable<AccountExportData["calendarConnection"]>>(
      'SELECT email, can_send AS "canSend", created_at AS "connectedAt" FROM calendar_connections WHERE user_id=$1',
    ))[0];
    const drafts = await read<NonNullable<AccountExportData["calendarDrafts"]>[number]>(
      // The saved invitation is the one SignLoop composed: the task's slot and
      // guests with the draft's title and description.
      `SELECT r.id AS "runId", a.id, a.result_json->'invitation' AS invitation, a.created_at AS "createdAt"
       FROM chat_run_actions a JOIN chat_runs r ON r.id=a.run_id JOIN chat_threads t ON t.id=r.thread_id
       WHERE t.user_id=$1 AND r.runtime_version=3 AND a.tool='draft_invitation' AND a.effect='draft' AND a.state='succeeded'
         AND jsonb_typeof(a.result_json->'invitation')='object'
       ORDER BY r.created_at, r.id, a.batch, a.ordinal`,
    );
    const turns = (
      await read<Omit<AccountExportTurn, "liveReply"> & { live: unknown }>(
        ACCOUNT_EXPORT_QUERIES.chatTurns,
      )
    ).map(({ live, addedMessages, questions, approvals, ...saved }): AccountExportTurn => {
      const turn = {
        ...saved,
        ...(addedMessages?.length ? { addedMessages } : {}),
        ...(questions?.length ? { questions } : {}),
        ...(approvals?.length ? { approvals } : {}),
      };
      if (!live) return turn;
      const { answerText, commentary, activeMs, effortTrail } = parseLiveTurn(live);
      return {
        ...turn,
        workedMs: Math.round(activeMs),
        effortTrail,
        liveReply: { answerText, commentary: commentary.map(({ text }) => text) },
      };
    });
    const queued = (
      await read<QueuedExport & { files: unknown; versions: unknown }>(ACCOUNT_EXPORT_QUERIES.chatQueue)
    ).map(({ versions, ...item }): QueuedExport => {
      const named = parseChatFileInfos(versions);
      return { ...item, files: parseChatFileInfos(item.files), ...(named.length ? { versions: named } : {}) };
    });
    const workspaceFiles = await read<AccountExportWorkspaceFile>(ACCOUNT_EXPORT_QUERIES.workspaceFiles);
    const pythonCells = await read<AccountExportCell>(ACCOUNT_EXPORT_QUERIES.pythonCells);
    const chatVisuals = await read<AccountExportVisual>(ACCOUNT_EXPORT_QUERIES.chatVisuals);
    const data: AccountExportData = {
      ...(chatVisuals.length ? { chatVisuals } : {}),
      ...(workspaceFiles.length ? { workspaceFiles } : {}),
      ...(pythonCells.length ? { pythonCells } : {}),
      ...(turns.length ? { chatTurns: turns } : {}),
      ...(queued.length ? { chatQueue: queued } : {}),
      ...(calendar ? {calendarConnection:calendar} : {}),
      ...(drafts.length ? {calendarDrafts:drafts} : {}),
      contracts: await read(ACCOUNT_EXPORT_QUERIES.contracts),
      contractFiles: await read(ACCOUNT_EXPORT_QUERIES.contractFiles),
      contractNotes: await read(ACCOUNT_EXPORT_QUERIES.contractNotes),
      clarifyDecisions: await read(ACCOUNT_EXPORT_QUERIES.clarifyDecisions),
      analyses: (await read<AnalysisRow>(ACCOUNT_EXPORT_QUERIES.analyses)).map(mapAnalysisRow),
      projects: await read(ACCOUNT_EXPORT_QUERIES.projects),
      contextDocuments: await read(ACCOUNT_EXPORT_QUERIES.contextDocuments),
      chatThreads: (
        await read<{
          id: string;
          title: string;
          createdAt: string;
          updatedAt: string;
          plan: unknown;
          planUpdatedAt: unknown;
          thinkingLevel: string | null;
        }>(ACCOUNT_EXPORT_QUERIES.chatThreads)
      ).map(({ plan, planUpdatedAt, thinkingLevel, ...thread }) => ({
        ...thread,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        plan: toChatPlan({ plan, planUpdatedAt }),
      })),
      chatMessages: (
        await read<{
          id: string;
          threadId: string;
          role: string;
          content: string;
          position: number;
          createdAt: string;
          metadata: unknown;
        }>(ACCOUNT_EXPORT_QUERIES.chatMessages)
      ).map((row) => {
        const metadata = parseJsonObject(row.metadata);
        const webSources = parseWebSources(metadata.webSources);
        return {
          ...mapChatMessageRow(row, "omit"),
          ...(webSources?.length ? { webSources } : {}),
        };
      }),
      chatFiles: (
        await read<AccountExportData["chatFiles"][number] & { basedOnRevision: number | null; check: string | null }>(
          ACCOUNT_EXPORT_QUERIES.chatFiles,
        )
      ).map(({ basedOnRevision, check, ...file }) => ({
        ...file,
        ...(basedOnRevision ? { basedOnRevision } : {}),
        ...(check ? { check } : {}),
      })),
      chatImages: await read(ACCOUNT_EXPORT_QUERIES.chatImages),
      chatRuns: (
        await read<
          Omit<
            AccountExportChatRun,
            "requestFiles" | "requirements" | "checks" | "records" | "invalidations" | "blockers" | "assumptions"
              | "improvements"
          > & {
            requestFiles: unknown;
            requirements: unknown;
            checks: unknown;
            records: unknown;
            invalidations: unknown;
            blockers: unknown;
            assumptions: unknown;
            improvements: unknown;
          }
        >(ACCOUNT_EXPORT_QUERIES.chatRuns)
      ).map((run) => ({
        ...run,
        // Descriptor fields only: the parser drops anything else the input kept.
        requestFiles: parseChatFileInfos(run.requestFiles),
        requirements: exportRunRequirements(run.requirements),
        checks: exportRunChecks(run.checks),
        records: exportRunRecords(run.records),
        invalidations: exportRunInvalidations(run.invalidations),
        blockers: exportRunBlockers(run.blockers),
        assumptions: stringList(run.assumptions),
        improvements: stringList(run.improvements),
      })),
      chatRunInstructions: await read(ACCOUNT_EXPORT_QUERIES.chatRunInstructions),
      chatRunProgress: await read(ACCOUNT_EXPORT_QUERIES.chatRunProgress),
      chatRunActions: await read(ACCOUNT_EXPORT_QUERIES.chatRunActions),
      chatRunJobs: await read(ACCOUNT_EXPORT_QUERIES.chatRunJobs),
      chatRunSources: (
        await read<
          Omit<
            AccountExportData["chatRunSources"][number],
            "browserState" | "screenshot" | "browserSession" | "browserLocation" | "browserSteps"
          > & {
            browserState: string | null;
            screenshot: { sizeBytes: number; digest: string } | null;
            browserSession: string | null;
            browserLocation: string | null;
            browserSteps: Array<{ label: string; url?: string }> | null;
          }
        >(ACCOUNT_EXPORT_QUERIES.chatRunSources)
      ).map(({ browserState, screenshot, browserSession, browserLocation, browserSteps, ...source }) => ({
        ...source,
        ...(browserState === null ? {} : { browserState }),
        ...(screenshot ? { screenshot } : {}),
        ...(browserSession === null ? {} : { browserSession }),
        ...(browserLocation === null ? {} : { browserLocation }),
        ...(browserSteps === null ? {} : { browserSteps }),
      })),
      chatRunFiles: await read(ACCOUNT_EXPORT_QUERIES.chatRunFiles),
      settings: (await read<NonNullable<AccountExportData["settings"]>>(ACCOUNT_EXPORT_QUERIES.settings))[0] ?? null,
    };
    await client.query("COMMIT");
    return data;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** One draft file version's bytes, only through the owner's chat and its task. */
export async function getChatRunFileForUser(
  userId: string,
  threadId: string,
  runId: string,
  versionId: string,
): Promise<Buffer | null> {
  await ensureSchema();
  const { rows } = await sql.query<FileBytes>(
    `SELECT f.file_data AS data, f.digest, f.size_bytes AS size, o.storage_key AS "storageKey"
     FROM chat_run_files f
     JOIN chat_runs r ON r.id = f.run_id
     JOIN chat_threads t ON t.id = r.thread_id
     LEFT JOIN chat_file_objects o ON o.version_id=f.id AND o.thread_id=t.id
     WHERE t.user_id = $1 AND t.id = $2 AND r.id = $3 AND f.id = $4`,
    [userId, threadId, runId, versionId],
  );
  return rows[0] ? loadChatBytes(rows[0]) : null;
}

/** Recheck the actual bytes before serving or archiving a stored capture. */
export function isVerifiedChatRunScreenshot(data: Uint8Array, digest: string): boolean {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.length);
  return validScreenshot(bytes) && createHash("sha256").update(bytes).digest("hex") === digest;
}

/**
 * One browser capture's screenshot and its stored digest, only through the owner's task (and the
 * owner's chat, when given). Passage-only sources have none. The caller verifies the bytes with
 * isVerifiedChatRunScreenshot.
 */
export async function getChatRunScreenshotForUser(
  userId: string,
  runId: string,
  sourceId: string,
  threadId?: string,
): Promise<{ data: Buffer; digest: string } | null> {
  await ensureSchema();
  const { rows } = await sql.query<{ data: Buffer; digest: string }>(
    `SELECT s.screenshot AS data, s.screenshot_digest AS digest
     FROM chat_run_sources s
     JOIN chat_runs r ON r.id = s.run_id
     JOIN chat_threads t ON t.id = r.thread_id
     WHERE t.user_id = $1 AND r.id = $2 AND s.id = $3 AND ($4::uuid IS NULL OR t.id = $4)
       AND s.browser_state IS NOT NULL AND s.screenshot IS NOT NULL
       AND octet_length(s.screenshot) <= ${MAX_SCREENSHOT}`,
    [userId, runId, sourceId, threadId ?? null],
  );
  return rows[0] ?? null;
}

export async function getUserSettingsByUserId(
  userId: string,
): Promise<UserSettingsRecord | null> {
  await ensureSchema();

  const { rows } = await sql<UserSettingsRecord>`
    select
      user_id as "userId",
      primary_model as "primaryModel",
      personality as "personality",
      follow_up as "followUp",
      long_work_ask as "longWorkAsk",
      code_execution as "codeExecution",
      effort_auto as "effortAuto",
      notify_titles as "notifyTitles",
      updated_at as "updatedAt"
    from user_settings
    where user_id = ${userId}
    limit 1
  `;

  return rows[0] ?? null;
}

export async function upsertUserSettings(input: {
  userId: string;
  primaryModel?: PrimaryModel;
  personality?: PersonalityMode;
  followUp?: FollowUp;
  longWorkAsk?: boolean;
  codeExecution?: UserSettingsRecord["codeExecution"];
  effortAuto?: boolean;
  notifyTitles?: boolean;
}): Promise<UserSettingsRecord> {
  await ensureSchema();
  const { rows } = await sql<UserSettingsRecord>`
    INSERT INTO user_settings(user_id, primary_model, personality, follow_up, long_work_ask, effort_auto, code_execution, notify_titles, updated_at)
    SELECT id, ${input.primaryModel ?? null}::text, ${input.personality ?? null}::text,
      ${input.followUp ?? "steer"}::text, ${input.longWorkAsk ?? false}::boolean, ${input.effortAuto ?? true}::boolean, ${input.codeExecution ?? "auto"}::text, ${input.notifyTitles ?? false}::boolean, now()
    FROM application_users WHERE id = ${input.userId} FOR SHARE
    ON CONFLICT (user_id) DO UPDATE SET
      primary_model = CASE WHEN ${input.primaryModel !== undefined} THEN excluded.primary_model ELSE user_settings.primary_model END,
      personality = CASE WHEN ${input.personality !== undefined} THEN excluded.personality ELSE user_settings.personality END,
      follow_up = CASE WHEN ${input.followUp !== undefined} THEN excluded.follow_up ELSE user_settings.follow_up END,
      code_execution = CASE WHEN ${input.codeExecution !== undefined} THEN excluded.code_execution ELSE user_settings.code_execution END,
      long_work_ask = CASE WHEN ${input.longWorkAsk !== undefined} THEN excluded.long_work_ask ELSE user_settings.long_work_ask END,
      effort_auto = CASE WHEN ${input.effortAuto !== undefined} THEN excluded.effort_auto ELSE user_settings.effort_auto END,
      notify_titles = CASE WHEN ${input.notifyTitles !== undefined} THEN excluded.notify_titles ELSE user_settings.notify_titles END,
      updated_at = now()
    RETURNING user_id AS "userId", primary_model AS "primaryModel", personality,
      follow_up AS "followUp", long_work_ask AS "longWorkAsk", effort_auto AS "effortAuto", code_execution AS "codeExecution",
      notify_titles AS "notifyTitles", updated_at AS "updatedAt"
  `;
  if (!rows[0]) throw new Error("Failed to save user settings");
  return rows[0];
}

const ESCALATION_STATUSES = ["completed", "partial", "blocked", "cancelled", "failed"] as const;

/** Normalize stored metadata, omitting private replay and stale evidence when requested. */
function mapChatMessageRow(
  row: {
    id: string;
    threadId: string;
    role: string;
    content: string;
    position: number;
    createdAt: string;
    metadata?: unknown;
  },
  replayState: "include" | "omit" = "include",
): ChatMessageRecord {
  const role: ChatMessageRole =
    row.role === "system" || row.role === "assistant" ? row.role : "user";

  const metadata = parseJsonObject(row.metadata);
  const model =
    typeof metadata.model === "string" && metadata.model.trim()
      ? metadata.model
      : null;
  const provider =
    typeof metadata.provider === "string" && metadata.provider.trim()
      ? metadata.provider
      : null;
  const interrupted = metadata.interrupted === true
    ? (metadata.interruptedReason === "error" ? "error" : "stopped")
    : null;
  const quoteChecks = parseChatQuoteChecks(metadata.quoteChecks);
  const expired = metadata.checkpointExpired === true ||
    (metadata.contractEvidenceInvalid === true && isPausedReplyMetadata(metadata));
  const pendingApprovals =
    role === "assistant" && !expired
      ? parsePendingToolApprovals(metadata.pendingApprovals)
      : undefined;
  const paused =
    role === "assistant" && !expired && !pendingApprovals && metadata.paused === "out_of_time";
  const escalation = role === "assistant" && isRecord(metadata.escalated) ? metadata.escalated : null;
  const promoted = replayState === "include" && role === "assistant" && metadata.promotedFromTemporary === true;
  const escalatedStatus = ESCALATION_STATUSES.find((status) => status === escalation?.status);

  return {
    id: row.id,
    threadId: row.threadId,
    role,
    content: replayState === "include" && metadata.contractEvidenceInvalid === true
      ? STALE_CONTRACT_REPLY
      : expired
        ? [row.content, "This step expired because a contract changed or became unavailable. Ask again to use the current contract."].filter(Boolean).join("\n\n")
        : promoted ? row.content.replace(CITATION_MARKER, "") : row.content,
    ...(promoted && typeof metadata.temporaryReads === "string"
      ? { temporaryReads: metadata.temporaryReads } : {}),
    position: row.position,
    createdAt: row.createdAt,
    ...(replayState === "include"
      ? {
          agentMessages: parseAgentMessages(metadata.agentMessages),
          contractEvidence: metadata.contractEvidenceInvalid === true ? undefined : parseContractEvidence(metadata.contractEvidence) ?? undefined,
          webSources: parseWebSources(metadata.webSources),
        }
      : {}),
    toolActivity: metadata.toolActivity,
    model,
    provider,
    ...(typeof metadata.turnId === "string" ? { turnId: metadata.turnId } : {}),
    ...(interrupted ? { interrupted } : {}),
    ...(role === "assistant" && metadata.taskDetails === "browser" && isUuid(metadata.runId)
      ? { taskDetails: { id: metadata.runId, threadId: row.threadId, kind: "browser" as const } } : {}),
    ...(role === "assistant" && metadata.computation === true && isUuid(metadata.runId)
      ? { computation: { id: metadata.runId, threadId: row.threadId } } : {}),
    ...(role === "assistant" && quoteChecks ? { quoteChecks } : {}),
    ...(pendingApprovals ? { pendingApprovals } : {}),
    ...(paused ? { paused: "out_of_time" as const } : {}),
    ...(role === "assistant" && isRecord(metadata.turn) && isUuid(metadata.turn.runId)
      ? { turn: metadata.turn as SettledTurn } : {}),
    ...(replayState === "include" && metadata.restricted === true ? { restricted: true as const } : {}),
    ...(escalation && isUuid(escalation.runId)
      ? { escalated: { runId: escalation.runId, ...(escalatedStatus ? { status: escalatedStatus } : {}) } }
      : {}),
    ...(Array.isArray(metadata.files) && !(replayState === "include" && metadata.contractEvidenceInvalid === true)
      ? { files: parseChatFileInfos(metadata.files) } : {}),
    ...(role === "user" && Array.isArray(metadata.refs) ? { refs: parseChatFileInfos(metadata.refs) } : {}),
  };
}

/** A turn whose reply was cut off: it holds no finished answer, so a retry generates and replaces it. */
function isInterruptedChatTurn(turn: readonly ChatMessageRecord[]): boolean {
  return turn.some((message) => message.interrupted);
}

export async function createChatThreadForUser(input: {
  userId: string;
  title?: string | null;
}): Promise<ChatThreadSummaryRecord> {
  await ensureSchema();

  const title = input.title?.trim() || "New chat";

  const { rows } = await sql<ChatThreadSummaryRecord>`
    insert into chat_threads (
      user_id,
      title
    )
    select id, ${title} from application_users where id = ${input.userId} for share
    returning
      id,
      user_id as "userId",
      title,
      created_at as "createdAt",
      updated_at as "updatedAt",
      0::integer as "messageCount"
  `;

  const created = rows[0];
  if (!created) {
    throw new Error("Failed to create chat thread");
  }

  return created;
}

/**
 * Rename the owner's chat thread; false when it is not theirs. With `expectedCurrentTitle`, the
 * title changes only while it still reads that, so a generated title never replaces one set since.
 * The thread's updated_at is left alone: a rename is not activity.
 */
export async function updateChatThreadTitleForUser(
  userId: string,
  threadId: string,
  title: string,
  expectedCurrentTitle?: string,
): Promise<boolean> {
  await ensureSchema();

  const { rowCount } =
    expectedCurrentTitle === undefined
      ? await sql`
          update chat_threads
          set title = ${title}
          where id = ${threadId}
            and user_id = ${userId}
        `
      : await sql`
          update chat_threads
          set title = ${title}
          where id = ${threadId}
            and user_id = ${userId}
            and title = ${expectedCurrentTitle}
        `;

  return (rowCount ?? 0) > 0;
}

/** A saved-chat list row; `match` says where a searched chat matched, and is absent otherwise. */
export type ChatThreadListItemRecord = ChatThreadSummaryRecord & {
  taskActive?: true;
  match?: ChatSearchMatch;
} & ThreadNews;

/**
 * A chat message's text as search sees it: Markdown images (a generated image's link, or a legacy
 * inline base64 image) are dropped, so a search never matches an image's address or data. Only
 * messages holding an image pay for the regular expression.
 */
function searchableChatContentSql(content: string): string {
  return `(case when strpos(${content}, '![') > 0
    then regexp_replace(${content}, '!\\[[^]]*\\]\\([^)]*\\)', ' ', 'g')
    else ${content} end)`;
}

/**
 * A bounded plain-text excerpt of `source` around the first case-insensitive match of the search
 * parameter, the way the contracts list cuts one: CONTRACT_SEARCH_EXCERPT_LENGTH code points,
 * widened only for a longer search, whitespace collapsed, and cut ends marked with an ellipsis.
 */
function searchExcerptSql(source: string, searchParam: string): string {
  return `(
    select
      case when w.start > 1 then '…' else '' end
      || btrim(regexp_replace(substring(${source} from w.start for w.width), '[[:space:]]+', ' ', 'g'))
      || case when w.start + w.width <= w.total then '…' else '' end
    from (
      select
        greatest(1, least(m.pos - (m.width - m.term_length) / 2, m.total - m.width + 1)) as start,
        m.width,
        m.total
      from (
        select
          strpos(lower(${source}), lower(${searchParam}::text)) as pos,
          char_length(${searchParam}::text) as term_length,
          greatest(${CONTRACT_SEARCH_EXCERPT_LENGTH}::integer, char_length(${searchParam}::text)) as width,
          char_length(${source}) as total
      ) m
    ) w
  )`;
}

type ChatThreadListRow = ChatThreadSummaryRecord & {
  taskActive: boolean;
  activity: string | null;
  unread: boolean;
  matchIn: ChatSearchMatch["in"] | null;
  matchRole: ChatSearchMessageRole | null;
  snippet: string | null;
};

/**
 * The owner's saved chats, most recently active first. A search matches titles and, once it is
 * long enough, what the owner asked and the assistant answered: only `user` and `assistant`
 * message text, never `system` messages or anything in a message's metadata (agent state, tool
 * activity, web sources, contract evidence). A contract id keeps only the chats about that contract
 * by the same rule as `getChatThreadFocusForUser`, and only while the owner has that contract, so
 * another user's contract id lists nothing.
 */
export async function listChatThreadsByUserId(
  userId: string,
  pagination?: PaginationOptions,
  search: string | null = null,
  contractId: string | null = null,
): Promise<PaginatedResult<ChatThreadListItemRecord>> {
  await ensureSchema();

  const { limit, offset } = clampPagination(pagination);
  const pattern = search ? `%${escapeLikePattern(search)}%` : null;
  const searchMessages = search !== null && searchesContractText(search);
  const content = searchableChatContentSql("m.content");
  // Messages are reached only through the owner's own threads (`t.user_id = $1`), so another
  // user's messages never match. The contract filter reads the thread's stored focus, the rule
  // getChatThreadFocusForUser reads, served by chat_threads_user_focus_updated_idx.
  const filters = `
    where t.user_id = $1
      and (
        $2::text is null
        or t.title ilike $2::text escape '\\'
        or ($4::boolean and exists (
          select 1 from chat_messages m
          where m.thread_id = t.id
            and m.role in ('user', 'assistant')
            and ${content} ilike $2::text escape '\\'
        ))
      )
      and (
        $3::text is null
        or (
          exists (select 1 from contracts c where c.id = $3::text::uuid and c.user_id = $1)
          and t.focus_contract_id = $3::text
        )
      )`;
  const params = [userId, pattern, contractId, searchMessages];

  // The page is chosen first, and counted in the same pass (count(*) over () sees every matching
  // thread before the limit applies); only then are each row's messages counted and, for a
  // message-matched row, the most recent matching message picked and one excerpt cut from it, so
  // only the bounded excerpt leaves the database, never a whole message.
  const { rows } = await sql.query<ChatThreadListRow & { totalCount: number }>(
    `select
      page.id,
      page."userId",
      page.title,
      page."createdAt",
      page."updatedAt",
      (
        select count(*)::integer
        from chat_messages m
        where m.thread_id = page.id
      ) as "messageCount",
      exists (select 1 from chat_runs r where r.thread_id=page.id
              and r.completed_at is null and r.status<>'queued') as "taskActive",
      news.activity,
      news.unread,
      page."matchIn",
      page."totalCount",
      hit.role as "matchRole",
      case when hit.source is not null then ${searchExcerptSql("hit.source", "$7")} end as snippet
    from (
      select
        t.id,
        t.user_id as "userId",
        t.title,
        t.created_at as "createdAt",
        t.updated_at as "updatedAt",
        t.seen_at as "seenAt",
        case
          when $2::text is null then null
          when t.title ilike $2::text escape '\\' then 'title'
          else 'message'
        end as "matchIn",
        count(*) over ()::integer as "totalCount"
      from chat_threads t
      ${filters}
      order by t.updated_at desc, t.id desc
      limit $5 offset $6
    ) page
    left join lateral (
      select m.role, ${content} as source
      from chat_messages m
      where page."matchIn" = 'message'
        and m.thread_id = page.id
        and m.role in ('user', 'assistant')
        and ${content} ilike $2::text escape '\\'
      order by m.position desc, m.created_at desc, m.id desc
      limit 1
    ) hit on true
    ${threadNewsSql({ id: "page.id", seen: 'page."seenAt"', recovers: "$8::boolean", turns: "$9::boolean" })}
    order by page."updatedAt" desc, page.id desc`,
    // A turn that goes on by itself does not ask for its owner.
    [...params, limit, offset, search, turnHandoffEnabled(userId), turnsEnabled(userId)],
  );

  // An empty page past the end carries no count; only then is the count read on its own.
  const total = rows[0]
    ? rows[0].totalCount
    : offset > 0
      ? ((
          await sql.query<{ count: number }>(
            `select count(*)::integer as count
            from chat_threads t
            ${filters}`,
            params,
          )
        ).rows[0]?.count ?? 0)
      : 0;

  const data = rows.map(
    ({ matchIn, matchRole, snippet, totalCount: _totalCount, taskActive, activity, unread, ...fields }): ChatThreadListItemRecord => {
      const thread: ChatThreadListItemRecord = {
        ...fields,
        ...(taskActive ? { taskActive } : {}),
        ...threadNews({ activity, unread }),
      };
      if (matchIn === "title") return { ...thread, match: { in: "title" } };
      if (matchIn === "message") {
        return {
          ...thread,
          match: { in: "message", role: matchRole === "user" ? "user" : "assistant", snippet: snippet ?? "" },
        };
      }
      return thread;
    },
  );
  return { data, total, limit, offset };
}

async function currentContractRevisions(
  userId: string,
  metadata: Record<string, unknown>[],
  client?: VercelPoolClient,
): Promise<Map<string, CurrentContractRevision>> {
  const ids = [...new Set(metadata.flatMap((item) =>
    (parseContractEvidence(item.contractEvidence) ?? []).map((ref) => ref.id),
  ))].sort();
  if (!ids.length) return new Map();
  // Both values come from one row version, so a matching legacy timestamp vouches for the hash.
  const { rows } = await (client ?? sql).query<{ id: string } & CurrentContractRevision>(
    `SELECT id, ${CONTRACT_TEXT_REVISION} AS content, ${CONTRACT_UPDATED_REVISION} AS "updatedAt"
     FROM contracts WHERE user_id = $1 AND id = ANY($2::uuid[])
     ORDER BY id ${client ? "FOR SHARE" : ""}`,
    [userId, ids],
  );
  return new Map(rows.map(({ id, ...revision }) => [id, revision]));
}

/**
 * Return a bounded canonical transcript, or null when the thread is absent/not owned. The inner
 * descending query selects the newest messages efficiently; the outer query restores conversation
 * order for model input.
 */
export async function getRecentChatMessagesForThreadForUser(
  userId: string,
  threadId: string,
  limit: number,
): Promise<ChatMessageRecord[] | null> {
  await ensureSchema();

  const safeLimit = Math.min(
    Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 1, 1),
    100,
  );
  const { rows } = await sql<{
    ownedThreadId: string;
    id: string | null;
    threadId: string | null;
    role: string | null;
    content: string | null;
    position: number | null;
    createdAt: string | null;
    metadata: unknown;
  }>`
    select
      t.id as "ownedThreadId",
      recent.id,
      recent."threadId",
      recent.role,
      recent.content,
      recent.position,
      recent."createdAt",
      recent.metadata
    from chat_threads t
    cross join lateral (
      -- Every question of a unified turn is marked. Older ones than those read here count too,
      -- because the plan and later replies carry their content on.
      select exists (select 1 from chat_messages r where r.thread_id = t.id and r.role = 'user'
        and r.metadata_json->>'restricted' = 'true') as found
    ) restricted
    left join lateral (
      select
        m.id,
        m.thread_id as "threadId",
        m.role,
        left(regexp_replace(m.content, 'data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+', '[generated image data]', 'g'), 4000) AS content,
        m.position,
        m.created_at as "createdAt",
        jsonb_build_object(
          'promotedFromTemporary', m.metadata_json->'promotedFromTemporary',
          'temporaryReads', left(m.metadata_json->>'temporaryReads', 4000),
          'contractEvidence', m.metadata_json->'contractEvidence',
          'contractEvidenceInvalid', m.metadata_json->'contractEvidenceInvalid',
          'toolActivity', m.metadata_json->'toolActivity',
          'files', m.metadata_json->'files',
          'turnId', m.metadata_json->'turnId',
          'interrupted', m.metadata_json->'interrupted',
          'interruptedReason', m.metadata_json->'interruptedReason',
          'pendingApprovals', m.metadata_json->'pendingApprovals',
          'paused', m.metadata_json->'paused',
          'turn', CASE WHEN m.metadata_json->'turn' ?| ARRAY['steers','questions'] THEN jsonb_build_object(
            'runId', m.metadata_json#>'{turn,runId}', 'steers', m.metadata_json#>'{turn,steers}',
            'questions', m.metadata_json#>'{turn,questions}') END,
          'restricted', restricted.found,
          'agentMessages', CASE WHEN char_length((m.metadata_json->'agentMessages')::text) <= ${MAX_AGENT_STATE_CHARACTERS * 2}
            THEN m.metadata_json->'agentMessages' END,
          'webSources', CASE WHEN char_length((m.metadata_json->'webSources')::text) <= ${MAX_SOURCE_CATALOG_CHARACTERS * 2}
            THEN m.metadata_json->'webSources' END
        ) as metadata
      from chat_messages m
      where m.thread_id = t.id
      order by m.position desc, m.created_at desc
      limit ${safeLimit}
    ) recent on true
    where t.id = ${threadId}
      and t.user_id = ${userId}
    order by recent.position asc nulls first, recent."createdAt" asc nulls first
  `;

  if (!rows[0]) {
    return null;
  }

  const metadata = rows.map((row) => parseJsonObject(row.metadata));
  // The excerpts can seed the first follow-up only. As soon as a new turn
  // exists, keep just the moved conversation's visible text in model history.
  const firstFollowUp = metadata.at(-1)?.promotedFromTemporary === true;
  for (const item of metadata) {
    if (item.contractEvidence === null) delete item.contractEvidence;
    if (!firstFollowUp) delete item.temporaryReads;
  }
  const revisions = await currentContractRevisions(userId, metadata);
  const checkedRows = rows.map((row, index) => ({
    ...row, metadata: validateContractReplay(metadata[index]!, revisions),
  }));
  return (
    checkedRows
      .filter(
        (
          row,
        ): row is typeof row & {
          id: string;
          threadId: string;
          role: string;
          content: string;
          position: number;
          createdAt: string;
        } =>
          row.id !== null &&
          row.threadId !== null &&
          row.role !== null &&
          row.content !== null &&
          row.position !== null &&
          row.createdAt !== null,
      )
      // The chat loop replays this transcript into the next turn, so this is the one read that
      // genuinely needs it. Wrapped rather than passed by reference: Array.map supplies the index
      // as the second argument, which would silently select the wrong hydration mode.
      .map((row) => mapChatMessageRow(row, "include"))
  );
}

export async function getChatThreadByIdForUser(
  userId: string,
  threadId: string,
  beforePosition = 2147483647,
): Promise<ChatThreadDetailRecord | null> {
  await ensureSchema();

  // The owner's thread and one page of its messages in one read: no row means the thread is not
  // the owner's, and a thread without messages in the page yields one row with no message.
  // Drop the tool transcript and source catalog here. The thread view never renders them, and the
  // next turn reloads them through getRecentChatMessagesForThreadForUser.
  const { rows } = await sql.query<{
    id: string;
    userId: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    plan: unknown;
    planUpdatedAt: unknown;
    activeRun: ChatThreadDetailRecord["activeRun"] | null;
    liveTurn: unknown;
    effortLevel: ThreadEffort["level"] | null;
    effortChoice: ThreadEffort["choice"] | null;
    queue: unknown;
    messageId: string | null;
    role: string | null;
    content: string | null;
    position: number | null;
    messageCreatedAt: string | null;
    metadata: unknown;
  }>(
    `    select
      t.id,
      t.user_id as "userId",
      t.title,
      t.created_at as "createdAt",
      t.updated_at as "updatedAt",
      t.plan_json as plan,
      t.plan_updated_at as "planUpdatedAt",
      (select jsonb_build_object('id', r.id, 'turnId', r.turn_id)
       from chat_runs r where r.thread_id=t.id and r.completed_at is null
       and r.status<>'queued') as "activeRun",
      (select ${LIVE_TURN_SQL}
       from chat_runs r where r.thread_id=t.id and r.completed_at is null
       and r.runtime_version>=4) as "liveTurn",
      nullif(t.effort_level, 'auto') as "effortLevel",
      (select r.input_json->>'level' from chat_runs r
       where r.thread_id=t.id and r.runtime_version>=4 order by r.created_at desc limit 1) as "effortChoice",
      ${queueSql("t.id")} as queue,
      m.id as "messageId",
      m.role,
      m.content,
      m.position,
      m.created_at as "messageCreatedAt",
      m.metadata
    from chat_threads t
    left join lateral (
      select
        cm.id,
        cm.role,
        CASE WHEN cm.content LIKE '![Generated image](data:image/png;base64,%'
          THEN '![Generated image](/api/chat/threads/' || cm.thread_id || '/images/' || cm.id || ')'
          ELSE cm.content END AS content,
        cm.position,
        cm.created_at,
        cm.metadata_json - 'agentMessages' - 'webSources' as metadata
      from chat_messages cm
      where cm.thread_id = t.id
        and cm.position < $1
      order by cm.position desc, cm.created_at desc
      limit 51
    ) m on true
    where t.id = $2
      and t.user_id = $3
    order by m.position desc, m.created_at desc`,
    [beforePosition, threadId, userId],
  );

  const first = rows[0];
  if (!first) {
    return null;
  }

  const queue = parseQueue(first.queue);
  const messageRows = rows.flatMap((row) =>
    row.messageId === null
      ? []
      : [
          {
            id: row.messageId,
            threadId: first.id,
            role: row.role as string,
            content: row.content as string,
            position: row.position as number,
            createdAt: row.messageCreatedAt as string,
            metadata: row.metadata,
          },
        ],
  );

  return {
    id: first.id,
    userId: first.userId,
    title: first.title,
    createdAt: first.createdAt,
    updatedAt: first.updatedAt,
    messages: messageRows
      .slice(0, 50)
      .reverse()
      .map((row) => mapChatMessageRow(row, "omit")),
    hasMore: messageRows.length > 50,
    plan: toChatPlan(first),
    ...(first.activeRun ? { activeRun: first.activeRun } : {}),
    ...(first.liveTurn ? { liveTurn: parseLiveTurn(first.liveTurn) } : {}),
    ...(first.effortLevel
      ? { effort: { choice: first.effortChoice ?? "auto", level: first.effortLevel } }
      : {}),
    ...(queue.length ? { queue } : {}),
  };
}

/**
 * Read the saved turn whose user message carries this client turn id: that user message and, when
 * present, the assistant reply stored right after it. Scoped to the owner's thread, so another
 * user's thread or turn id never matches. Pass the transaction client to read under its lock.
 */
async function findChatTurn(
  userId: string,
  threadId: string,
  turnId: string,
  client?: VercelPoolClient,
): Promise<ChatMessageRecord[]> {
  const { rows } = await (client ?? sql).query<{
    id: string;
    threadId: string;
    role: string;
    content: string;
    position: number;
    createdAt: string;
    metadata: unknown;
  }>(
    `SELECT m.id, m.thread_id AS "threadId", m.role, m.content, m.position,
       m.created_at AS "createdAt", m.metadata_json - 'agentMessages' - 'webSources' AS metadata
     FROM (
       SELECT u.thread_id, u.id, u.position
       FROM chat_messages u
       JOIN chat_threads t ON t.id = u.thread_id AND t.user_id = $2
       WHERE u.thread_id = $1 AND u.role = 'user' AND u.metadata_json->>'turnId' = $3
       ORDER BY u.position
       LIMIT 1
     ) turn
     JOIN chat_messages m ON m.thread_id = turn.thread_id
       AND (m.id = turn.id OR (m.position = turn.position + 1 AND m.role = 'assistant'))
     ORDER BY m.position`,
    [threadId, userId, turnId],
  );
  return rows.map((row) => mapChatMessageRow(row, "omit"));
}

/**
 * Return a completed saved turn (user message and reply) by its client turn id, or null when this
 * owner's thread has no finished turn with that id. A retried request uses it to replay the saved
 * answer instead of generating, and storing, a second one. An interrupted turn is not finished, so
 * its retry generates a new answer.
 */
export async function getChatTurnByTurnId(
  userId: string,
  threadId: string,
  turnId: string,
): Promise<ChatMessageRecord[] | null> {
  await ensureSchema();
  const turn = await findChatTurn(userId, threadId, turnId);
  return turn.some((message) => message.role === "assistant") &&
    !isInterruptedChatTurn(turn)
    ? turn
    : null;
}

export type SavedChatTurn = {
  userId: string;
  threadId: string;
  /**
   * The client's id for this turn, stored in the user message's metadata. When the thread already
   * holds a finished turn with this id, nothing is written and the saved records are returned
   * instead. An interrupted turn with this id is deleted and this one is stored in its place.
   */
  turnId?: string | null;
  generatedFiles?: GeneratedChatFile[];
  /** Applied only to an untitled thread's first saved turn, under the same row lock. */
  generatedTitle?: string | null;
  /**
   * Abandon the save once aborted: it is checked after a connection is acquired and again just
   * before COMMIT, so a save its caller stopped waiting for rolls back instead of committing later.
   */
  signal?: AbortSignal;
  messages: Array<{
    role: ChatMessageRole;
    content: string;
    metadata?: JsonObject | null;
  }>;
};

/** Called under the owner's chat_threads row lock. Interrupted turns leave room for a retry. */
export async function prepareChatTurnInTransaction(
  client: VercelPoolClient, userId: string, threadId: string, turnId: string | null,
): Promise<ChatMessageRecord[] | null> {
  // A retry can race past the route's replay check. Under the thread lock, a turn id that is
  // already saved means this turn was stored once: return it rather than store it twice. An
  // interrupted turn holds no finished answer, so its rows give way to this attempt, which keeps
  // one copy of the question and leaves no partial reply behind.
  if (turnId) {
    const existing = await findChatTurn(userId, threadId, turnId, client);
    if (existing.length && !isInterruptedChatTurn(existing)) {
      return existing;
    }
    if (existing.length) {
      await client.query(
        "DELETE FROM chat_messages WHERE thread_id = $1 AND id = ANY($2::uuid[])",
        [threadId, existing.map((message) => message.id)],
      );
      // A partial reply's generated images were moved into chat_attachments when it was saved.
      // Its text can also repeat an earlier answer's image link, so delete only images that no
      // remaining message in the thread still shows.
      const imageIds = existing.flatMap((message) =>
        message.role === "assistant"
          ? [...message.content.matchAll(
              /\/api\/chat\/threads\/[0-9a-f-]{36}\/images\/([0-9a-f-]{36})\)/gi,
            )].map((match) => match[1]!)
          : [],
      );
      if (imageIds.length) {
        await client.query(
          `DELETE FROM chat_attachments a
           WHERE a.thread_id = $1 AND a.id = ANY($2::uuid[])
             AND NOT EXISTS (
               SELECT 1 FROM chat_messages m
               WHERE m.thread_id = $1 AND m.role = 'assistant'
                 AND strpos(m.content, '/images/' || a.id::text || ')') > 0
             )`,
          [threadId, imageIds],
        );
      }
    }
  }
  return null;
}

/** Caller holds the owner's chat_threads lock and commits the messages with any associated run. */
export async function appendChatTurnInTransaction(
  client: VercelPoolClient, input: SavedChatTurn,
): Promise<ChatMessageRecord[]> {
  const turnId = input.turnId || null;
  const cleanedMessages = input.messages
    .map((message) => {
      const metadata = message.role === "user" && turnId
        ? { ...message.metadata, turnId }
        : message.metadata;
      return {
        role: message.role,
        content: message.content.trim(),
        metadata: metadata
          ? {
              ...metadata,
              agentMessages: savedAgentMessages(metadata.agentMessages, isPausedReplyMetadata(metadata)),
              webSources: parseWebSources(metadata.webSources),
            }
          : null,
      };
    })
    .filter(
      (message) =>
        message.content.length > 0 ||
        (message.role === "assistant" && isPausedReplyMetadata(message.metadata)),
    );

  if (!cleanedMessages.length) {
    return [];
  }

  const existing = await prepareChatTurnInTransaction(client, input.userId, input.threadId, turnId);
  if (existing) return existing;

  // Original uploads are staged under this thread; generated downloads commit with the turn.
  for (const file of input.generatedFiles ?? []) {
    await client.query(
      "INSERT INTO chat_files(id, thread_id, filename, media_type, file_data, text_content) VALUES ($1, $2, $3, $4, decode($5, 'base64'), $6)",
      [file.id, input.threadId, file.name, file.mediaType, file.data, file.text],
    );
  }

  // Contract row locks serialize receipt validation with uploads/deletions. If a deletion
  // already committed, the missing row invalidates the transcript before it can be inserted.
  const revisions = await currentContractRevisions(
    input.userId, cleanedMessages.map((message) => message.metadata ?? {}), client,
  );
  for (const message of cleanedMessages) {
    if (message.metadata) {
      message.metadata = validateContractReplay(message.metadata, revisions) as typeof message.metadata;
    }
  }

  // Move every inline generated image out of the transcript text into chat_attachments, so a
  // reply that mixes prose and images stays small and each image is served by its own route.
  const inlineImage =
    /!\[Generated image\]\(data:image\/png;base64,([A-Za-z0-9+/=]+)\)/g;
  for (const message of cleanedMessages) {
    if (message.role !== "assistant") continue;
    const images = [...message.content.matchAll(inlineImage)];
    if (!images.length) continue;
    const replacements = new Map<string, string>();
    for (const image of images) {
      if (replacements.has(image[0])) continue;
      const imageId = randomUUID();
      await client.query(
        "INSERT INTO chat_attachments(id, thread_id, image_data) VALUES ($1, $2, decode($3, 'base64'))",
        [imageId, input.threadId, image[1]!],
      );
      replacements.set(
        image[0],
        `![Generated image](/api/chat/threads/${input.threadId}/images/${imageId})`,
      );
    }
    message.content = message.content.replace(
      inlineImage,
      (match) => replacements.get(match) ?? match,
    );
  }

  const posResult = await client.query(
    `SELECT coalesce(max(position), 0)::integer AS "basePosition"
     FROM chat_messages WHERE thread_id = $1`,
    [input.threadId],
  );
  const basePosition: number = posResult.rows[0]?.basePosition ?? 0;

  // Insert all messages in one round-trip. WITH ORDINALITY yields a 1-based `ord`, so
  // `basePosition + ord` reproduces the previous `basePosition + idx + 1` sequencing and order.
  // metadata is passed as a text[] of JSON (or null) and cast to jsonb per row.
  const inserted = await client.query(
    `INSERT INTO chat_messages (thread_id, role, content, position, metadata_json)
     SELECT $1, role, content, $2 + ord, metadata::jsonb
     FROM unnest($3::text[], $4::text[], $5::text[]) WITH ORDINALITY AS t(role, content, metadata, ord)
     RETURNING id, thread_id AS "threadId", role, content, position, created_at AS "createdAt", metadata_json AS metadata`,
    [
      input.threadId,
      basePosition,
      cleanedMessages.map((message) => message.role),
      cleanedMessages.map((message) => message.content),
      cleanedMessages.map((message) =>
        message.metadata ? JSON.stringify(message.metadata) : null,
      ),
    ],
  );

  await client.query(
    `UPDATE chat_threads SET updated_at = now(),
       title = CASE WHEN $3::integer = 0 AND title = 'New chat' AND $4::text IS NOT NULL
         THEN $4 ELSE title END
     WHERE id = $1 AND user_id = $2`,
    [
      input.threadId,
      input.userId,
      basePosition,
      input.generatedTitle?.trim() || null,
    ],
  );

  return inserted.rows.map((row) => mapChatMessageRow(row, "omit"));
}

/**
 * Settle a background task that continued a paused reply (lib/chat-runs/escalation.ts) into that
 * reply's own turn, so the chat keeps one question and one answer. The caller holds the owner's
 * chat_threads lock and commits with the run. The reply must still carry this run's marker and
 * directly follow the question with this turn id; null otherwise, and nothing is written.
 *
 * `answer` replaces the question's text and the reply (content and metadata, cleaned as
 * appendChatTurnInTransaction cleans them). `notice` keeps both as they were, adds the notice to
 * the reply and makes it a paused reply again, so Continue works as before the task.
 */
export async function replaceEscalatedTurnInTransaction(
  client: VercelPoolClient,
  input: {
    userId: string;
    threadId: string;
    turnId: string;
    runId: string;
    status: NonNullable<NonNullable<ChatMessageRecord["escalated"]>["status"]>;
    outcome:
      | { answer: { question: string; content: string; metadata: JsonObject } }
      | { notice: string };
  },
): Promise<ChatMessageRecord[] | null> {
  type Row = {
    id: string;
    threadId: string;
    role: string;
    content: string;
    position: number;
    createdAt: string;
    metadata: unknown;
  };
  const columns = `id, thread_id AS "threadId", role, content, position, created_at AS "createdAt", metadata_json AS metadata`;
  const { rows: users } = await client.query<Row>(
    `SELECT ${columns} FROM chat_messages
     WHERE thread_id = $1 AND role = 'user' AND metadata_json->>'turnId' = $2
     ORDER BY position LIMIT 1 FOR UPDATE`,
    [input.threadId, input.turnId],
  );
  const user = users[0];
  if (!user) return null;
  const { rows: replies } = await client.query<Row>(
    `SELECT ${columns} FROM chat_messages
     WHERE thread_id = $1 AND role = 'assistant' AND position = $2
       AND metadata_json->'escalated'->>'runId' = $3
       AND NOT metadata_json ? 'paused'
     FOR UPDATE`,
    [input.threadId, user.position + 1, input.runId],
  );
  const reply = replies[0];
  if (replies.length !== 1 || !reply) return null;
  const escalated = { runId: input.runId, status: input.status };
  const update = (id: string, content: string, metadata: JsonObject) =>
    client.query<Row>(
      `UPDATE chat_messages SET content = $3, metadata_json = $4::jsonb
       WHERE id = $1 AND thread_id = $2 RETURNING ${columns}`,
      [id, input.threadId, content, JSON.stringify(metadata)],
    );
  let stored: Row[];
  if ("answer" in input.outcome) {
    const { answer } = input.outcome;
    const question = answer.question.trim();
    const content = answer.content.trim();
    if (!question || !content) return null;
    let metadata: JsonObject = {
      ...answer.metadata,
      agentMessages: savedAgentMessages(answer.metadata.agentMessages, false),
      webSources: parseWebSources(answer.metadata.webSources),
    };
    const revisions = await currentContractRevisions(input.userId, [metadata], client);
    metadata = { ...(validateContractReplay(metadata, revisions) as JsonObject), escalated };
    stored = [
      ...(await update(user.id, question, { ...parseJsonObject(user.metadata), runId: input.runId })).rows,
      ...(await update(reply.id, content, metadata)).rows,
    ];
  } else {
    const notice = input.outcome.notice.trim();
    if (!notice) return null;
    stored = [
      user,
      ...(await update(reply.id, [reply.content, notice].filter(Boolean).join("\n\n"), {
        ...parseJsonObject(reply.metadata),
        paused: "out_of_time",
        escalated,
      })).rows,
    ];
  }
  if (stored.length !== 2) return null;
  await client.query(
    "UPDATE chat_threads SET updated_at = now() WHERE id = $1 AND user_id = $2",
    [input.threadId, input.userId],
  );
  return stored.map((row) => mapChatMessageRow(row, "omit"));
}

/** Atomically append a short turn and generated files under the owning thread's row lock. */
export async function appendChatMessagesToThread(input: SavedChatTurn): Promise<ChatMessageRecord[]> {
  await ensureSchema();
  // Use a dedicated client with a transaction + row-level lock to prevent
  // concurrent inserts from producing duplicate position values.
  const client = await sql.connect();
  try {
    input.signal?.throwIfAborted();
    await client.query("BEGIN");

    // Lock the thread row, scoped by user, so concurrent appends serialize here AND ownership is
    // enforced atomically in the same statement — no separate pre-check round-trip, no TOCTOU.
    const { rowCount: lockedThreadCount } = await client.query(
      "SELECT id FROM chat_threads WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [input.threadId, input.userId],
    );

    if (!lockedThreadCount) {
      await client.query("ROLLBACK");
      throw new ChatThreadNotFoundError();
    }

    const active = await client.query(
      "SELECT id FROM chat_runs WHERE thread_id = $1 AND completed_at IS NULL",
      [input.threadId],
    );
    if (active.rowCount) throw new Error("A task is already running in this chat.");
    const stored = await appendChatTurnInTransaction(client, input);
    input.signal?.throwIfAborted();
    await client.query("COMMIT");
    return stored;
  } catch (err) {
    // Swallow rollback failures: when the try failed because the connection died, ROLLBACK throws
    // too and would replace `err` with a generic connection error, hiding the real cause.
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Replace the newest assistant message under the thread lock. A write first consumes the
 * owner's last unanswered approval. Only that run can then replace its interruption notice.
 */
export async function updateChatAssistantMessageForUser(input: {
  userId: string;
  threadId: string;
  messageId: string;
  expected: { approvalId: string } | { consumedApprovalId: string } | { pausedForTime: true };
  content: string;
  metadata: JsonObject;
  generatedFiles?: GeneratedChatFile[];
  signal?: AbortSignal;
}): Promise<ChatMessageRecord[] | null> {
  await ensureSchema();

  let content = input.content.trim();
  if (!content && !isPausedReplyMetadata(input.metadata)) {
    return null;
  }
  let metadata: JsonObject = {
    ...input.metadata,
    agentMessages: savedAgentMessages(input.metadata.agentMessages, isPausedReplyMetadata(input.metadata)),
    webSources: parseWebSources(input.metadata.webSources),
  };

  const client = await sql.connect();
  try {
    input.signal?.throwIfAborted();
    await client.query("BEGIN");

    const { rowCount: lockedThreadCount } = await client.query(
      "SELECT id FROM chat_threads WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [input.threadId, input.userId],
    );
    if (!lockedThreadCount) {
      await client.query("ROLLBACK");
      return null;
    }

    const existing = await client.query<{ metadata: unknown }>(
      `SELECT metadata_json AS metadata
       FROM chat_messages
       WHERE id = $1 AND thread_id = $2 AND role = 'assistant'
         AND position = (SELECT max(position) FROM chat_messages WHERE thread_id = $2)
       LIMIT 1`,
      [input.messageId, input.threadId],
    );
    const existingRow = existing.rows[0];
    const existingMetadata = existingRow ? parseJsonObject(existingRow.metadata) : {};
    const existingPending = parsePendingToolApprovals(existingMetadata.pendingApprovals);
    const expected = input.expected;
    const unanswered = existingPending?.filter((approval) => !approval.decision);
    const stillWaiting = "approvalId" in expected
      ? unanswered?.length === 1 && unanswered[0]?.approvalId === expected.approvalId
      : "consumedApprovalId" in expected
        ? existingMetadata.consumedApprovalId === expected.consumedApprovalId
        : !existingPending?.length && existingMetadata.paused === "out_of_time";
    if (!existingRow || !stillWaiting || existingMetadata.contractEvidenceInvalid === true) {
      await client.query("ROLLBACK");
      return null;
    }

    const previousFiles = parseChatFileInfos(existingMetadata.files);
    if (previousFiles.length)
      metadata.files = [...previousFiles, ...parseChatFileInfos(metadata.files)];

    for (const file of input.generatedFiles ?? []) {
      await client.query(
        "INSERT INTO chat_files(id, thread_id, filename, media_type, file_data, text_content) VALUES ($1, $2, $3, $4, decode($5, 'base64'), $6)",
        [file.id, input.threadId, file.name, file.mediaType, file.data, file.text],
      );
    }

    const revisions = await currentContractRevisions(
      input.userId,
      [metadata],
      client,
    );
    metadata = validateContractReplay(metadata, revisions) as JsonObject;
    if (metadata.consumedApprovalId && metadata.contractEvidenceInvalid === true) {
      await client.query("ROLLBACK");
      return null;
    }

    const inlineImage =
      /!\[Generated image\]\(data:image\/png;base64,([A-Za-z0-9+/=]+)\)/g;
    const images = [...content.matchAll(inlineImage)];
    if (images.length) {
      const replacements = new Map<string, string>();
      for (const image of images) {
        if (replacements.has(image[0])) continue;
        const imageId = randomUUID();
        await client.query(
          "INSERT INTO chat_attachments(id, thread_id, image_data) VALUES ($1, $2, decode($3, 'base64'))",
          [imageId, input.threadId, image[1]!],
        );
        replacements.set(
          image[0],
          `![Generated image](/api/chat/threads/${input.threadId}/images/${imageId})`,
        );
      }
      content = content.replace(
        inlineImage,
        (match) => replacements.get(match) ?? match,
      );
    }

    const updated = await client.query<{
      id: string;
      threadId: string;
      role: string;
      content: string;
      position: number;
      createdAt: string;
      metadata: unknown;
    }>(
      `UPDATE chat_messages
       SET content = $3, metadata_json = $4::jsonb
       WHERE id = $1 AND thread_id = $2 AND role = 'assistant'
       RETURNING id, thread_id AS "threadId", role, content, position, created_at AS "createdAt", metadata_json AS metadata`,
      [input.messageId, input.threadId, content, JSON.stringify(metadata)],
    );

    await client.query(
      "UPDATE chat_threads SET updated_at = now() WHERE id = $1 AND user_id = $2",
      [input.threadId, input.userId],
    );

    input.signal?.throwIfAborted();
    await client.query("COMMIT");
    return updated.rows.map((row) => mapChatMessageRow(row, "omit"));
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export type RecordChatApprovalDecisionResult =
  | { status: "recorded"; messages: ChatMessageRecord[] }
  /** The thread is missing or another user's, or the message no longer waits for this request. */
  | { status: "not_pending" };

/**
 * Store the owner's answer to one request of a paused step while other requests of that step
 * still wait. Nothing runs: the turn resumes once the last request is answered. The thread row is
 * locked, and the request must still be on the newest assistant message and still unanswered.
 */
export async function recordChatApprovalDecisionForUser(input: {
  userId: string;
  threadId: string;
  messageId: string;
  approvalId: string;
  decision: ToolApprovalDecision;
}): Promise<RecordChatApprovalDecisionResult> {
  await ensureSchema();

  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    const { rowCount: lockedThreadCount } = await client.query(
      "SELECT id FROM chat_threads WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [input.threadId, input.userId],
    );
    if (!lockedThreadCount) {
      await client.query("ROLLBACK");
      return { status: "not_pending" };
    }
    const { rows } = await client.query<{ id: string; metadata: unknown }>(
      `SELECT id, metadata_json AS metadata
       FROM chat_messages
       WHERE thread_id = $1
       ORDER BY position DESC, created_at DESC
       LIMIT 1`,
      [input.threadId],
    );
    const latest = rows[0];
    const metadata = latest ? parseJsonObject(latest.metadata) : {};
    const pending = parsePendingToolApprovals(metadata.pendingApprovals);
    if (
      !latest ||
      latest.id !== input.messageId ||
      metadata.contractEvidenceInvalid === true ||
      !pending?.some(
        (approval) =>
          approval.approvalId === input.approvalId && !approval.decision,
      )
    ) {
      await client.query("ROLLBACK");
      return { status: "not_pending" };
    }
    const nextPending = pending.map((approval) =>
      approval.approvalId === input.approvalId
        ? { ...approval, decision: input.decision }
        : approval,
    );
    const updated = await client.query<{
      id: string;
      threadId: string;
      role: string;
      content: string;
      position: number;
      createdAt: string;
      metadata: unknown;
    }>(
      `UPDATE chat_messages
       SET metadata_json = jsonb_set(metadata_json, '{pendingApprovals}', $3::jsonb)
       WHERE id = $1 AND thread_id = $2 AND role = 'assistant'
       RETURNING id, thread_id AS "threadId", role, content, position, created_at AS "createdAt", metadata_json AS metadata`,
      [input.messageId, input.threadId, JSON.stringify(nextPending)],
    );
    await client.query(
      "UPDATE chat_threads SET updated_at = now() WHERE id = $1 AND user_id = $2",
      [input.threadId, input.userId],
    );
    await client.query("COMMIT");
    return {
      status: "recorded",
      messages: updated.rows.map((row) => mapChatMessageRow(row, "omit")),
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** A reply stored before it finished: waiting for the owner's approval, or out of time. */
function isPausedReplyMetadata(metadata: unknown): boolean {
  const record = isRecord(metadata) ? metadata : {};
  return (
    Boolean(parsePendingToolApprovals(record.pendingApprovals)?.length) ||
    record.paused === "out_of_time"
  );
}

function toChatPlan(row: { plan: unknown; planUpdatedAt: unknown } | undefined): ChatPlan | null {
  if (!row || !isRecord(row.plan)) return null;
  return parseChatPlan({ items: row.plan.items, updatedAt: row.planUpdatedAt });
}

/** The thread's plan, owner-scoped: undefined when the thread is missing or another user's. */
export async function getChatThreadPlanForUser(
  userId: string,
  threadId: string,
): Promise<ChatPlan | null | undefined> {
  await ensureSchema();
  const { rows } = await sql.query<{ plan: unknown; planUpdatedAt: unknown }>(
    `SELECT plan_json AS plan, plan_updated_at AS "planUpdatedAt"
     FROM chat_threads WHERE id = $1 AND user_id = $2`,
    [threadId, userId],
  );
  return rows[0] ? toChatPlan(rows[0]) : undefined;
}

export type SaveChatThreadPlanResult =
  | { status: "saved"; plan: ChatPlan | null }
  | { status: "not_found" };

/**
 * Replace the thread's plan (update_plan), or clear it with an empty list. Owner-scoped. The turn
 * that writes it holds the thread's generation lease, so plan writes never interleave. The update
 * time only moves forward, so the client can tell a newer plan from an older one.
 */
export async function saveChatThreadPlanForUser(input: {
  userId: string;
  threadId: string;
  items: ChatPlanItem[];
  /** Write in this open transaction. */
  client?: VercelPoolClient;
}): Promise<SaveChatThreadPlanResult> {
  if (!input.client) await ensureSchema();
  const items = input.items.length ? parseChatPlanItems(input.items) : [];
  if (items === null) throw new Error("Invalid chat plan.");
  const plan = items.length ? JSON.stringify({ items }) : null;
  const { rows } = await (input.client ?? sql).query<{ plan: unknown; planUpdatedAt: unknown }>(
    `UPDATE chat_threads
     SET plan_json = $3::jsonb,
       plan_updated_at = CASE
         WHEN $3::jsonb IS NULL THEN NULL
         ELSE greatest(
           date_trunc('milliseconds', now()),
           coalesce(plan_updated_at, '-infinity'::timestamptz) + interval '1 millisecond'
         )
       END
     WHERE id = $1 AND user_id = $2
     RETURNING plan_json AS plan, plan_updated_at AS "planUpdatedAt"`,
    [input.threadId, input.userId, plan],
  );
  if (!rows[0]) return { status: "not_found" };
  return { status: "saved", plan: toChatPlan(rows[0]) };
}

/** Check thread ownership before performing expensive upload extraction. */
export async function isChatThreadOwnedByUser(userId: string, threadId: string): Promise<boolean> {
  await ensureSchema();
  const result = await sql.query("SELECT id FROM chat_threads WHERE id = $1 AND user_id = $2", [threadId, userId]);
  return Boolean(result.rowCount);
}

/** Store an upload under an owner-scoped lock, enforcing the thread's 100-file cap atomically. */
export async function saveChatFileForUser(input: {
  userId: string; threadId: string; file: ChatUpload; data: Buffer; signal?: AbortSignal;
}): Promise<ChatFileInfo | null> {
  await ensureSchema();
  if (input.data.length !== input.file.size) throw new Error("Incorrect file size");
  const object = await stageChatObject(input.userId, input.file.mediaType, input.data, input.signal);
  input.signal?.throwIfAborted();
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    const owned = await client.query("SELECT id FROM chat_threads WHERE id = $1 AND user_id = $2 FOR UPDATE", [input.threadId, input.userId]);
    if (!owned.rowCount) { await client.query("ROLLBACK"); return null; }
    // Reserve the two possible downloads of each accepted task, including a queued follow-up.
    const count = await client.query<{ count: number }>(
      // Files that replies made have a limit of their own (lib/turn-files/limits.ts).
      `SELECT (SELECT count(*) FROM chat_files f WHERE f.thread_id=$1
          AND NOT EXISTS (SELECT 1 FROM chat_shared_files s WHERE s.id=f.id))::integer +
        2 * (SELECT count(*) FROM chat_runs WHERE thread_id=$1 AND completed_at IS NULL)::integer AS count`,
      [input.threadId],
    );
    if (count.rows[0]!.count >= 100) throw new Error("This chat has reached its 100-file limit. Start a new chat.");
    const file = input.file;
    if (object) await bindChatObject(client, input.threadId, file.id, input.data, object);
    await client.query("INSERT INTO chat_files(id, thread_id, filename, media_type, file_data, text_content, warning, object_size, object_digest) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [file.id, input.threadId, file.name, file.mediaType, object ? null : input.data, "text" in file ? file.text : "", file.warning ?? null, object?.size, object?.digest]);
    await client.query("COMMIT");
    return savedChatFile(file, input.threadId);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}

/** Load document text or visual input bytes only for requested files in the caller's own thread. */
export async function getChatDocumentsForUser(userId: string, threadId: string, ids: readonly string[]): Promise<ChatUpload[]> {
  if (!ids.length) return [];
  await ensureSchema();
  const { rows } = await sql.query<ChatUpload & { text: string; data: string | null }>(
    `SELECT f.id, f.filename AS name, f.media_type AS "mediaType", f.size_bytes AS size, f.text_content AS text, f.warning,
       CASE WHEN f.media_type IN ('image/png','image/jpeg','image/webp') THEN encode(f.file_data, 'base64') END AS data
     FROM chat_files f JOIN chat_threads t ON t.id = f.thread_id
     WHERE t.user_id = $1 AND t.id = $2 AND f.id = ANY($3::uuid[])`, [userId, threadId, [...new Set(ids)]]);
  return rows.map(({ warning, text, data, ...file }) => ({
    ...file, ...(data !== null ? { data: data.replace(/\n/g, "") } : { text }), ...(warning ? { warning } : {}),
  }) as ChatUpload);
}

/** Fetch original download bytes with ownership and thread membership checked in SQL. */
export async function getChatFileForUser(userId: string, threadId: string, fileId: string): Promise<{ name: string; mediaType: string; data: Buffer } | null> {
  await ensureSchema();
  const { rows } = await sql.query<FileBytes & { name: string; mediaType: string }>(
    `SELECT f.filename AS name, f.media_type AS "mediaType", f.file_data AS data, f.size_bytes AS size,
            f.digest, o.storage_key AS "storageKey", o.backend
     FROM chat_files f JOIN chat_threads t ON t.id = f.thread_id
     LEFT JOIN chat_file_objects o ON o.version_id=f.id AND o.thread_id=t.id
     WHERE t.user_id = $1 AND t.id = $2 AND f.id = $3`, [userId, threadId, fileId]);
  const file = rows[0];
  if (!file) return null;
  const data = await loadChatBytes(file);
  return data ? { name: file.name, mediaType: file.mediaType, data } : null;
}

export async function getChatImageForUser(
  userId: string,
  threadId: string,
  imageId: string,
): Promise<Buffer | null> {
  await ensureSchema();
  const { rows } = await sql.query<{ image: Buffer }>(
    `SELECT a.image_data AS image FROM chat_attachments a JOIN chat_threads t ON t.id = a.thread_id
     WHERE a.id = $1 AND t.id = $2 AND t.user_id = $3
     UNION ALL
     SELECT decode(substring(m.content from 'base64,([A-Za-z0-9+/=]+)'), 'base64') AS image
     FROM chat_messages m JOIN chat_threads t ON t.id = m.thread_id
     WHERE m.id = $1 AND t.id = $2 AND t.user_id = $3
       AND m.content LIKE '![Generated image](data:image/png;base64,%' LIMIT 1`,
    [imageId, threadId, userId],
  );
  return rows[0]?.image ?? null;
}

export async function deleteChatThreadForUser(input: {
  userId: string;
  threadId: string;
  onlyIfEmpty?: boolean;
}): Promise<boolean> {
  await ensureSchema();
  if (input.onlyIfEmpty) {
    // Serialize abandoned-draft cleanup with generation startup and message appends.
    const release = await claimGenerationOperation(input.userId, "chat", input.threadId, 30);
    if (!release) return false;
    try {
      const client = await sql.connect();
      try {
        await client.query("BEGIN");
        const locked = await client.query(
          "SELECT id FROM chat_threads WHERE id = $1 AND user_id = $2 FOR UPDATE",
          [input.threadId, input.userId],
        );
        if (!locked.rowCount) {
          await client.query("ROLLBACK");
          return false;
        }
        // A fresh statement after the row lock sees messages committed by an earlier appender.
        const deleted = await client.query(
          `DELETE FROM chat_threads WHERE id = $1 AND user_id = $2
           AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE thread_id = $1)
           AND NOT EXISTS (SELECT 1 FROM chat_runs WHERE thread_id = $1)`,
          [input.threadId, input.userId],
        );
        await client.query("COMMIT");
        return Boolean(deleted.rowCount);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    } finally {
      await release();
    }
  }
  // The thread's runs cascade with it, but a task slot (chat_admissions) is keyed only by its token
  // and would hold the owner's and the service's capacity until it expired. Free those slots in the
  // same transaction, after the thread row lock: slot tokens change only under that lock (lockRun
  // in lib/chat-runs/store.ts), so the fresh read after it sees every live attempt's token. Only
  // the owner's task and turn slots named by this thread's runs are freed, never an interactive slot. This
  // takes no admission lock: an admission waiting on one of these rows waits for nothing else here.
  const { principal } = admissionLimits(input.userId);
  const client = await sql.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(
      "SELECT id FROM chat_threads WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [input.threadId, input.userId],
    );
    if (!locked.rowCount) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(
      `DELETE FROM chat_admissions
       WHERE slot_kind IN ('task', 'turn') AND principal = $2
         AND token IN (SELECT slot_token FROM chat_runs WHERE thread_id = $1 AND slot_token IS NOT NULL)`,
      [input.threadId, principal],
    );
    const deleted = await client.query(
      "DELETE FROM chat_threads WHERE id = $1 AND user_id = $2",
      [input.threadId, input.userId],
    );
    await client.query("COMMIT");
    return Boolean(deleted.rowCount);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
