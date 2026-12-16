import type { ModelMessage } from "ai";
import { toModelMessages } from "@repo/chat-engine/chat-prompt";
import { parseAgentMessages } from "@repo/chat-engine/chat-agent-history";
import { validateChatDecisionHistory } from "@repo/chat-engine/chat-decision";
import { isRecord, isUuid } from "@/lib/utils";
import { EMPTY_USAGE, TASK_LIMITS, type TaskBudgetMinutes } from "./budget";
import { taskEscalationEnabled } from "./policy";
import { ESCALATION_CONTRACT, taskStartsOpen } from "./runtime-fence";
import {
  insertRun,
  lockThread,
  RunError,
  runTransaction,
  type Owner,
} from "./store";
import { storableText } from "./text";
import { initialWork, type RunWork } from "./types";
import { workflowStartsAllowed } from "./workflow-allowance";

/** A paused reply can move to the background only when every tool it used is one of these: public
 * reads, reads of the question's own files, and the plan. Anything else (contract tools, writes,
 * image generation, file creation) keeps the reply in the quick-reply loop. */
export const ESCALATION_TOOLS: readonly string[] = [
  "search_web",
  "read_url",
  "http_get",
  "read_file",
  "update_plan",
  "find_tools",
];

/** Tools whose results the quick reply numbered as citable sources. */
const NUMBERED_TOOLS: readonly string[] = ["read_url", "http_get"];

export const REPLAYED_READ_NOTICE =
  "Read during the earlier quick reply. Not a source for this task. Read it again to cite it.";

/** The seed stays inside the bound a task's own exchanges are held to (decide.ts usableExchange). */
export const MAX_ESCALATION_SEED_BYTES = 480_000;

// The suffix chat-agent-history.ts ends a clipped tool result with. A result that keeps it at
// its end, within 2,000 characters before it, is not clipped again on later saves.
const EXCERPT_SUFFIX =
  "\n[Replay excerpt; read the source again for more detail.]";
const EXCERPT_CHARACTERS = 2_000;
// The marker a task's checker reads as a citation (verify.ts).
const CITATION_MARKER = /\[(\d+)\](?!\()/g;
// A clipped result is its serialized JSON: an unescaped "number" key is the result's own field,
// while page text that happens to hold the same characters is escaped inside a string.
const SERIALIZED_NUMBER = /"number":\s*-?\d+(?:\.\d+)?\s*,?/g;

function withoutNumbers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNumbers);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "number")
      .map(([key, item]) => [key, withoutNumbers(item)]),
  );
}

/**
 * The quick reply numbered the pages it read, and a task numbers its own captures from 1. Remove
 * every source number from the replayed results and every citation marker from replayed text, and
 * label each replayed page read, so nothing the quick reply read can be cited by number or pass
 * for one of the task's checked sources.
 */
export function stripReplayedSources(
  prefix: readonly ModelMessage[],
): ModelMessage[] {
  return prefix.map((message): ModelMessage => {
    if (message.role === "assistant") {
      if (typeof message.content === "string")
        return {
          ...message,
          content: message.content.replace(CITATION_MARKER, ""),
        };
      return {
        ...message,
        content: message.content.map((part) =>
          part.type === "text"
            ? { ...part, text: part.text.replace(CITATION_MARKER, "") }
            : part,
        ),
      };
    }
    if (message.role !== "tool") return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== "tool-result") return part;
        const numbered = NUMBERED_TOOLS.includes(part.toolName);
        const output = part.output;
        if (output.type === "json" || output.type === "error-json") {
          const value = withoutNumbers(output.value);
          return {
            ...part,
            output: {
              ...output,
              value: (numbered && isRecord(value)
                ? { notice: REPLAYED_READ_NOTICE, ...value }
                : value) as typeof output.value,
            },
          };
        }
        if (output.type === "text" || output.type === "error-text") {
          const clipped = output.value.endsWith(EXCERPT_SUFFIX);
          const body = (
            clipped
              ? output.value.slice(0, -EXCERPT_SUFFIX.length)
              : output.value
          ).replace(SERIALIZED_NUMBER, "");
          const text = numbered ? `[${REPLAYED_READ_NOTICE}]\n${body}` : body;
          return {
            ...part,
            output: {
              ...output,
              value: clipped
                ? text.slice(0, EXCERPT_CHARACTERS) + EXCERPT_SUFFIX
                : text,
            },
          };
        }
        return part;
      }),
    };
  });
}

