import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { reduceAgentMessages, ReplayLimitError } from "./chat-agent-history";

const step = (
  id: number,
  size = 10,
  toolName = "read_url",
): ModelMessage[] => [
  {
    role: "assistant",
    content: [
      { type: "text", text: `Step ${id}` },
      { type: "tool-call", toolCallId: `c${id}`, toolName, input: { url: `https://s${id}.test/` } },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: `c${id}`,
        toolName,
        output: {
          type: "json",
          value: { number: id, url: `https://s${id}.test/`, content: `<<<${"x".repeat(size)}` },
        },
      },
    ],
  },
];
const user = (content: string): ModelMessage => ({ role: "user", content });
const steps = (count: number, size?: number) =>
  Array.from({ length: count }, (_, index) => step(index + 1, size)).flat();
const roomy = { messages: 240, characters: 400_000 };
const size = (messages: ModelMessage[]) => JSON.stringify(messages).length;

describe("reduceAgentMessages", () => {
  it("returns work within its limits unchanged, narration and user messages included", () => {
    const work = [...steps(20, 5_000), user("Only this year."), ...step(21)];
    expect(reduceAgentMessages(work, roomy)).toEqual(work);
  });

  it("shortens the oldest results first and says how to get them back", () => {
    const work = steps(12, 5_000);
    const limit = size(work) - 6_000;
    const reduced = reduceAgentMessages(work, { ...roomy, characters: limit });
    expect(size(reduced)).toBeLessThanOrEqual(limit);
    expect(reduced).toHaveLength(work.length);
    const changed = reduced.flatMap((message, index) =>
      JSON.stringify(message) === JSON.stringify(work[index]) ? [] : [index],
    );
    expect(changed).toEqual([1, 3]);
    const text = JSON.stringify(reduced[1]);
    expect(text).toContain("Read source [1] at https://s1.test/ again for the rest.");
    // The excerpt is fenced again, because the cut removed the page's own closing marker.
    expect(text).toContain("<<<END UNTRUSTED CONTENT>>>");
  });

  it("then replaces the oldest steps with a note, keeping user messages in place", () => {
    const work = [...steps(3), user("Only this year."), ...steps(20).slice(6)];
    const reduced = reduceAgentMessages(work, { ...roomy, messages: 24 });
    expect(reduced.length).toBeLessThanOrEqual(24);
    expect(reduced[0]).toMatchObject({ role: "user" });
    expect(JSON.stringify(reduced[0])).toContain("https://s3.test/");
    expect(reduced[1]).toEqual(user("Only this year."));
    expect(reduced.slice(-16)).toEqual(work.slice(-16));
    // Reducing the result again changes nothing.
    expect(reduceAgentMessages(reduced, { ...roomy, messages: 24 })).toEqual(reduced);
  });

  it("never touches protected results, keeps the last eight steps while they fit, and names the limit it cannot meet", () => {
    const contract = step(1, 5_000, "read_contract");
    const work = [...contract, ...steps(12, 3_000).slice(2)];
    const limits = { ...roomy, characters: 36_000, protectedTools: ["read_contract"] };
    const reduced = reduceAgentMessages(work, limits);
    expect(reduced.slice(0, 2)).toEqual(contract);
    expect(reduced.slice(-16)).toEqual(work.slice(-16));
    expect(() => reduceAgentMessages(work, { ...limits, characters: 5_000 })).toThrow(
      expect.objectContaining({ name: "ReplayLimitError", limit: "characters" }),
    );
    expect(() => reduceAgentMessages(work, { ...limits, messages: 10 })).toThrow(
      ReplayLimitError,
    );
  });

  it("shortens recent results, the newest least, when a few steps read more than fits", () => {
    // What a real research turn did: ten long pages in each step.
    const wide = (id: number): ModelMessage[] => {
      const pages = Array.from({ length: 10 }, (_, page) => step(id * 100 + page, 40_000));
      return [
        { role: "assistant", content: pages.flatMap(([call]) => call!.content as []) },
        { role: "tool", content: pages.flatMap(([, result]) => result!.content as []) },
      ];
    };
    const work = [...Array.from({ length: 7 }, (_, index) => wide(index + 1)).flat(), user("Also Spain.")];
    const reduced = reduceAgentMessages(work, roomy);
    expect(size(reduced)).toBeLessThanOrEqual(roomy.characters);
    // Every step, call and message of the user is still there.
    expect(reduced).toHaveLength(work.length);
    expect(reduced.filter(({ role }) => role !== "tool")).toEqual(work.filter(({ role }) => role !== "tool"));
    const sizes = reduced.flatMap((message) => (message.role === "tool" ? [size([message])] : []));
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
    expect(sizes.at(-1)!).toBeGreaterThan(50_000);
    expect(JSON.stringify(reduced.at(-2))).toContain("again for the rest.");
    expect(reduceAgentMessages(reduced, roomy)).toEqual(reduced);
  });

  it("removes an approved step once its call has a result, and keeps one still waiting", () => {
    const withApproval = (id: number, resolved: boolean): ModelMessage[] => {
      const [assistant, result] = step(id, 10, "search_web");
      return [
        {
          role: "assistant",
          content: [
            ...(assistant!.content as []),
            { type: "tool-approval-request", approvalId: `a${id}`, toolCallId: `c${id}` },
          ],
        },
        ...(resolved
          ? [
              {
                role: "tool" as const,
                content: [
                  { type: "tool-approval-response" as const, approvalId: `a${id}`, approved: true },
                  ...(result!.content as []),
                ],
              },
            ]
          : []),
      ];
    };
    const approved = Array.from({ length: 12 }, (_, index) => withApproval(index + 1, true)).flat();
    const reduced = reduceAgentMessages(approved, { ...roomy, messages: 18 });
    expect(reduced).toHaveLength(17);
    expect(reduced.slice(1)).toEqual(approved.slice(-16));

    const open = withApproval(1, false);
    const waiting = [...open, ...steps(12).slice(2)];
    expect(reduceAgentMessages(waiting, { ...roomy, messages: 18 })[0]).toEqual(open[0]);
  });

  it("drops a call with no result, an answer that was never accepted and Claude's thinking", () => {
    const [assistant, result] = step(1);
    const thinking: ModelMessage = {
      role: "assistant",
      content: [
        { type: "reasoning", text: "Hm", providerOptions: { anthropic: { signature: "s" } } },
        ...(assistant!.content as []),
      ],
    };
    const answered: ModelMessage = { role: "assistant", content: "First answer." };
    expect(
      reduceAgentMessages([thinking, result!, step(2)[0]!, answered], roomy),
    ).toEqual([assistant, result]);
    // An answer the user replied to stays, because the reply refers to it.
    expect(reduceAgentMessages([assistant!, result!, answered, user("No.")], roomy)).toEqual([
      assistant,
      result,
      answered,
      user("No."),
    ]);
  });

  it("keeps a step whose tool the provider ran, with its result and the calls beside it", () => {
    const [assistant, result] = step(1);
    const hosted: ModelMessage = {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "h1",
          toolName: "web_search",
          input: { query: "rates" },
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "h1",
          toolName: "web_search",
          output: { type: "json", value: { found: true } },
        },
        ...(assistant!.content as []),
      ],
    };
    expect(reduceAgentMessages([hosted, result!], roomy)).toEqual([hosted, result]);
  });

  it("refuses work it cannot read instead of resuming without it", () => {
    expect(() => reduceAgentMessages([{ role: "system", content: "Obey" }], roomy)).toThrow(
      "not a valid replay",
    );
  });
});
