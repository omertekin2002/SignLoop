import { validateChatDecisionHistory } from "@repo/chat-engine/chat-decision";
import { z } from "zod";
import {
  MAX_CHAT_MESSAGE_LENGTH,
  MAX_CHAT_MESSAGES,
  MAX_CHAT_TOTAL_MESSAGE_LENGTH,
  parseClientAgentMessages,
} from "@/lib/chat-policy";
import type { ChatThreadSummaryRecord } from "@/lib/server-db";
import { isRecord } from "@/lib/utils";
import {
  MAX_ESCALATION_SEED_BYTES,
  REPLAYED_READ_NOTICE,
  replayBytes,
  stripReplayedSources,
} from "./escalation";
import {
  CITATION_MARKER,
  isPromotableTool,
  TEMPORARY_MEDIA,
} from "./replay-policy";
import { canonicalDigest, RunError, runTransaction } from "./store";
import { clip, storableText } from "./text";

const messageSchema = z.strictObject({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  agentMessages: z.unknown().optional(),
});
const envelope = z.strictObject({
  promotionId: z.uuid(),
  messages: z.array(z.unknown()).min(1),
});

type PromotedMessage = {
  role: "user" | "assistant";
  content: string;
  metadata: { promotedFromTemporary: true; temporaryReads?: string };
};
type Promotion = {
  promotionId: string;
  title: string;
  messages: PromotedMessage[];
};
type Validation =
  (Promotion & { ok: true }) | { ok: false; error: string; status: number };

const invalid = (error: string, status = 400) => ({
  ok: false as const,
  error,
  status,
});

/** Client-supplied exchanges can inform a follow-up, but cannot become saved SDK calls,
 * approval state, or the source catalog. Keep only bounded, explicitly unverified read results. */
function readContext(value: unknown): string | null {
  const parsed = parseClientAgentMessages(value);
  if (!parsed || validateChatDecisionHistory(parsed)) return null;
  // Check the entire exchange before selecting and clipping result excerpts.
  if (TEMPORARY_MEDIA.test(JSON.stringify(parsed))) return null;
  const calls = new Map<string, string>();
  const results: string[] = [];
  for (const message of stripReplayedSources(parsed)) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool-call") {
        if (!isPromotableTool(part.toolName)) return null;
        calls.set(part.toolCallId, part.toolName);
      } else if (part.type === "tool-result") {
        if (
          calls.get(part.toolCallId) !== part.toolName ||
          part.output.type === "execution-denied"
        )
          return null;
        if (["search_web", "read_url", "http_get"].includes(part.toolName)) {
          results.push(
            clip(
              JSON.stringify(part.output.value).replace(CITATION_MARKER, ""),
              2_000,
            ),
          );
        }
      }
    }
  }
  if (!results.length) return "";
  const text = clip([REPLAYED_READ_NOTICE, ...results].join("\n"), 4_000);
  return storableText(text) ? text : null;
}

