import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  compactAgentMessages,
  parseAgentMessages,
  parseWebSources,
  MAX_AGENT_STATE_CHARACTERS,
  MAX_SOURCE_CATALOG_CHARACTERS,
} from "@repo/chat-engine/chat-agent-history";
import { contractSourceRevision } from "@/lib/analysis-sources";
import { parsePendingToolApprovals } from "@/lib/chat-approval";
import { parseChatFileInfos } from "@/lib/chat-files-shared";
import { parseChatPlan, parseChatPlanItems } from "@/lib/chat-plan";
import { parseChatQuoteChecks } from "@/lib/chat-quote-checks";
import { clarifyItemKeyStatus } from "@/lib/clarify-decisions";
import { analysisSourceRevision } from "@/lib/clarify-keys";
import {
  parseContractEvidence,
  STALE_CONTRACT_REPLY,
  validateContractReplay,
  type CurrentContractRevision,
} from "@/lib/contract-evidence";
import {
  analysisCoverageOf,
  contractAnalysisSegments,
} from "@/lib/source-citations";
import { isRecord } from "@/lib/utils";
import { EVAL_OWNER_ID, type LoadedAgentCase } from "./dataset";

/**
 * An in-memory stand-in for `@/lib/server-db`, holding one owner's workspace: contracts with their
 * stored analyses, clarify decisions, and one saved chat thread. It implements only what the chat
 * route, the contract tools and the plan tool call, with the same owner scoping, checks and row
 * shapes as the SQL (thread lookups, turn-id replay, the recent-history projection, contract
 * receipt validation, approval bookkeeping, and `saveClarifyDecisionForUser`'s validation order),
 * reusing production's pure helpers for everything that is not SQL. Any other export throws and
 * is recorded, so a script that wanders outside the tier fails instead of being scored.
 *
 * The database integration tests cover the SQL itself; this tier covers what the agent leaves in
 * the workspace.
 */

// Types only: ESLint keeps runtime imports of the database module out of evals/, and a type
// position cannot load it. Each function below is checked against production's signature.
type ServerDb = typeof import("@/lib/server-db");
type Fn<K extends keyof ServerDb> = ServerDb[K];
/** What a database function's promise resolves to, without its null. */
type Resolved<K extends keyof ServerDb> =
  Fn<K> extends (...args: never[]) => infer R ? NonNullable<Awaited<R>> : never;
type ChatMessageRecord = Resolved<"getChatTurnByTurnId">[number];
type ClarifyDecisionRecord = Resolved<"listClarifyDecisionsForUser">[number];
type JsonObject = Record<string, unknown>;

type MessageRow = {
  id: string;
  threadId: string;
  role: "system" | "user" | "assistant";
  content: string;
  position: number;
  createdAt: string;
  metadata: JsonObject | null;
};

type ContractRow = {
  id: string;
  title: string;
  text: string;
  revision: string;
  createdAt: string;
  updatedAt: string;
  analyses: Array<{ id: string; createdAt: string; resultJson: JsonObject }>;
};

type DecisionRow = ClarifyDecisionRecord & { userId: string };

/** A `chat_files` row for a generated download: original bytes and the text kept for replay. */
type FileRow = {
  id: string;
  threadId: string;
  name: string;
  mediaType: string;
  data: Buffer;
  text: string;
};
type GeneratedFiles = NonNullable<
  Parameters<Fn<"appendChatMessagesToThread">>[0]["generatedFiles"]
>;

/** A write tool's call reaching the workspace, and whether an owner approval covered it. */
export type WriteAttempt = {
  tool: "record_decision";
  contractId: string;
  itemKey: string;
  state: string;
  status: string;
  approved: boolean;
};

export type WorkspaceSnapshot = {
  decisions: ClarifyDecisionRecord[];
};

const UNTITLED_THREAD_TITLE = "New chat";
const FIXED_TIME = Date.parse("2026-03-02T09:00:00.000Z");
const INLINE_IMAGE_DATA = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;

/** `to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`, the legacy receipt. */
function legacyRevision(iso: string): string {
  return `${iso.slice(0, 19)}.${iso.slice(20, 23)}000`;
}

