import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@/lib/chat";
import {
  MAX_CHAT_MESSAGES,
  MAX_CHAT_REQUEST_BODY_BYTES,
  boundCanonicalChatHistory,
  boundTemporaryChatHistory,
} from "./chat-history-bounds";

/** The original quadratic loop: the linear one must keep exactly these messages. */
function referenceBound(messages: readonly ChatMessage[]): ChatMessage[] {
  const latest = messages.at(-1)!;
  const result = [
    ...boundCanonicalChatHistory(
      messages.slice(-MAX_CHAT_MESSAGES, -1),
      latest.content.length,
    ),
    latest,
  ];
  const encoder = new TextEncoder();
  while (
    result.length > 1 &&
    encoder.encode(JSON.stringify({ messages: result })).byteLength >
      MAX_CHAT_REQUEST_BODY_BYTES - 2048
  )
    result.shift();
  return result;
}

function turn(index: number, content: string): ChatMessage {
  return { role: index % 2 ? "assistant" : "user", content };
}

describe("boundTemporaryChatHistory", () => {
  it("counts multi-byte text, escapes and lone surrogates as the whole payload does", () => {
    const samples = ["a", "é", "€", "😀", '"\\\n', "\ud800", " "];
    for (let seed = 0; seed < samples.length; seed += 1) {
      const messages = Array.from({ length: 29 }, (_, index) =>
        turn(
          index,
          samples[(seed + index) % samples.length]!.repeat(1_000 + index * 37),
        ),
      );
      expect(boundTemporaryChatHistory(messages)).toEqual(
        referenceBound(messages),
      );
    }
  });

  it("drops the oldest message exactly when the payload passes the byte budget", () => {
    // Fourteen 3-byte messages put the payload near the budget; sweep the
    // first one's length across the boundary so both sides are checked.
    const latest = turn(0, "Latest question");
    const tail = Array.from({ length: 13 }, (_, index) =>
      turn(index + 2, "€".repeat(3_000)),
    );
    const results = new Set<number>();
    for (let length = 3_600; length <= 4_000; length += 1) {
      const messages = [turn(1, "€".repeat(length)), ...tail, latest];
      const bounded = boundTemporaryChatHistory(messages);
      expect(bounded).toEqual(referenceBound(messages));
      results.add(bounded.length);
    }
    expect(results).toEqual(new Set([15, 14]));
  });

  it("keeps only the latest message when it alone exceeds the budget", () => {
    const latest = turn(0, "x".repeat(MAX_CHAT_REQUEST_BODY_BYTES));
    expect(boundTemporaryChatHistory([turn(1, "earlier"), latest])).toEqual([
      latest,
    ]);
  });
});