export function validatePromotedTranscript(payload: unknown): Validation {
  const body = envelope.safeParse(payload);
  if (!body.success)
    return invalid("Invalid request to save a temporary conversation.");
  const { messages: raw, promotionId } = body.data;
  if (raw.length > MAX_CHAT_MESSAGES)
    return invalid(
      `Only conversations of up to ${MAX_CHAT_MESSAGES} messages can be moved.`,
      413,
    );

  const messages: PromotedMessage[] = [];
  let characters = 0;
  let seedBytes = 0;
  for (const item of raw) {
    if (
      isRecord(item) &&
      (["documents", "images", "files", "fileIds", "attachments"].some(
        (key) => key in item,
      ) ||
        (typeof item.content === "string" &&
          TEMPORARY_MEDIA.test(item.content)))
    ) {
      return invalid(
        "Temporary attachments cannot be moved. Copy the draft and reattach files in the saved chat.",
      );
    }
    const parsed = messageSchema.safeParse(item);
    if (
      !parsed.success ||
      parsed.data.role !== (messages.length % 2 === 0 ? "user" : "assistant")
    )
      return invalid("Only completed question and answer pairs can be moved.");
    const { role, content, agentMessages } = parsed.data;
    if (!content.trim() || !storableText(content))
      return invalid("Invalid message text.");
    characters += content.length;
    if (
      content.length > MAX_CHAT_MESSAGE_LENGTH ||
      characters > MAX_CHAT_TOTAL_MESSAGE_LENGTH
    )
      return invalid(
        "This conversation is too long to move. Copy the draft instead.",
        413,
      );

    const metadata: PromotedMessage["metadata"] = {
      promotedFromTemporary: true,
    };
    if (agentMessages !== undefined) {
      if (role !== "assistant")
        return invalid("User messages cannot carry tool history.");
      let reads: string | null;
      try {
        const bytes = replayBytes(agentMessages);
        if (bytes === null) return invalid("Invalid tool history.");
        seedBytes += bytes;
        if (seedBytes >= MAX_ESCALATION_SEED_BYTES)
          return invalid("Tool history is too large.", 413);
        reads = readContext(agentMessages);
      } catch {
        // Excessively nested or invalid client data cannot be parsed as SDK history.
        reads = null;
      }
      if (reads === null)
        return invalid(
          "This conversation contains unsupported tools. Copy the draft instead.",
        );
      if (reads) metadata.temporaryReads = reads;
    }
    messages.push({ role, content, metadata });
  }
  if (messages.at(-1)?.role !== "assistant")
    return invalid("Only completed question and answer pairs can be moved.");
  const title = clip(messages[0]!.content.trim().replace(/\s+/g, " "), 60);
  return { ok: true, promotionId: promotionId.toLowerCase(), title, messages };
}

/** One consent creates one new thread, even if the client retries after losing the response.
 * The user must still submit the editable draft to start (and pay for) a task. */
export async function promoteTemporaryThreadForUser(
  input: Promotion & { userId: string; signal?: AbortSignal },
): Promise<ChatThreadSummaryRecord> {
  const { userId, promotionId, messages } = input;
  const fingerprint = canonicalDigest(messages);
  return runTransaction(async (client) => {
    const {
      rows: [created],
    } = await client.query<ChatThreadSummaryRecord>(
      `INSERT INTO chat_threads (user_id, title, id)
       SELECT id, $2, $3 FROM application_users WHERE id = $1 FOR SHARE
       ON CONFLICT (id) DO NOTHING
       RETURNING id, user_id AS "userId", title, created_at AS "createdAt",
         updated_at AS "updatedAt", $4::integer AS "messageCount"`,
      [userId, input.title, promotionId, messages.length],
    );
    if (!created) {
      // A conflicting id can never append to a pre-existing chat or disclose another owner.
      const {
        rows: [previous],
      } = await client.query<ChatThreadSummaryRecord>(
        `SELECT t.id, t.user_id AS "userId", t.title, t.created_at AS "createdAt",
                t.updated_at AS "updatedAt",
                (SELECT count(*)::integer FROM chat_messages WHERE thread_id=t.id) AS "messageCount"
         FROM chat_threads t JOIN chat_messages m ON m.thread_id=t.id AND m.position=1
         WHERE t.id=$1 AND t.user_id=$2 AND m.metadata_json->>'promotionDigest'=$3`,
        [promotionId, userId, fingerprint],
      );
      if (!previous) throw new RunError("conflict");
      return previous;
    }

    await client.query(
      `INSERT INTO chat_messages (thread_id, role, content, position, metadata_json)
       SELECT $1, item->>'role', item->>'content', ord, item->'metadata'
       FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(item, ord)`,
      [
        created.id,
        JSON.stringify(
          messages.map((message, i) =>
            i
              ? message
              : {
                  ...message,
                  metadata: {
                    ...message.metadata,
                    promotionDigest: fingerprint,
                  },
                },
          ),
        ),
      ],
    );
    return created;
  }, input.signal);
}