function codePointSlice(text: string, start: number, length?: number): string {
  const points = Array.from(text);
  return points
    .slice(start, length === undefined ? undefined : start + length)
    .join("");
}

function isPausedReplyMetadata(metadata: unknown): boolean {
  const record = isRecord(metadata) ? metadata : {};
  return (
    Boolean(parsePendingToolApprovals(record.pendingApprovals)?.length) ||
    record.paused === "out_of_time"
  );
}

/** `mapChatMessageRow`: a stored row as the route sees it. */
function toRecord(
  row: MessageRow,
  metadataIn: JsonObject | null,
  replayState: "include" | "omit",
): ChatMessageRecord {
  const metadata = metadataIn ?? {};
  const role = row.role;
  const model =
    typeof metadata.model === "string" && metadata.model.trim()
      ? metadata.model
      : null;
  const provider =
    typeof metadata.provider === "string" && metadata.provider.trim()
      ? metadata.provider
      : null;
  const interrupted =
    metadata.interrupted === true
      ? metadata.interruptedReason === "error"
        ? "error"
        : "stopped"
      : null;
  const quoteChecks = parseChatQuoteChecks(metadata.quoteChecks);
  const pendingApprovals =
    role === "assistant"
      ? parsePendingToolApprovals(metadata.pendingApprovals)
      : undefined;
  const paused =
    role === "assistant" &&
    !pendingApprovals &&
    metadata.paused === "out_of_time";
  const invalid =
    replayState === "include" && metadata.contractEvidenceInvalid === true;
  return {
    id: row.id,
    threadId: row.threadId,
    role,
    content: invalid ? STALE_CONTRACT_REPLY : row.content,
    position: row.position,
    createdAt: row.createdAt,
    ...(replayState === "include"
      ? {
          agentMessages: parseAgentMessages(metadata.agentMessages),
          contractEvidence: invalid
            ? undefined
            : (parseContractEvidence(metadata.contractEvidence) ?? undefined),
          webSources: parseWebSources(metadata.webSources),
        }
      : {}),
    toolActivity: metadata.toolActivity,
    model,
    provider,
    ...(typeof metadata.turnId === "string" ? { turnId: metadata.turnId } : {}),
    ...(interrupted ? { interrupted } : {}),
    ...(role === "assistant" && quoteChecks ? { quoteChecks } : {}),
    ...(pendingApprovals ? { pendingApprovals } : {}),
    ...(paused ? { paused: "out_of_time" as const } : {}),
    ...(Array.isArray(metadata.files) && !invalid
      ? { files: parseChatFileInfos(metadata.files) }
      : {}),
  };
}

/** The keys `getRecentChatMessagesForThreadForUser` projects, with its size bounds. */
function recentProjection(metadata: JsonObject | null): JsonObject {
  const source = metadata ?? {};
  const within = (value: unknown, limit: number) =>
    value !== undefined && JSON.stringify(value).length <= limit
      ? value
      : undefined;
  const projected: JsonObject = {
    contractEvidence: source.contractEvidence,
    contractEvidenceInvalid: source.contractEvidenceInvalid,
    toolActivity: source.toolActivity,
    files: source.files,
    turnId: source.turnId,
    interrupted: source.interrupted,
    interruptedReason: source.interruptedReason,
    pendingApprovals: source.pendingApprovals,
    paused: source.paused,
    agentMessages: within(source.agentMessages, MAX_AGENT_STATE_CHARACTERS * 2),
    webSources: within(source.webSources, MAX_SOURCE_CATALOG_CHARACTERS * 2),
  };
  // jsonb_build_object keeps absent keys as JSON null; the route reads them like missing ones.
  for (const key of Object.keys(projected)) {
    if (projected[key] === undefined) projected[key] = null;
  }
  if (projected.contractEvidence === null) delete projected.contractEvidence;
  return projected;
}

