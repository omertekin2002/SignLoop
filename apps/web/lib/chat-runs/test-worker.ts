import { db, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { expect, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import { getChatTurnByTurnId, saveChatFileForUser } from "../server-db";
import { readSources } from "./artifacts";
import { submitCommand } from "./commands";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  getRunSnapshot,
  loadWorkerRun,
  type Owner,
} from "./store";
import { advanceTask } from "./worker";
import type { RunInput, RunRow, RunCommand } from "./types";

// Database integration and browser tests use the same synthetic model and a
// deterministic scheduler. Each call still runs the real worker and reviewer.
const usage = {
  inputTokens: {
    total: 120,
    noCache: 100,
    cacheRead: 20,
    cacheWrite: undefined,
  },
  outputTokens: { total: 30, text: 10, reasoning: 20 },
};
type Call = { name: string; input: unknown };
export type Output = string | readonly Call[];
type Script = (
  step: number,
  run: RunRow,
  prompt: string,
) => Output | Promise<Output>;

export async function task(
  text: string,
  script: Script,
  options: {
    review?: Script;
    accepted?: Owner & { id: string; turnId: string };
    owner?: Owner;
    files?: RunInput["files"];
    document?: string;
    compute?: true;
    calendar?: RunInput["calendar"];
    focusContractId?: string;
    fallback?: boolean;
  } = {},
) {
  const owner = options.accepted ?? options.owner ?? (await taskOwner());
  vi.stubEnv("CHAT_TASK_OWNER_IDS", owner.userId);
  const turnId = options.accepted?.turnId ?? randomUUID();
  const files: RunInput["files"] = [...(options.files ?? [])];
  if (options.document) {
    const data = Buffer.from(options.document);
    const file = await saveChatFileForUser({
      ...owner,
      data,
      file: {
        name: "internal-notes.txt",
        id: randomUUID(),
        mediaType: "text/plain",
        text: options.document,
        size: data.length,
      },
    });
    files.push(file!);
  }
  const input: RunInput = {
    text,
    files,
    budgetMinutes: 30,
    ...(options.compute ? { compute: true } : {}),
    ...(options.calendar ? { calendar: options.calendar } : {}),
    ...(options.focusContractId
      ? { focusContractId: options.focusContractId }
      : {}),
  };
  const result = options.accepted ?? (await acceptRun(owner, turnId, input));
  if (!("id" in result)) throw Error("unexpected replay");
  const { id } = result;
  const register = async () => {
    const dispatch = (await claimDispatches(id))[0]!;
    const worker = { ...dispatch, workflowId: randomUUID() };
    expect(await confirmDispatch(worker)).toBe(true);
    return worker;
  };
  let worker = await register();
  async function load() {
    const run = await loadWorkerRun(worker);
    if (!run) throw new Error("Expected a live run");
    return run;
  }
  const prompts: string[] = [];
  const reviews: string[] = [];
  const tools: string[][] = [];
  const candidate = (primary: boolean): ChatProviderCandidate => ({
    kind: "language-model",
    model: "stub",
    provider: primary ? "failed-primary" : "scripted",
    languageModel: new MockLanguageModelV4({
      doGenerate: async (args) => {
        if (primary) throw Error("PRIVATE-SYNTHETIC-PROVIDER-DETAIL");
        const run = await load();
        const names = args.tools?.map((t) => t.name) ?? [];
        const prompt = JSON.stringify(args.prompt);
        tools.push(names);
        let output: Output;
        if (names.includes("submit_review")) {
          reviews.push(prompt);
          const ids = (await readSources(run))
            .filter((s) => s.status === 200)
            .map((s) => s.id);
          output = options.review
            ? await options.review(reviews.length - 1, run, prompt)
            : [
                {
                  name: "submit_review",
                  input: {
                    items: run.work.requirements.map((r) => ({
                      requirementId: r.id,
                      status: "passed",
                      feedback:
                        "The outcome matches this requested item and its evidence.",
                      sourceIds: ids,
                    })),
                  },
                },
              ];
        } else {
          prompts.push(prompt);
          output = await script(prompts.length - 1, run, prompt);
        }
        return {
          content:
            typeof output === "string"
              ? [{ type: "text", text: output }]
              : output.map((call) => ({
                  type: "tool-call" as const,
                  toolName: call.name,
                  toolCallId: "call-" + randomUUID(),
                  input: JSON.stringify(call.input),
                })),
          finishReason: {
            unified: typeof output === "string" ? "stop" : "tool-calls",
            raw: undefined,
          },
          warnings: [],
          usage,
        };
      },
    }),
  });
  const providers = [
    ...(options.fallback ? [candidate(true)] : []),
    candidate(false),
  ];
  const advance = () => advanceTask(worker, { providers });
  async function advanceMany(n: number) {
    for (let i = 0; i < n; i++)
      expect(await advance()).toEqual({ state: "advance" });
  }
  async function restart() {
    const previous = worker;
    await db().query(
      "UPDATE chat_runs SET recover_at=now(),lease_until=CASE WHEN slot_token IS NULL THEN NULL ELSE now()-interval '1 second' END WHERE id=$1",
      [id],
    );
    worker = await register();
    expect(await advanceTask(previous, { providers })).toEqual({
      state: "done",
    });
  }
  const turn = () => getChatTurnByTurnId(owner.userId, owner.threadId, turnId);
  const snapshot = () => getRunSnapshot(owner.userId, id);
  const command = async (action: RunCommand, expectedVersion?: number) =>
    submitCommand(owner.userId, id, {
      commandId: randomUUID(),
      action,
      expectedVersion: expectedVersion ?? (await load()).version,
    });
  const drain = async (limit = 35) => {
    for (let i = 0; i < limit; i++) {
      const step = await advance();
      if (step.state === "done") return;
      if (step.state === "sleep") {
        const run = await load();
        expect(
          run.status,
          JSON.stringify({
            next: run.work.next,
            message: run.message,
            delay: step.delayMs,
            lease: run.leaseLive,
            wake: run.wakeInMs,
            generation: run.generation,
            status: run.status,
            version: run.version,
          }),
        ).toBe("waiting");
        await db().query(
          "UPDATE chat_runs SET next_wake_at=now() WHERE id=$1",
          [id],
        );
      }
    }
    throw Error("The task did not finish in the expected number of steps.");
  };
  return {
    ...owner,
    id,
    input,
    turnId,
    load,
    turn,
    snapshot,
    advance,
    advanceMany,
    restart,
    drain,
    command,
    prompts,
    reviews,
    tools,
  };
}