/**
 * The history an escalated run starts from: exactly what Continue would replay for this paused
 * reply (the engine's resumed prefix), with its source numbers and citation markers removed.
 * Null when the reply holds nothing a task can continue from.
 */
export function escalationSeed(reply: {
  content: string;
  agentMessages: ModelMessage[];
}): ModelMessage[] | null {
  const prefix = toModelMessages([
    {
      role: "assistant",
      content: reply.content,
      agentMessages: reply.agentMessages,
      pausedForTime: true,
    },
  ]).resumedAgentPrefix;
  if (!prefix.length) return null;
  const seed = stripReplayedSources(prefix);
  let storable = true;
  const json = JSON.stringify(seed, (key, value: unknown) => {
    if (
      !storableText(key) ||
      (typeof value === "string" && !storableText(value))
    )
      storable = false;
    return value;
  });
  if (
    !storable ||
    Buffer.byteLength(json) >= MAX_ESCALATION_SEED_BYTES ||
    validateChatDecisionHistory([{ role: "user", content: "." }, ...seed])
  )
    return null;
  return seed;
}

const empty = (value: unknown) =>
  value === undefined ||
  value === null ||
  (Array.isArray(value) && !value.length);

/** The tools a stored activity list names. Rows saved before tools other than search existed
 * carry no tool name. Null when the list is not one. */
function activityOf(value: unknown) {
  if (empty(value)) return [];
  if (!Array.isArray(value)) return null;
  const entries: { tool: string; complete: boolean }[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (entry.tool !== undefined && typeof entry.tool !== "string") return null;
    entries.push({
      tool: entry.tool ?? "search_web",
      complete: entry.status === "complete",
    });
  }
  return entries;
}

type StoredMessage = {
  id: string;
  role: string;
  content: string;
  metadata: unknown;
};

/**
 * What a paused reply and its question give a background task, or null when the pair cannot
 * move: the reply must be paused for time with steps to continue from, have used only
 * ESCALATION_TOOLS, wait on no approval, rest on no contract and have created no file.
 */
function eligiblePair(user: StoredMessage, reply: StoredMessage) {
  const meta = isRecord(reply.metadata) ? reply.metadata : {};
  if (
    meta.paused !== "out_of_time" ||
    !empty(meta.pendingApprovals) ||
    meta.consumedApprovalId !== undefined ||
    meta.interrupted !== undefined ||
    meta.checkpointExpired === true ||
    meta.contractEvidenceInvalid === true ||
    !empty(meta.contractEvidence) ||
    !empty(meta.files) ||
    meta.escalated !== undefined
  )
    return null;
  const agentMessages = parseAgentMessages(meta.agentMessages);
  const activity = activityOf(meta.toolActivity);
  if (!agentMessages?.length || !activity) return null;
  for (const message of agentMessages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (
        part.type === "tool-approval-request" ||
        part.type === "tool-approval-response"
      )
        return null;
      if (
        (part.type === "tool-call" || part.type === "tool-result") &&
        !ESCALATION_TOOLS.includes(part.toolName)
      )
        return null;
    }
  }
  if (activity.some((entry) => !ESCALATION_TOOLS.includes(entry.tool)))
    return null;
  const question = isRecord(user.metadata) ? user.metadata : {};
  if (question.interrupted !== undefined) return null;
  const files: { id: string }[] = [];
  if (!empty(question.files)) {
    if (!Array.isArray(question.files)) return null;
    for (const file of question.files) {
      if (!isRecord(file) || !isUuid(file.id)) return null;
      files.push({ id: file.id });
    }
  }
  const seed = escalationSeed({ content: reply.content, agentMessages });
  if (!seed) return null;
  const done = (tool: string) =>
    activity.filter((entry) => entry.tool === tool && entry.complete).length;
  return {
    files,
    seed,
    usage: {
      ...EMPTY_USAGE,
      modelCalls: Math.min(
        TASK_LIMITS.modelCalls,
        seed.filter((message) => message.role === "assistant").length,
      ),
      searches: Math.min(TASK_LIMITS.searches, done("search_web")),
      pageReads: Math.min(TASK_LIMITS.pageReads, done("read_url")),
      httpFetches: Math.min(TASK_LIMITS.httpFetches, done("http_get")),
    },
  };
}

export type EscalationRequest = {
  messageId: string;
  turnId: string;
  budgetMinutes: TaskBudgetMinutes;
};

