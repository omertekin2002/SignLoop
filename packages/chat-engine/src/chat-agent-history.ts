import { modelMessageSchema, type ModelMessage } from "ai";
import { z } from "zod";
import {
  isPlainAssistantReplay,
  MAX_AGENT_STATE_CHARACTERS,
} from "./chat-history-shared";
import { fenceUntrusted } from "./untrusted";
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
const anyHistorySchema = z.array(modelMessageSchema);
const historySchema = anyHistorySchema.max(MAX_REPLAY_MESSAGES);

/**
 * AI SDK 7's Zod `toolApprovalRequestSchema` omits `signature` and `isAutomatic` even though
 * `toResponseMessages` emits them and `validateApprovedToolApprovals` requires `signature` when
 * `experimental_toolApprovalSecret` is enabled. Preserve those validated fields when parsing.
 */
function parseAndPreserveApprovalFields(
  value: unknown,
  /** A turn's own record: any length, and it may hold messages the user added while it ran. */
  fullTurn = false,
): ModelMessage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed = (fullTurn ? anyHistorySchema : historySchema).safeParse(value);
  if (
    !parsed.success ||
    parsed.data.some(
      (message) =>
        message.role !== "assistant" &&
        message.role !== "tool" &&
        !(fullTurn && message.role === "user"),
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

/** Calls with a result. A tool the provider ran keeps its result inside the assistant message. */
function answeredCalls(
  group: readonly ModelMessage[],
  providerResults: boolean,
): Set<string> {
  return new Set(
    group.flatMap((message) =>
      Array.isArray(message.content) &&
      (message.role === "tool" ||
        (providerResults && message.role === "assistant"))
        ? message.content.flatMap((part) =>
            part.type === "tool-result" ? [part.toolCallId] : [],
          )
        : [],
    ),
  );
}

function isPairedGroup(
  group: readonly ModelMessage[],
  /** Unset for the compacted replay, which leaves out steps with tools the provider ran. */
  providerResults = false,
): boolean {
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
  const results = answeredCalls(group, providerResults);
  const approvalResponseIds = new Set(
    group.flatMap((m) =>
      m.role === "tool"
        ? m.content
            .filter((p) => p.type === "tool-approval-response")
            .map((p) => p.approvalId)
        : [],
    ),
  );
  return !(
    [...calls].some(
      (id) => !results.has(id) && !approvalRequestCallIds.has(id),
    ) ||
    [...results].some((id) => !calls.has(id)) ||
    [...approvalRequestCallIds].some((id) => !calls.has(id)) ||
    [...approvalResponseIds].some((id) => !approvalRequestIds.has(id))
  );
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
    if (!isPairedGroup(group)) continue;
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

/** How much of its own earlier work a resumed turn replays; see reduceAgentMessages. */
export type ReplayLimits = {
  messages: number;
  /** Serialized size of the replay. */
  characters: number;
  /** Tools whose results are never shortened, such as those that read a contract. */
  protectedTools?: readonly string[];
};

/** What must be kept of a turn's own work is larger than its replay limits. */
export class ReplayLimitError extends Error {
  constructor(readonly limit: "messages" | "characters") {
    super(`The turn's saved work exceeds its replay limit (${limit})`);
    this.name = "ReplayLimitError";
  }
}

const KEPT_REPLAY_STEPS = 8;
const SHORTENED_RESULT_CHARACTERS = 400;
const SHORTEN_RESULTS_OVER = 1_000;
/** What a long result of the last eight steps keeps when they alone are too large, tried in turn: a
 * model can open a dozen pages in one step. */
const RECENT_RESULT_CHARACTERS = [24_000, 12_000, 6_000, 3_000, 1_000, SHORTENED_RESULT_CHARACTERS];

type ReplayGroup = {
  messages: ModelMessage[];
  /** A step with tool calls. Text the user added and answers without calls are always kept. */
  step: boolean;
  removed?: boolean;
};

function resultText(output: { type: string; value?: unknown }): string {
  return typeof output.value === "string"
    ? output.value
    : JSON.stringify(output.value ?? output);
}

function shortenResult(
  output: { type: string; value?: unknown },
  kept = SHORTENED_RESULT_CHARACTERS,
) {
  const text = resultText(output);
  const value = isRecord(output.value) ? output.value : {};
  const again =
    typeof value.number === "number" && typeof value.url === "string"
      ? `Read source [${value.number}] at ${value.url} again for the rest.`
      : "Call the tool again with the same input for the rest.";
  const removed = text.length - kept;
  return {
    type: "text" as const,
    // The cut can remove the closing marker of fenced page text, so fence the excerpt itself.
    value: `${fenceUntrusted(text.slice(0, kept))}\n[Shortened to fit: ${removed} characters removed. ${again}]`,
  };
}

function removedStepsNote(groups: readonly ReplayGroup[]): ModelMessage {
  const lines = groups.flatMap((group) =>
    group.messages.flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.content)
        ? message.content.flatMap((part) =>
            part.type === "tool-call"
              ? [`${part.toolName} ${JSON.stringify(part.input)}`.slice(0, 200)]
              : [],
          )
        : [],
    ),
  );
  return {
    role: "user",
    content: `[Note from the application, not the user: earlier steps of this turn were removed to fit. Call a tool again with the same input if you need its result.]\n${fenceUntrusted(lines.join("\n"))}`,
  };
}

/**
 * The replay of a turn's own work when it resumes: every message in order with full tool results,
 * including messages the user added while it ran. Only a turn over its limits loses anything, and
 * the oldest work goes first: long results are shortened, then whole steps become a note. If the last
 * eight steps are too large by themselves, their long results are shortened too, step by step and the
 * newest last. The calls of those steps, results of protected tools, open approvals and the user's
 * messages are always kept; ReplayLimitError is thrown when those alone do not fit.
 */
export function reduceAgentMessages(
  value: unknown,
  limits: ReplayLimits,
): ModelMessage[] {
  const parsed = parseAndPreserveApprovalFields(value, true);
  if (!parsed) throw new Error("The turn's saved work is not a valid replay");
  const groups: ReplayGroup[] = [];
  for (const message of parsed) {
    if (message.role === "tool") {
      // Results before any step have no call to answer.
      if (groups.at(-1)?.step) groups.at(-1)!.messages.push(message);
      continue;
    }
    if (message.role !== "assistant" || typeof message.content === "string") {
      groups.push({ messages: [message], step: false });
      continue;
    }
    const content = message.content.filter((part) => !isClaudeThinking(part));
    const step = content.some((part) => part.type === "tool-call");
    if (step) groups.push({ messages: [{ ...message, content }], step });
    else {
      // Without a call, reasoning would replay as an unpaired assistant turn.
      const text = content.filter((part) => part.type === "text");
      if (text.length)
        groups.push({ messages: [{ ...message, content: text }], step });
    }
  }
  const kept = groups.filter(
    (group) => !group.step || isPairedGroup(group.messages, true),
  );
  // A trailing answer was never accepted, and a model cannot continue from its own answer.
  while (kept.length && !kept.at(-1)!.step) {
    if (kept.at(-1)!.messages[0]!.role === "user") break;
    kept.pop();
  }

  const build = (): ModelMessage[] => {
    const messages: ModelMessage[] = [];
    for (let index = 0; index < kept.length; index += 1) {
      if (!kept[index]!.removed) {
        messages.push(...kept[index]!.messages);
        continue;
      }
      const start = index;
      while (kept[index + 1]?.removed) index += 1;
      messages.push(removedStepsNote(kept.slice(start, index + 1)));
    }
    return messages;
  };
  const size = (messages: readonly ModelMessage[]) =>
    JSON.stringify(messages).length;
  const protectedTools = new Set(limits.protectedTools ?? []);
  const stepGroups = kept.filter((group) => group.step);
  const older = stepGroups.slice(0, -KEPT_REPLAY_STEPS);
  const recent = stepGroups.slice(-KEPT_REPLAY_STEPS);
  const shorten = (
    messages: readonly ModelMessage[],
    over = SHORTEN_RESULTS_OVER,
    keep = SHORTENED_RESULT_CHARACTERS,
  ) =>
    messages.map((message) =>
      message.role === "tool"
        ? {
            ...message,
            content: message.content.map((part) =>
              part.type === "tool-result" &&
              !protectedTools.has(part.toolName) &&
              resultText(part.output).length > over
                ? { ...part, output: shortenResult(part.output, keep) }
                : part,
            ),
          }
        : message,
    );

  let characters = size(build());
  for (const group of older) {
    if (characters <= limits.characters) break;
    const before = size(group.messages);
    group.messages = shorten(group.messages);
    characters -= before - size(group.messages);
  }

  let result = build();
  const fits = () =>
    result.length <= limits.messages && size(result) <= limits.characters;
  for (const group of older) {
    if (fits()) return result;
    const answered = answeredCalls(group.messages, true);
    const keeps = group.messages.some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some(
          (part) =>
            (part.type === "tool-approval-request" &&
              !answered.has(part.toolCallId)) ||
            (part.type === "tool-call" && protectedTools.has(part.toolName)),
        ),
    );
    if (keeps) continue;
    group.removed = true;
    result = build();
  }
  const full = recent.map((group) => group.messages);
  for (const keep of RECENT_RESULT_CHARACTERS)
    for (const [index, group] of recent.entries()) {
      if (result.length > limits.messages || fits()) break;
      // The text added in place of the rest must not make a result longer.
      group.messages = shorten(full[index]!, keep + 600, keep);
      result = build();
    }
  if (!fits())
    throw new ReplayLimitError(
      result.length > limits.messages ? "messages" : "characters",
    );
  return result;
}
