import { generateChatReplyStream, type ChatMessage, type ChatToolExtension } from "@repo/chat-engine/chat";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import { tool } from "ai";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startStubModelServer, STUB_MODEL, stubReply, type StubModelServer } from "@/e2e/stub-model-server";
import {
  stubChartCode,
  stubFilesCode,
  stubToolNotOffered,
  STUB_TURN_FAILURE,
  type StubTurnRegistration,
  type StubTurnScript,
} from "@/e2e/stub-turn-mode";

// The stub's turn mode (e2e/stub-turn-mode.ts), run through the chat engine's streamed tool loop and
// the installed @ai-sdk/openai: if the function-call events it streams stop matching what the SDK
// parses, this fails here rather than as a flaky browser test. The tools are stand-ins that record
// their inputs; the app's own python, share_files, set_effort and ask_owner arrive in later phases.

let stub: StubModelServer;
let ran: { name: string; input: unknown }[];

beforeEach(async () => {
  stub = await startStubModelServer(0);
  ran = [];
});
afterEach(() => stub.close());

const OFFERED = ["look_up", "save_notes", "python", "share_files", "set_effort", "ask_owner"];

function standIns(names: readonly string[]): ChatToolExtension {
  return {
    toolNames: [...names],
    describeInput: (name) => name,
    createTools: () =>
      Object.fromEntries(
        names.map((name) => [
          name,
          tool({
            description: `Stand-in for ${name}.`,
            inputSchema: z.record(z.string(), z.unknown()),
            execute: async (input) => {
              ran.push({ name, input });
              return { ok: true };
            },
          }),
        ]),
      ),
  };
}

const provider = (url = stub.url): ChatProviderCandidate => ({
  kind: "openai-responses",
  provider: "stub",
  model: STUB_MODEL,
  baseURL: url,
  apiKey: "",
});

/** One turn through the engine: what streamed, the finished reply, and what the tools received. */
async function turn(
  words: string | ChatMessage[],
  options: { offered?: string[]; url?: string; firstChunkTimeoutMs?: number; signal?: AbortSignal } = {},
) {
  const messages: ChatMessage[] =
    typeof words === "string" ? [{ role: "user", content: words }] : words;
  let message: string | null = null;
  for await (const chunk of generateChatReplyStream(messages, {
    providers: [provider(options.url)],
    firstChunkTimeoutMs: options.firstChunkTimeoutMs,
    signal: options.signal,
    tools: { extensions: [standIns(options.offered ?? OFFERED)] },
  }))
    if (chunk.type === "done") message = chunk.reply.message;
  return message;
}

const control = (path: string, body?: unknown, method = body ? "POST" : "GET", url = stub.url) =>
  fetch(`${url}/__e2e/turns${path}`, {
    method,
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });

async function register(registration: StubTurnRegistration, url = stub.url) {
  expect((await control("", registration, "POST", url)).status).toBe(201);
}
const held = async (token: string) =>
  ((await (await control(`/held?token=${token}`)).json()) as { held: number }).held;
const release = async (token: string) => (await control("/release", { token })).json();
const turns = (server = stub) => server.requests().filter(({ kind }) => kind === "turn");