/**
 * Continue a saved reply that paused for time as a background task, in one transaction. The run
 * takes the short turn's ID, so the turn is charged once (by the quick reply) and the thread can
 * hold no second task for it; it starts from the reply's finished steps; and the reply is marked
 * as moved, which also refuses Continue until the task ends. A repeated request returns the run
 * it started.
 */
export async function escalateTurn(
  owner: Owner,
  request: EscalationRequest,
  signal?: AbortSignal,
): Promise<{ id: string; duplicate: boolean }> {
  const messageId = request.messageId.toLowerCase();
  const turnId = request.turnId.toLowerCase();
  return runTransaction(async (db) => {
    const thread = await lockThread(db, owner);
    const existing = await db.query<{
      id: string;
      messageId: string | null;
      budget: number;
      ended: boolean;
    }>(
      `SELECT id, input_json->'escalation'->>'messageId' AS "messageId", budget_minutes AS budget,
         completed_at IS NOT NULL AS ended
       FROM chat_runs WHERE thread_id=$1 AND turn_id=$2`,
      [owner.threadId, turnId],
    );
    const match = existing.rows[0];
    if (match) {
      // A request repeated after its task ended would report a task that no longer runs.
      if (
        match.ended ||
        match.messageId?.toLowerCase() !== messageId ||
        match.budget !== request.budgetMinutes
      )
        throw new RunError("conflict");
      return { id: match.id, duplicate: true };
    }
    if (!taskEscalationEnabled(owner.userId)) throw new RunError("unavailable");
    if (!(await taskStartsOpen(db))) throw new RunError("closed");
    if (!(await workflowStartsAllowed(db))) throw new RunError("exhausted");
    const { rows: newest } = await db.query<StoredMessage & { known: boolean }>(
      `SELECT id, role, content, metadata_json AS metadata,
         EXISTS (SELECT 1 FROM chat_messages WHERE thread_id=$1 AND id=$2) AS known
       FROM chat_messages WHERE thread_id=$1 ORDER BY position DESC LIMIT 2`,
      [owner.threadId, messageId],
    );
    if (!newest[0]?.known) throw new RunError("gone");
    if (thread.focus) throw new RunError("ineligible");
    const [reply, user] = newest;
    if (
      !user ||
      reply.id !== messageId ||
      reply.role !== "assistant" ||
      user.role !== "user"
    )
      throw new RunError("conflict");
    const saved = isRecord(user.metadata) ? user.metadata.turnId : undefined;
    // A question saved without a turn ID can never be named by one.
    if (typeof saved !== "string") throw new RunError("ineligible");
    if (saved.toLowerCase() !== turnId) throw new RunError("conflict");
    const pair = eligiblePair(user, reply);
    if (!pair) throw new RunError("ineligible");
    // A queued or running task owns the thread's next turn, and so does a live quick-reply lease
    // (a Continue in flight holds one): see acceptRun.
    const busy = await db.query(
      `SELECT 1 FROM chat_runs WHERE thread_id=$1 AND completed_at IS NULL
       UNION ALL
       SELECT 1 FROM generation_operations
       WHERE entity_key = 'chat:' || $2::text || ':' || $1::uuid::text AND expires_at > clock_timestamp()`,
      [owner.threadId, owner.userId],
    );
    if (busy.rowCount) throw new RunError("conflict");
    // No charge: the quick reply's admission already counted this turn's request.
    const id = await insertRun(db, owner.threadId, turnId, {
      text: user.content,
      files: pair.files,
      budgetMinutes: request.budgetMinutes,
      escalation: { messageId },
    }).catch((error: unknown) => {
      // The question holds an image, a file a task cannot replay, or text a task cannot store.
      throw error instanceof RunError && error.code === "invalid"
        ? new RunError("ineligible")
        : error;
    });
    const work: RunWork = { ...initialWork(), history: pair.seed };
    await db.query(
      `UPDATE chat_runs SET work_json=$2::jsonb, usage_json=$3::jsonb, required_contract=$4 WHERE id=$1`,
      [
        id,
        JSON.stringify(work),
        JSON.stringify(pair.usage),
        ESCALATION_CONTRACT,
      ],
    );
    const marked = await db.query(
      `UPDATE chat_messages SET metadata_json = (metadata_json - 'paused') || $3::jsonb
       WHERE id=$1 AND thread_id=$2 AND role='assistant' AND metadata_json->>'paused'='out_of_time'`,
      [messageId, owner.threadId, JSON.stringify({ escalated: { runId: id } })],
    );
    if (marked.rowCount !== 1) throw new RunError("conflict");
    return { id, duplicate: false };
  }, signal);
}
