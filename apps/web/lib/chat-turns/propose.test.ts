import type { ModelMessage } from "ai";
import { expect, it, vi } from "vitest";
vi.mock("@/lib/server-db", () => ({}));
import { proposeCalls, resolveCalls, waitingCalls } from "./propose";

const call = (id: string, toolName: string, input: unknown = {}) => ({ type: "tool-call" as const, toolCallId: id, toolName, input });
const request = (id: string) => ({ type: "tool-approval-request" as const, approvalId: `ask-${id}`, toolCallId: id, signature: "s" });
const result = (id: string, toolName: string, value: unknown) => ({
  type: "tool-result" as const, toolCallId: id, toolName, output: { type: "json" as const, value: value as never },
});
const step: ModelMessage[] = [
  { role: "user", content: "Added" },
  { role: "assistant", content: [{ type: "text", text: "Saving." }, call("a", "save_notes", { n: 1 }), call("b", "search_web", { query: "x" }), call("c", "read_file"), request("a"), request("b")] } as ModelMessage,
  { role: "tool", content: [result("c", "read_file", "text")] },
];

it("finds the calls that wait, with the input the engine signed", () => {
  expect(waitingCalls(step)).toEqual([
    { callId: "a", approvalId: "ask-a", tool: "save_notes", input: { n: 1 } },
    { callId: "b", approvalId: "ask-b", tool: "search_web", input: { query: "x" } },
  ]);
});

it("gives each answered call one result beside its siblings', and leaves the others open", () => {
  const [, assistant, tool] = resolveCalls(step, new Map([["a", { status: "saved" }]]));
  expect(assistant!.content).toEqual([
    { type: "text", text: "Saving." }, call("a", "save_notes", { n: 1 }), call("b", "search_web", { query: "x" }), call("c", "read_file"), request("b"),
  ]);
  expect(tool).toEqual({ role: "tool", content: [result("c", "read_file", "text"), result("a", "save_notes", { status: "saved" })] });
  // Once answered, a call is not answered twice.
  const again = resolveCalls([assistant!, tool!], new Map([["a", { status: "other" }]]));
  expect(again[1]!.content).toHaveLength(2);
});

it("answers a step whose calls all waited, and a question in place of its placeholder", () => {
  const alone: ModelMessage[] = [{ role: "assistant", content: [call("a", "save_notes"), request("a")] } as ModelMessage];
  expect(resolveCalls(alone, new Map([["a", 1]]))).toEqual([
    { role: "assistant", content: [call("a", "save_notes")] },
    { role: "tool", content: [result("a", "save_notes", 1)] },
  ]);
  const asked: ModelMessage[] = [
    { role: "assistant", content: [call("q", "ask_owner")] },
    { role: "tool", content: [result("q", "ask_owner", { waiting: true })] },
  ];
  expect(resolveCalls(asked, new Map([["q", { answer: "Yes" }]]))[1]).toEqual({
    role: "tool", content: [result("q", "ask_owner", { answer: "Yes" })],
  });
});

const outbound = (tool: string, input: Record<string, unknown>) =>
  proposeCalls("owner", [{ callId: "c", approvalId: "p", tool, input }], { hasPrivate: false, wasDeclined: () => false });

it("names the host an address really leads to", async () => {
  const [plain] = await outbound("http_get", { url: "https://law.example:8443/a?q=1" });
  expect(plain).toMatchObject({ proposal: { card: { destination: "law.example:8443", text: "https://law.example:8443/a?q=1" } } });
  const [lookalike] = await outbound("read_url", { url: "https://gооgle.com/" });
  expect(lookalike).toMatchObject({ proposal: { card: { destination: expect.stringMatching(/^xn--/) } } });
});

it.each(["https://google.com@evil.example/", "https://user:pass@evil.example/", "ftp://a.example/", "javascript:alert(1)", "not an address"])(
  "never puts %s to the owner",
  async (url) => {
    expect((await outbound("read_url", { url }))[0]).toHaveProperty("refused");
  },
);

it("asks about eight things at a time, and not again about something declined", async () => {
  const calls = Array.from({ length: 10 }, (_, n) => ({ callId: `c${n}`, approvalId: `p${n}`, tool: "search_web", input: { query: `q${n}` } }));
  const made = await proposeCalls("owner", calls, { hasPrivate: true, wasDeclined: (_tool, input) => (input as { query: string }).query === "q0" });
  expect(made.map((item) => "proposal" in item)).toEqual([false, true, true, true, true, true, true, true, false, false]);
});
