import { modelMessageSchema, type ModelMessage } from "ai";
import { z } from "zod";
import {
  isPlainAssistantReplay,
  MAX_AGENT_STATE_CHARACTERS,
} from "./chat-history-shared";
import { isRecord } from "./utils";

export {
  isPlainAssistantReplay,
  MAX_AGENT_STATE_CHARACTERS,
  MAX_SOURCE_CATALOG_CHARACTERS,
  MAX_SOURCE_COUNT,
  MAX_SOURCE_TITLE_CHARACTERS,
  parseWebSources,
} from "./chat-history-shared";

const MAX_REPLAY_MESSAGES = 36;
const EXCERPT_SUFFIX =
  "\n[Replay excerpt; read the source again for more detail.]";
const historySchema = z.array(modelMessageSchema).max(MAX_REPLAY_MESSAGES);

/**
 * AI SDK 7's Zod `toolApprovalRequestSchema` omits `signature` and `isAutomatic` even though
 * `toResponseMessages` emits them and `validateApprovedToolApprovals` requires `signature` when
 * `experimental_toolApprovalSecret` is enabled. Preserve those validated fields when parsing.
 */
function parseAndPreserveApprovalFields(
  value: unknown,
): ModelMessage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed = historySchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.some(
      (message) => message.role !== "assistant" && message.role !== "tool",
    )
  ) {
    return undefined;
  }
  const restored: ModelMessage[] = [];
  for (let index = 0; index < parsed.data.length; index += 1) {
    const message = parsed.data[index]!;
    const rawMessage = value[index];
    if (
      !Array.isArray(message.content) ||
      !isRecord(rawMessage) ||
      !Array.isArray(rawMessage.content)
    ) {
      restored.push(message);
      continue;
    }
    if (message.role === "assistant") {
      const content = [];
      for (
        let partIndex = 0;
        partIndex < message.content.length;
        partIndex += 1
      ) {
        const part = message.content[partIndex]!;
        const rawPart = rawMessage.content[partIndex];
        if (part.type === "tool-approval-request" && isRecord(rawPart)) {
          if (
            rawPart.signature !== undefined &&
            typeof rawPart.signature !== "string"
          ) {
            return undefined;
          }
          if (
            rawPart.isAutomatic !== undefined &&
            typeof rawPart.isAutomatic !== "boolean"
          ) {
            return undefined;
          }
          content.push({
            ...part,
            ...(typeof rawPart.signature === "string"
              ? { signature: rawPart.signature }
              : {}),
            ...(typeof rawPart.isAutomatic === "boolean"
              ? { isAutomatic: rawPart.isAutomatic }
              : {}),
          });
        } else {
          content.push(part);
        }
      }
      restored.push({ ...message, content } as ModelMessage);
    } else if (message.role === "tool") {
      const content = [];
      for (
        let partIndex = 0;
        partIndex < message.content.length;
        partIndex += 1
      ) {
        const part = message.content[partIndex]!;
        const rawPart = rawMessage.content[partIndex];
        if (part.type === "tool-approval-response" && isRecord(rawPart)) {
          if (
            rawPart.providerExecuted !== undefined &&
            typeof rawPart.providerExecuted !== "boolean"
          ) {
            return undefined;
          }
          content.push({
            ...part,
            ...(typeof rawPart.providerExecuted === "boolean"
              ? { providerExecuted: rawPart.providerExecuted }
              : {}),
          });
        } else {
          content.push(part);
        }
      }
      restored.push({ ...message, content } as ModelMessage);
    } else {
      restored.push(message);
    }
  }
  return restored;
}

/** Accept only server-persisted assistant/tool turns; never replay system instructions from metadata. */
export function parseAgentMessages(value: unknown): ModelMessage[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    JSON.stringify(value).length > MAX_AGENT_STATE_CHARACTERS
  )
    return undefined;
  return parseAndPreserveApprovalFields(value);
}

/**
 * Claude accepts its own thinking back only after an unchanged history. A compacted replay changes
 * it, so its signatures would only use up the replay's size limit.
 */
function isClaudeThinking(part: {
  type: string;
  providerOptions?: Record<string, unknown>;
}): boolean {
  return part.type === "reasoning" && Boolean(part.providerOptions?.anthropic);
}