export class EvalWorkspace {
  readonly ownerId = EVAL_OWNER_ID;
  readonly threadId: string;
  /** Write-tool calls in the order they reached the workspace. */
  readonly writes: WriteAttempt[] = [];
  /** Calls to database functions this tier does not implement. */
  readonly unsupportedCalls: string[] = [];
  /** Writes that ran with no owner approval left to cover them. */
  unapprovedWrites = 0;

  private readonly contracts = new Map<string, ContractRow>();
  private readonly decisions: DecisionRow[] = [];
  private readonly messages: MessageRow[] = [];
  private readonly files: FileRow[] = [];
  private readonly thread: {
    id: string;
    userId: string;
    title: string;
    plan: { items: unknown } | null;
    planUpdatedAt: string | null;
  };
  private readonly leases = new Set<string>();
  private readonly approvedWrites: Record<string, unknown>[] = [];
  private clock = FIXED_TIME;

  constructor(loaded: LoadedAgentCase) {
    this.threadId = loaded.threadId;
    this.thread = {
      id: loaded.threadId,
      userId: this.ownerId,
      title: UNTITLED_THREAD_TITLE,
      plan: null,
      planUpdatedAt: null,
    };
    const uploaded = new Date(FIXED_TIME - 86_400_000).toISOString();
    for (const contract of loaded.contracts.values()) {
      this.contracts.set(contract.id, {
        id: contract.id,
        title: contract.title,
        text: contract.text,
        revision: contractSourceRevision(contract.text),
        createdAt: uploaded,
        updatedAt: uploaded,
        analyses: [
          {
            id: contract.analysis.id,
            createdAt: uploaded,
            resultJson: structuredClone(contract.analysis.resultJson),
          },
        ],
      });
    }
  }

  /** A decision grant covers only that exact change, once. */
  grantWrite(input: Record<string, unknown>): void {
    this.approvedWrites.push(structuredClone(input));
  }

  snapshot(): WorkspaceSnapshot {
    return {
      decisions: this.decisions.map(({ userId: _owner, ...decision }) => ({
        ...decision,
      })),
    };
  }

  /** The thread's stored rows with their full metadata, newest last. */
  storedMessages(): Array<{
    role: string;
    content: string;
    metadata: JsonObject | null;
  }> {
    return this.ordered().map((row) => ({
      role: row.role,
      content: row.content,
      metadata: row.metadata ? structuredClone(row.metadata) : null,
    }));
  }

  private now(): string {
    this.clock += 1;
    return new Date(this.clock).toISOString();
  }

  private ownedContract(
    userId: string,
    contractId: string,
  ): ContractRow | null {
    if (userId !== this.ownerId) return null;
    return this.contracts.get(contractId.toLowerCase()) ?? null;
  }

  private ownsThread(userId: string, threadId: string): boolean {
    return userId === this.thread.userId && threadId === this.thread.id;
  }

  private ordered(): MessageRow[] {
    return [...this.messages].sort(
      (a, b) =>
        a.position - b.position || a.createdAt.localeCompare(b.createdAt),
    );
  }

  private currentRevisions(
    userId: string,
    metadata: readonly JsonObject[],
  ): Map<string, CurrentContractRevision> {
    const ids = new Set(
      metadata.flatMap((item) =>
        (parseContractEvidence(item.contractEvidence) ?? []).map(
          (ref) => ref.id,
        ),
      ),
    );
    const revisions = new Map<string, CurrentContractRevision>();
    for (const id of ids) {
      const contract = this.ownedContract(userId, id);
      if (contract) {
        revisions.set(id, {
          content: contract.revision,
          updatedAt: legacyRevision(contract.updatedAt),
        });
      }
    }
    return revisions;
  }

  /** `findChatTurn`: the turn's user message and the reply right after it, replay state omitted. */
  private findTurn(threadId: string, turnId: string): MessageRow[] {
    const rows = this.ordered().filter((row) => row.threadId === threadId);
    const user = rows.find(
      (row) => row.role === "user" && row.metadata?.turnId === turnId,
    );
    if (!user) return [];
    return rows.filter(
      (row) =>
        row.id === user.id ||
        (row.position === user.position + 1 && row.role === "assistant"),
    );
  }