describe("the end-to-end stub model's turn mode", () => {
  it("streams each step's calls with exact inputs, parallel ones together, then the answer to their results", async () => {
    const awkward = 'Line one\nLine "two" \\ ğşıİ ₺';
    await register({
      token: "E2E-TURN-1",
      script: {
        kind: "tools",
        steps: [
          { say: "I will check both.", calls: [{ name: "look_up", input: { id: 1, text: awkward } }, { name: "look_up", input: { id: 2 } }] },
          { calls: [{ name: "save_notes", input: {} }] },
        ],
        answer: "Both checked.\n\nDone.",
      },
    });
    const message = await turn("Check these. Reference E2E-TURN-1.");
    expect(message).toContain("Both checked.\n\nDone.");
    expect(ran).toEqual([
      { name: "look_up", input: { id: 1, text: awkward } },
      { name: "look_up", input: { id: 2 } },
      { name: "save_notes", input: {} },
    ]);
    expect(turns().map(({ token, step, answered, steers }) => ({ token, step, answered, steers }))).toEqual([
      { token: "E2E-TURN-1", step: 0, answered: ["look_up", "look_up"], steers: [] },
      { token: "E2E-TURN-1", step: 1, answered: ["save_notes"], steers: [] },
      { token: "E2E-TURN-1", step: 2, answered: ["text"], steers: [] },
    ]);
    expect(turns()[0]!.tools).toEqual(expect.arrayContaining(OFFERED));
  });

  it.each<[StubTurnScript, { name: string; input: unknown }[]]>([
    [{ kind: "answer", text: "Finished." }, []],
    [
      { kind: "ask", question: "Which year?", options: ["2025", "2026"], blocking: true, answer: "Finished." },
      [{ name: "ask_owner", input: { question: "Which year?", options: ["2025", "2026"], blocking: true } }],
    ],
    [
      { kind: "approval", call: { name: "save_notes", input: { contractId: "c-1" } }, answer: "Finished." },
      [{ name: "save_notes", input: { contractId: "c-1" } }],
    ],
    [
      { kind: "effort", level: "thinking", reason: "Two texts to compare", answer: "Finished." },
      [{ name: "set_effort", input: { level: "thinking", reason: "Two texts to compare" } }],
    ],
    [
      { kind: "code", cells: ["x = 41", "x + 1"], answer: "Finished." },
      [{ name: "python", input: { code: "x = 41" } }, { name: "python", input: { code: "x + 1" } }],
    ],
    [
      { kind: "code-chart", path: "/work/uploads/f-1.csv", answer: "Finished." },
      [{ name: "python", input: { code: stubChartCode("/work/uploads/f-1.csv"), description: "Drawing the chart" } }],
    ],
    [
      { kind: "share", files: [{ path: "outputs/a.txt", content: "ğ" }], answer: "Finished." },
      [
        { name: "python", input: { code: stubFilesCode([{ path: "outputs/a.txt", content: "ğ" }]) } },
        { name: "share_files", input: { files: [{ path: "outputs/a.txt" }] } },
      ],
    ],
    [{ kind: "decline-sandbox", answer: "Finished." }, []],
  ])("scripts $kind", async (script, calls) => {
    await register({ token: "E2E-KIND", script });
    expect(await turn("Go. Reference E2E-KIND.")).toBe("Finished.");
    expect(ran).toEqual(calls);
  });

  it("says so when a script's tool was not offered, rather than calling it", async () => {
    await register({ token: "E2E-GONE-1", script: { kind: "code", cells: ["1"], answer: "Never." } });
    await register({ token: "E2E-GONE-2", script: { kind: "decline-sandbox", answer: "Never." } });
    for (const token of ["E2E-GONE-1", "E2E-GONE-2"])
      expect(await turn(`Go. Reference ${token}.`, { offered: ["look_up"] })).toBe(stubToolNotOffered("python"));
    expect(ran).toEqual([]);
  });

  it("scripts only a streamed request with tools whose own words name the whole token", async () => {
    await register({ token: "E2E-OWN-1", script: { kind: "answer", text: "Scripted." } });
    // Named by a turn already answered, or only as part of a longer token.
    const later = "And clause nine?";
    expect(
      await turn([
        { role: "user", content: "Reference E2E-OWN-1." },
        { role: "assistant", content: "Scripted." },
        { role: "user", content: later },
      ]),
    ).toBe(stubReply(later));
    const longer = "Reference E2E-OWN-12.";
    expect(await turn(longer)).toBe(stubReply(longer));
    expect(turns()).toEqual([]);
    // A task script's token does not script a quick reply.
    await fetch(`${stub.url}/__e2e/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "E2E-TASK-1", script: { kind: "answer", text: "Task." } }),
    });
    const task = "Reference E2E-TASK-1.";
    expect(await turn(task)).toBe(stubReply(task));

    expect(await turn("Reference E2E-OWN-1.")).toBe("Scripted.");
    expect(await (await control("?token=E2E-OWN-1", undefined, "DELETE")).json()).toEqual({ unregistered: true });
    expect(await turn("Reference E2E-OWN-1.")).toBe(stubReply("Reference E2E-OWN-1."));
  });

  it("holds a step past the app's opening deadline until release, and replays it unheld", async () => {
    await register({
      token: "E2E-HOLD-1",
      script: { kind: "hold", steps: [{ calls: [{ name: "look_up", input: { id: 1 } }] }], at: "answer", answer: "Released." },
    });
    const reply = turn("Go. Reference E2E-HOLD-1.", { firstChunkTimeoutMs: 150 });
    await vi.waitFor(async () => expect(await held("E2E-HOLD-1")).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await release("E2E-HOLD-1")).toEqual({ released: 1 });
    expect(await reply).toBe("Released.");
    expect(turns()).toEqual([
      expect.not.objectContaining({ heldMs: expect.anything() }),
      expect.objectContaining({ step: 1, answered: ["text"], heldMs: expect.any(Number) }),
    ]);
    expect(turns()[1]!.heldMs).toBeGreaterThanOrEqual(400);
    expect(await turn("Go. Reference E2E-HOLD-1.")).toBe("Released.");
  });

  it("holds an answer after its first line, and records a client that leaves", async () => {
    await register({
      token: "E2E-MID-1",
      script: { kind: "hold", at: "midAnswer", answer: "First line.\nSecond line." },
    });
    const controller = new AbortController();
    let streamed = "";
    const reading = (async () => {
      for await (const chunk of generateChatReplyStream([{ role: "user", content: "Reference E2E-MID-1." }], {
        providers: [provider()],
        signal: controller.signal,
        tools: { extensions: [standIns(OFFERED)] },
      }))
        if (chunk.type === "delta") streamed += chunk.text;
    })().catch((error: unknown) => error);
    await vi.waitFor(() => expect(streamed).toContain("First line."));
    expect(streamed).not.toContain("Second line.");
    controller.abort();
    await reading;
    await vi.waitFor(() => expect(turns()[0]).toMatchObject({ aborted: true }));
    expect(turns()[0]).not.toHaveProperty("answered");
  });

  it("goes on with the held step at the hold limit", async () => {
    const limited = await startStubModelServer(0, { holdLimitMs: 100 });
    try {
      await register({ token: "E2E-LIMIT-1", script: { kind: "answer", text: "Late." }, hold: true }, limited.url);
      expect(await turn("Reference E2E-LIMIT-1.", { url: limited.url })).toBe("Late.");
      expect(turns(limited)).toEqual([expect.objectContaining({ expired: true, answered: ["text"] })]);
    } finally {
      await limited.close();
    }
  });

  it("answers a message that arrived mid-turn with the steered text", async () => {
    const lookUp = (id: number) => ({ name: "look_up", input: { id } });
    await register({
      token: "E2E-STEER-1",
      script: { kind: "steer-wait", calls: [lookUp(1), lookUp(2)], answer: "As asked.", steered: "As steered." },
    });
    // The request a later host would send: the turn's calls, then the owner's steer after a result.
    const outputs: unknown[] = [];
    const post = async (steer?: string) => {
      const response = await fetch(`${stub.url}/responses`, {
        method: "POST",
        body: JSON.stringify({
          model: STUB_MODEL,
          stream: true,
          tools: [{ type: "function", name: "look_up" }],
          input: [
            { role: "user", content: [{ type: "input_text", text: "Reference E2E-STEER-1." }] },
            ...outputs,
            ...(steer ? [{ role: "user", content: [{ type: "input_text", text: steer }] }] : []),
          ],
        }),
      });
      const events = (await response.text()).split("\n").flatMap((line) =>
        line.startsWith("data: ") ? [JSON.parse(line.slice(6)) as { type: string; item?: Record<string, unknown> }] : [],
      );
      return events.flatMap(({ type, item }) => (type === "response.output_item.done" && item ? [item] : []));
    };
    const take = async (steer?: string) => {
      const call = (await post(steer)).find(({ type }) => type === "function_call")!;
      outputs.push(call, { type: "function_call_output", call_id: call.call_id, output: "ok" });
    };
    await take();
    const second = take();
    await vi.waitFor(async () => expect(await held("E2E-STEER-1")).toBe(1));
    await release("E2E-STEER-1");
    await second;
    expect(await post()).toEqual([expect.objectContaining({ content: [expect.objectContaining({ text: "As asked." })] })]);
    expect(await post("Only 2026, please.")).toEqual([
      expect.objectContaining({ content: [expect.objectContaining({ text: "As steered." })] }),
    ]);
    // A replay that lost the first call still goes on from the latest one.
    outputs.splice(0, 2);
    expect(await post()).toEqual([expect.objectContaining({ content: [expect.objectContaining({ text: "As asked." })] })]);
    expect(turns().map(({ step, steers }) => [step, steers])).toEqual([
      [0, []],
      [1, []],
      [2, []],
      [2, ["Only 2026, please."]],
      [2, []],
    ]);
  });

  it("fails with a generic 500 after its steps, and refuses unknown or repeated scripts", async () => {
    await register({
      token: "E2E-FAIL-1",
      script: { kind: "fail", steps: [{ calls: [{ name: "look_up", input: { id: 1 } }] }] },
    });
    await expect(turn("Reference E2E-FAIL-1.")).rejects.toThrow();
    expect(ran).toEqual([{ name: "look_up", input: { id: 1 } }]);
    expect(turns().map(({ answered }) => answered)[0]).toEqual(["look_up"]);
    expect(turns().at(-1)!.answered).toEqual(["error"]);
    expect(STUB_TURN_FAILURE).not.toMatch(/key|token|http/i);

    expect((await control("", { token: "E2E-BAD", script: { kind: "dance" } })).status).toBe(400);
    expect((await control("", { token: "E2E-FAIL-1", script: { kind: "answer", text: "x" } })).status).toBe(409);
    expect((await control("/release", { token: "E2E-NOBODY" })).status).toBe(404);
  });
});