/** Keep tool exchanges and approval requests/responses; the canonical answer is replayed separately. */
export function compactAgentMessages(
  value: unknown,
): ModelMessage[] | undefined {
  // A task can produce two messages per step plus a resumed prefix. Bound the raw
  // tail before parsing it. The grouping below drops any leading orphaned result.
  if (!Array.isArray(value)) return undefined;
  const parsed = parseAndPreserveApprovalFields(
    value.slice(-MAX_REPLAY_MESSAGES),
  );
  if (!parsed) return undefined;
  if (isPlainAssistantReplay(parsed)) return undefined;
  const clip = (text: string) =>
    text.length > 2_000 ? text.slice(0, 2_000) + EXCERPT_SUFFIX : text;
  const groups: ModelMessage[][] = [];
  for (const message of parsed) {
    if (message.role === "assistant") {
      // Reasoning and signatures belong with the tool calls they precede; without a call
      // (e.g. a thinking model's final step) they would replay as an unpaired assistant turn.
      const content =
        Array.isArray(message.content) &&
        message.content.some(
          (part) =>
            part.type === "tool-call" || part.type === "tool-approval-request",
        )
          ? message.content.filter(
              (part) => part.type !== "text" && !isClaudeThinking(part),
            )
          : [];
      groups.push(
        content.length
          ? [
              {
                ...message,
                content,
              },
            ]
          : [],
      );
    } else if (message.role === "tool" && groups.length) {
      groups.at(-1)!.push({
        ...message,
        content: message.content.map((part) => {
          if (part.type !== "tool-result") return part;
          // Do not re-serialize and clip our own excerpt on every save and resume.
          if (
            part.output.type === "text" &&
            part.output.value.endsWith(EXCERPT_SUFFIX) &&
            part.output.value.length <= 2_000 + EXCERPT_SUFFIX.length
          )
            return part;
          const serialized = JSON.stringify(part.output);
          return serialized.length > 2_000
            ? {
                ...part,
                output: { type: "text" as const, value: clip(serialized) },
              }
            : part;
        }),
      });
    }
  }
  const selected: ModelMessage[] = [];
  for (const group of groups.reverse()) {
    // A discarded tool-call must never leave its result behind in the replay, and a pending
    // tool-call is only kept when a matching tool-approval-request awaits user confirmation.
    const calls = new Set(
      group.flatMap((m) =>
        m.role === "assistant" && Array.isArray(m.content)
          ? m.content
              .filter((p) => p.type === "tool-call")
              .map((p) => p.toolCallId)
          : [],
      ),
    );
    const approvalRequestCallIds = new Set(
      group.flatMap((m) =>
        m.role === "assistant" && Array.isArray(m.content)
          ? m.content
              .filter((p) => p.type === "tool-approval-request")
              .map((p) => p.toolCallId)
          : [],
      ),
    );
    const approvalRequestIds = new Set(
      group.flatMap((m) =>
        m.role === "assistant" && Array.isArray(m.content)
          ? m.content
              .filter((p) => p.type === "tool-approval-request")
              .map((p) => p.approvalId)
          : [],
      ),
    );
    const results = new Set(
      group.flatMap((m) =>
        m.role === "tool"
          ? m.content
              .filter((p) => p.type === "tool-result")
              .map((p) => p.toolCallId)
          : [],
      ),
    );
    const approvalResponseIds = new Set(
      group.flatMap((m) =>
        m.role === "tool"
          ? m.content
              .filter((p) => p.type === "tool-approval-response")
              .map((p) => p.approvalId)
          : [],
      ),
    );
    if (
      [...calls].some(
        (id) => !results.has(id) && !approvalRequestCallIds.has(id),
      ) ||
      [...results].some((id) => !calls.has(id)) ||
      [...approvalRequestCallIds].some((id) => !calls.has(id)) ||
      [...approvalResponseIds].some((id) => !approvalRequestIds.has(id))
    )
      continue;
    if (
      JSON.stringify([...group, ...selected]).length >
      MAX_AGENT_STATE_CHARACTERS
    )
      break;
    selected.unshift(...group);
  }
  return selected.length && !isPlainAssistantReplay(selected)
    ? selected
    : undefined;
}
