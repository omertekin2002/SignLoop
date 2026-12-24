import type { ModelMessage } from "ai";
import { mergeAgentMessages } from "@repo/chat-engine/chat-prompt";
import { sql } from "@vercel/postgres";
import { digest } from "@/lib/chat-runs/store";

// What each finished step added to the turn, stored once as text in chat_turn_bodies and named by
// digest in the checkpoint. A checkpoint therefore stays small however much the turn has read, and
// writing one never repeats an earlier step's results.

export type StepBody = {
  messages: ModelMessage[];
  /** Raw text this step read, which the answer's figures are checked against. */
  evidence: string[];
  /** Addresses this step was shown, which it may open. */
  shownUrls: string[];
};
export type StoredBody = { digest: string; body: string };

/**
 * Messages without the bytes of pictures the model looked at. A later segment is told that it saw one
 * and can look again: replayed, a few pictures would take the whole room of the turn's own work.
 */
export const withoutPictures = (messages: readonly ModelMessage[]): ModelMessage[] =>
  messages.map((message) =>
    message.role !== "tool"
      ? message
      : {
          ...message,
          content: message.content.map((part) =>
            part.type === "tool-result" && part.output.type === "content"
              ? {
                  ...part,
                  output: {
                    type: "text" as const,
                    value: `${part.output.value.map((item) => (item.type === "text" ? item.text : "")).join("")} You looked at it in an earlier step. Call view_image again to see it.`,
                  },
                }
              : part,
          ),
        },
  );

// A row holds at most 2 MiB. JSON escapes lone surrogates, so any other UTF-16 unit is at most
// three UTF-8 bytes.
const MAX_PART_UNITS = 600_000;

export function encodeStep(step: StepBody): StoredBody[] {
  const text = JSON.stringify(step);
  const parts: StoredBody[] = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + MAX_PART_UNITS, text.length);
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1]!)) end -= 1;
    const body = text.slice(start, end);
    parts.push({ digest: digest(body), body });
    start = end;
  }
  return parts;
}

export function decodeSteps(
  steps: readonly string[][],
  bodies: ReadonlyMap<string, string>,
): StepBody {
  const all: StepBody = { messages: [], evidence: [], shownUrls: [] };
  for (const parts of steps) {
    const text = parts
      .map((part) => {
        const body = bodies.get(part);
        if (body === undefined) throw new Error("A saved step is missing");
        return body;
      })
      .join("");
    const step = JSON.parse(text) as StepBody;
    all.messages = mergeAgentMessages(all.messages, step.messages);
    all.evidence.push(...step.evidence);
    all.shownUrls.push(...step.shownUrls);
  }
  return all;
}

export async function loadSteps(
  runId: string,
  steps: readonly string[][],
): Promise<StepBody> {
  const digests = [...new Set(steps.flat())];
  if (!digests.length) return decodeSteps([], new Map());
  const { rows } = await sql.query<StoredBody>(
    "SELECT digest, body FROM chat_turn_bodies WHERE run_id=$1 AND digest=ANY($2::text[])",
    [runId, digests],
  );
  return decodeSteps(steps, new Map(rows.map((row) => [row.digest, row.body])));
}