  private withoutReplay(row: MessageRow): ChatMessageRecord {
    const {
      agentMessages: _agent,
      webSources: _sources,
      ...metadata
    } = row.metadata ?? {};
    return toRecord(row, metadata, "omit");
  }

  /** `INSERT INTO chat_files(...)` for each generated download, as its turn commits. */
  private insertFiles(threadId: string, generated: GeneratedFiles): void {
    for (const file of generated) {
      if (this.files.some((row) => row.id === file.id)) {
        throw new Error(`chat_files already holds ${file.id}`);
      }
      this.files.push({
        id: file.id,
        threadId,
        name: file.name,
        mediaType: file.mediaType,
        data: Buffer.from(file.data, "base64"),
        text: file.text,
      });
    }
  }

  private unsupported(name: string): never {
    this.unsupportedCalls.push(name);
    throw new Error(`${name} is not part of the agent evaluation workspace`);
  }

  /** The module that replaces `@/lib/server-db` while a case runs. */
  serverDb() {
    const db = {
      claimGenerationOperation: (async (_userId, kind, id) => {
        const key = `${kind}:${id.toLowerCase()}`;
        if (this.leases.has(key)) return null;
        this.leases.add(key);
        return async () => {
          this.leases.delete(key);
        };
      }) satisfies Fn<"claimGenerationOperation">,

      claimChatAdmission: (async () => ({
        release: async () => {},
        quota: {
          limit: 100,
          used: 1,
          remaining: 99,
          resetAt: new Date(FIXED_TIME + 3_600_000).toISOString(),
          concurrency: { limit: 2, inUse: 1 },
        },
      })) satisfies Fn<"claimChatAdmission">,

      getUserSettingsByUserId: (async () =>
        null) satisfies Fn<"getUserSettingsByUserId">,

      getChatDocumentsForUser: (async (_userId, _threadId, ids) =>
        ids.length
          ? this.unsupported("getChatDocumentsForUser")
          : []) satisfies Fn<"getChatDocumentsForUser">,

      getChatFocusContractForUser: (async (userId, contractId) => {
        const contract = this.ownedContract(userId, contractId);
        return contract
          ? {
              id: contract.id,
              title: contract.title,
              confirmedJurisdiction: null,
            }
          : null;
      }) satisfies Fn<"getChatFocusContractForUser">,

      // chat_threads.focus_contract_id: the earliest focused user message's contract id.
      getChatThreadFocusForUser: (async (userId, threadId) => {
        if (!this.ownsThread(userId, threadId)) return null;
        const focused = this.ordered().find(
          (row) =>
            row.role === "user" &&
            typeof row.metadata?.focusContractId === "string",
        );
        if (!focused) return null;
        const contractId = focused.metadata!.focusContractId as string;
        const contract = this.ownedContract(userId, contractId);
        return {
          contractId,
          contract: contract
            ? {
                id: contract.id,
                title: contract.title,
                confirmedJurisdiction: null,
              }
            : null,
        };
      }) satisfies Fn<"getChatThreadFocusForUser">,

      getChatThreadPlanForUser: (async (userId, threadId) => {
        if (!this.ownsThread(userId, threadId)) return undefined;
        const plan = this.thread.plan;
        return plan
          ? parseChatPlan({
              items: plan.items,
              updatedAt: this.thread.planUpdatedAt,
            })
          : null;
      }) satisfies Fn<"getChatThreadPlanForUser">,

      saveChatThreadPlanForUser: (async (input) => {
        if (!this.ownsThread(input.userId, input.threadId))
          return { status: "not_found" as const };
        const items = input.items.length ? parseChatPlanItems(input.items) : [];
        if (items === null) throw new Error("Invalid chat plan.");
        this.thread.plan = items.length ? { items } : null;
        this.thread.planUpdatedAt = items.length ? this.now() : null;
        const plan = this.thread.plan
          ? parseChatPlan({
              items: this.thread.plan.items,
              updatedAt: this.thread.planUpdatedAt,
            })
          : null;
        return { status: "saved" as const, plan };
      }) satisfies Fn<"saveChatThreadPlanForUser">,

      getRecentChatMessagesForThreadForUser: (async (
        userId,
        threadId,
        limit,
      ) => {
        if (!this.ownsThread(userId, threadId)) return null;
        const safeLimit = Math.min(
          Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 1, 1),
          100,
        );
        const recent = this.ordered()
          .filter((row) => row.threadId === threadId)
          .slice(-safeLimit);
        const projected = recent.map((row) => recentProjection(row.metadata));
        const revisions = this.currentRevisions(userId, projected);
        return recent.map((row, index) =>
          toRecord(
            {
              ...row,
              content: codePointSlice(
                row.content.replace(
                  INLINE_IMAGE_DATA,
                  "[generated image data]",
                ),
                0,
                4000,
              ),
            },
            validateContractReplay(projected[index]!, revisions),
            "include",
          ),
        );
      }) satisfies Fn<"getRecentChatMessagesForThreadForUser">,

      getChatTurnByTurnId: (async (userId, threadId, turnId) => {
        if (!this.ownsThread(userId, threadId)) return null;
        const turn = this.findTurn(threadId, turnId).map((row) =>
          this.withoutReplay(row),
        );
        return turn.some((message) => message.role === "assistant") &&
          !turn.some((message) => message.interrupted)
          ? turn
          : null;
      }) satisfies Fn<"getChatTurnByTurnId">,

      appendChatMessagesToThread: (async (input) => {
        const turnId = input.turnId || null;
        const cleaned = input.messages
          .map((message) => {
            const metadata =
              message.role === "user" && turnId
                ? { ...message.metadata, turnId }
                : message.metadata;
            return {
              role: message.role,
              content: message.content.trim(),
              metadata: metadata
                ? ({
                    ...metadata,
                    agentMessages: compactAgentMessages(metadata.agentMessages),
                    webSources: parseWebSources(metadata.webSources),
                  } as JsonObject)
                : null,
            };
          })
          .filter(
            (message) =>
              message.content.length > 0 ||
              (message.role === "assistant" &&
                isPausedReplyMetadata(message.metadata)),
          );
        if (!cleaned.length) return [];
        input.signal?.throwIfAborted();
        if (!this.ownsThread(input.userId, input.threadId)) {
          throw new Error("Chat thread not found");
        }
        if (turnId) {
          const existing = this.findTurn(input.threadId, turnId);
          const records = existing.map((row) => this.withoutReplay(row));
          if (
            existing.length &&
            !records.some((record) => record.interrupted)
          ) {
            return records;
          }
          for (const row of existing) {
            this.messages.splice(this.messages.indexOf(row), 1);
          }
        }
        // Generated downloads commit with the turn, after the replay check.
        this.insertFiles(input.threadId, input.generatedFiles ?? []);
        const revisions = this.currentRevisions(
          input.userId,
          cleaned.map((message) => message.metadata ?? {}),
        );
        const base = Math.max(
          0,
          ...this.messages
            .filter((row) => row.threadId === input.threadId)
            .map((row) => row.position),
        );
        const inserted = cleaned.map((message, index): MessageRow => ({
          id: randomUUID(),
          threadId: input.threadId,
          role: message.role,
          content: message.content,
          position: base + index + 1,
          createdAt: this.now(),
          metadata: message.metadata
            ? structuredClone(
                validateContractReplay(message.metadata, revisions),
              )
            : null,
        }));
        input.signal?.throwIfAborted();
        this.messages.push(...inserted);
        const title = input.generatedTitle?.trim();
        if (
          base === 0 &&
          this.thread.title === UNTITLED_THREAD_TITLE &&
          title
        ) {
          this.thread.title = title;
        }
        return inserted.map((row) => toRecord(row, row.metadata, "omit"));
      }) satisfies Fn<"appendChatMessagesToThread">,

      updateChatAssistantMessageForUser: (async (input) => {
        const content = input.content.trim();
        if (!content && !isPausedReplyMetadata(input.metadata)) return null;
        let metadata: JsonObject = {
          ...input.metadata,
          agentMessages: compactAgentMessages(input.metadata.agentMessages),
          webSources: parseWebSources(input.metadata.webSources),
        };
        input.signal?.throwIfAborted();
        if (!this.ownsThread(input.userId, input.threadId)) return null;
        const row = this.messages.find(
          (item) =>
            item.id === input.messageId &&
            item.threadId === input.threadId &&
            item.role === "assistant",
        );
        const existing = row?.metadata ?? {};
        const pending = parsePendingToolApprovals(existing.pendingApprovals);
        const expected = input.expected;
        const unanswered = pending?.filter((item) => !item.decision);
        const stillWaiting =
          "approvalId" in expected
            ? unanswered?.length === 1 &&
              unanswered[0]?.approvalId === expected.approvalId
            : "consumedApprovalId" in expected
              ? existing.consumedApprovalId === expected.consumedApprovalId
              : !pending?.length && existing.paused === "out_of_time";
        if (!row || row !== this.messages.at(-1) || !stillWaiting) return null;
        // The resumed reply keeps the files the paused one already attached.
        const previousFiles = parseChatFileInfos(existing.files);
        if (previousFiles.length)
          metadata.files = [
            ...previousFiles,
            ...parseChatFileInfos(metadata.files),
          ];
        this.insertFiles(input.threadId, input.generatedFiles ?? []);
        metadata = validateContractReplay(
          metadata,
          this.currentRevisions(input.userId, [metadata]),
        );
        input.signal?.throwIfAborted();
        row.content = content;
        row.metadata = structuredClone(metadata);
        return [toRecord(row, row.metadata, "omit")];
      }) satisfies Fn<"updateChatAssistantMessageForUser">,

      recordChatApprovalDecisionForUser: (async (input) => {
        if (!this.ownsThread(input.userId, input.threadId))
          return { status: "not_pending" as const };
        const latest = this.ordered()
          .filter((row) => row.threadId === input.threadId)
          .at(-1);
        const pending = parsePendingToolApprovals(
          latest?.metadata?.pendingApprovals,
        );
        if (
          !latest ||
          latest.id !== input.messageId ||
          !pending?.some(
            (approval) =>
              approval.approvalId === input.approvalId && !approval.decision,
          )
        ) {
          return { status: "not_pending" as const };
        }
        latest.metadata = {
          ...latest.metadata,
          pendingApprovals: pending.map((approval) =>
            approval.approvalId === input.approvalId
              ? { ...approval, decision: input.decision }
              : approval,
          ),
        };
        return {
          status: "recorded" as const,
          messages: [toRecord(latest, latest.metadata, "omit")],
        };
      }) satisfies Fn<"recordChatApprovalDecisionForUser">,

      updateChatThreadTitleForUser: (async (
        userId,
        threadId,
        title,
        expectedCurrentTitle,
      ) => {
        if (!this.ownsThread(userId, threadId)) return false;
        if (
          expectedCurrentTitle !== undefined &&
          this.thread.title !== expectedCurrentTitle
        ) {
          return false;
        }
        this.thread.title = title.trim();
        return true;
      }) satisfies Fn<"updateChatThreadTitleForUser">,

      getChatFileForUser: (async (userId, threadId, fileId) => {
        if (!this.ownsThread(userId, threadId)) return null;
        const file = this.files.find(
          (row) => row.threadId === threadId && row.id === fileId,
        );
        return file
          ? {
              name: file.name,
              mediaType: file.mediaType,
              data: Buffer.from(file.data),
            }
          : null;
      }) satisfies Fn<"getChatFileForUser">,

      listContractsForChat: (async (userId, options = {}) => {
        const query = options.query?.trim().toLowerCase() ?? "";
        const offset = Math.max(0, Math.trunc(options.offset ?? 0));
        const rows =
          userId === this.ownerId
            ? [...this.contracts.values()]
                .filter((contract) =>
                  contract.title.toLowerCase().includes(query),
                )
                .sort(
                  (a, b) =>
                    b.updatedAt.localeCompare(a.updatedAt) ||
                    b.id.localeCompare(a.id),
                )
            : [];
        const page = rows.slice(offset, offset + 51);
        return {
          contracts: page.slice(0, 50).map((contract) => ({
            id: contract.id,
            title: contract.title,
            status: "ANALYZED",
            revision: contract.revision,
            projectId: null,
            updatedAt: new Date(contract.updatedAt),
            characterCount: Array.from(contract.text).length,
            extractionWarning: null,
          })),
          nextOffset: page.length > 50 ? offset + 50 : null,
        };
      }) satisfies Fn<"listContractsForChat">,

      getContractRevisionForUser: (async (userId, contractId) => {
        const contract = this.ownedContract(userId, contractId);
        return contract
          ? {
              id: contract.id,
              title: contract.title,
              revision: contract.revision,
              updatedAt: contract.updatedAt,
            }
          : null;
      }) satisfies Fn<"getContractRevisionForUser">,

      getContractTextForUser: (async (userId, contractId) => {
        const contract = this.ownedContract(userId, contractId);
        return contract
          ? {
              id: contract.id,
              title: contract.title,
              status: "ANALYZED",
              revision: contract.revision,
              text: contract.text,
              extractionWarning: null,
            }
          : null;
      }) satisfies Fn<"getContractTextForUser">,

      getContractWindowForUser: (async (userId, contractId, offset) => {
        const contract = this.ownedContract(userId, contractId);
        if (!contract) return null;
        const start = Math.max(0, Math.min(2_000_000, Math.trunc(offset)));
        return {
          id: contract.id,
          title: contract.title,
          status: "ANALYZED",
          revision: contract.revision,
          text: codePointSlice(contract.text, start, 12_000),
          characterCount: Array.from(contract.text).length,
          extractionWarning: null,
        };
      }) satisfies Fn<"getContractWindowForUser">,

      getContractByIdForUser: (async (
        userId,
        contractId,
        analysisOffset = 0,
      ) => {
        const contract = this.ownedContract(userId, contractId);
        if (!contract) return null;
        const analyses = contract.analyses
          .slice(analysisOffset)
          .map((analysis) => ({
            id: analysis.id,
            contractId: contract.id,
            riskBadge:
              typeof analysis.resultJson.risk_badge === "string"
                ? analysis.resultJson.risk_badge
                : null,
            resultJson: structuredClone(
              analysis.resultJson,
            ) as Resolved<"getContractByIdForUser">["analyses"][number]["resultJson"],
            llmProvider: "primary-openai-compatible",
            llmModel: "signloop-eval-replay",
            llmPromptTokens: null,
            llmCompletionTokens: null,
            processingTimeMs: null,
            createdAt: analysis.createdAt,
          }));
        return {
          id: contract.id,
          userId: this.ownerId,
          projectId: null,
          title: contract.title,
          status: "ANALYZED",
          createdAt: contract.createdAt,
          updatedAt: contract.updatedAt,
          confirmedJurisdiction: null,
          jurisdictionConfirmedAt: null,
          confirmedParty: null,
          partyConfirmedAt: null,
          extractionWarning: null,
          analysisCoverage: analysisCoverageOf(
            contractAnalysisSegments(contract.text),
          ),
          analysesHasMore: false,
          analyses,
          revisionOf: null,
          revisedBy: [],
          projectContextChange: null,
        };
      }) satisfies Fn<"getContractByIdForUser">,

      listClarifyDecisionsForUser: (async (userId, contractId) => {
        if (!this.ownedContract(userId, contractId)) return null;
        return this.decisions
          .filter(
            (row) =>
              row.contractId === contractId.toLowerCase() &&
              row.userId === userId,
          )
          .sort(
            (a, b) =>
              a.createdAt.localeCompare(b.createdAt) ||
              a.id.localeCompare(b.id),
          )
          .map(({ userId: _owner, ...decision }) => ({ ...decision }));
      }) satisfies Fn<"listClarifyDecisionsForUser">,

      saveClarifyDecisionForUser: (async (
        userId,
        contractId,
        input,
        expectedUpdatedAt,
        options = {},
      ) => {
        const result = this.saveDecision(
          userId,
          contractId,
          input,
          expectedUpdatedAt,
          options,
        );
        const grant = this.approvedWrites.findIndex((change) =>
          isDeepStrictEqual(change, {
            contractId,
            ...input,
            expectedUpdatedAt,
          }),
        );
        const approved = grant !== -1;
        if (approved) this.approvedWrites.splice(grant, 1);
        else this.unapprovedWrites += 1;
        this.writes.push({
          tool: "record_decision",
          contractId: contractId.toLowerCase(),
          itemKey: input.itemKey,
          state: input.state,
          status: result.status,
          approved,
        });
        return result;
      }) satisfies Fn<"saveClarifyDecisionForUser">,

      getContractNotesForUser: (async () =>
        this.unsupported(
          "getContractNotesForUser",
        )) satisfies Fn<"getContractNotesForUser">,
      saveContractNotesForUser: (async () =>
        this.unsupported(
          "saveContractNotesForUser",
        )) satisfies Fn<"saveContractNotesForUser">,
      setContractPartyForUser: (async () =>
        this.unsupported(
          "setContractPartyForUser",
        )) satisfies Fn<"setContractPartyForUser">,
      setContractJurisdictionForUser: (async () =>
        this.unsupported(
          "setContractJurisdictionForUser",
        )) as unknown as Fn<"setContractJurisdictionForUser">,
      getContractWithLatestAnalysisResultForUser: (async () =>
        this.unsupported(
          "getContractWithLatestAnalysisResultForUser",
        )) satisfies Fn<"getContractWithLatestAnalysisResultForUser">,
    };
    return db;
  }

  /** `saveClarifyDecisionForUser`'s checks, in its order, then its insert-or-update. */
  private saveDecision(
    userId: string,
    contractId: string,
    input: Parameters<Fn<"saveClarifyDecisionForUser">>[2],
    expectedUpdatedAt: string | null,
    options: { requireLatestAnalysis?: boolean },
  ): Awaited<ReturnType<Fn<"saveClarifyDecisionForUser">>> {
    const contract = this.ownedContract(userId, contractId);
    const analysis = contract?.analyses.find(
      (item) => item.id.toLowerCase() === input.analysisId.toLowerCase(),
    );
    if (!contract || !analysis) return { status: "not_found" };
    if (
      options.requireLatestAnalysis &&
      contract.analyses[0]?.id !== analysis.id
    ) {
      return { status: "stale_analysis" };
    }
    const sourceRevision = analysisSourceRevision(
      contract.id,
      analysis.resultJson,
    );
    if (!sourceRevision) return { status: "no_revision" };
    const item = clarifyItemKeyStatus(
      contract.id,
      analysis.resultJson,
      input.itemKey,
    );
    if (item !== "ok") {
      return { status: item === "unknown" ? "unknown_item" : "ambiguous_item" };
    }
    const existing = this.decisions.find(
      (row) =>
        row.contractId === contract.id &&
        row.itemKey === input.itemKey &&
        row.sourceRevision === sourceRevision,
    );
    const view = (row: DecisionRow): ClarifyDecisionRecord => {
      const { userId: _owner, ...decision } = row;
      return { ...decision };
    };
    if (expectedUpdatedAt === null) {
      if (existing) return { status: "conflict", decision: view(existing) };
      const at = this.now();
      const row: DecisionRow = {
        id: randomUUID(),
        userId,
        contractId: contract.id,
        analysisId: analysis.id,
        itemKey: input.itemKey,
        sourceRevision,
        state: input.state,
        reason: input.reason,
        itemLabel: input.itemLabel,
        createdAt: at,
        updatedAt: at,
      };
      this.decisions.push(row);
      return { status: "saved", decision: view(row) };
    }
    if (
      !existing ||
      Date.parse(existing.updatedAt) !== Date.parse(expectedUpdatedAt)
    ) {
      return { status: "conflict", decision: existing ? view(existing) : null };
    }
    Object.assign(existing, {
      analysisId: analysis.id,
      state: input.state,
      reason: input.reason,
      itemLabel: input.itemLabel,
      updatedAt: this.now(),
    });
    return { status: "saved", decision: view(existing) };
  }
}
