import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import type { ModelMessage } from "ai";
import { toModelMessages } from "@repo/chat-engine/chat-prompt";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  frozenReaderResponse,
  loadFrozenSourceSet,
} from "@/evals/agent/sources";
import {
  appendChatMessagesToThread,
  claimGenerationOperation,
  getChatThreadByIdForUser,
  getInferenceQuota,
  getRecentChatMessagesForThreadForUser,
  saveChatFileForUser,
  updateChatAssistantMessageForUser,
} from "../server-db";
import { ESCALATED_RUN_NOTE } from "./decide";
import {
  ESCALATION_TOOLS,
  REPLAYED_READ_NOTICE,
  escalateTurn,
  stripReplayedSources,
} from "./escalation";
import { ESCALATION_CONTRACT, TASK_WORKER_CONTRACT } from "./runtime-fence";
import { acceptRun, inputDigest, type Owner } from "./store";
import { task } from "./test-worker";
import type { RunWork } from "./types";

const sources = loadFrozenSourceSet("scheduling-vendors");
const PAGE = sources.pages.find((page) => page.id === "slotwise")!;
const QUESTION = `What does ${PAGE.url} say Slotwise costs per user each month? Cite the page.`;
const ANSWER = "Slotwise costs $8 per user per month on monthly billing [1].";
const INTERIM = "I read the pricing page and was still checking the plans.";

/** What the quick reply stored: a search, a short read and a long read (which storage clips),
 * with the source numbers the engine gave its reads. */
function replySteps(): ModelMessage[] {
  const call = (toolCallId: string, toolName: string, input: unknown) => ({
    type: "tool-call" as const,
    toolCallId,
    toolName,
    input,
  });
  const result = (toolCallId: string, toolName: string, value: unknown) => ({
    type: "tool-result" as const,
    toolCallId,
    toolName,
    output: { type: "json" as const, value: value as never },
  });
  return [
    {
      role: "assistant",
      content: [
        call("s1", "search_web", { query: "Slotwise pricing" }),
        call("r1", "read_url", { url: PAGE.url }),
      ],
    },
    {
      role: "tool",
      content: [
        result("s1", "search_web", {
          results: [{ title: PAGE.title, url: PAGE.url, snippet: "Pricing" }],
        }),
        result("r1", "read_url", {
          number: 1,
          title: PAGE.title,
          url: PAGE.url,
          truncated: false,
          content: "Monthly billing: $8 per user per month.",
        }),
      ],
    },
    {
      role: "assistant",
      content: [
        call("r2", "http_get", { url: "https://slotwise.example.com/api" }),
      ],
    },
    {
      role: "tool",
      content: [
        result("r2", "http_get", {
          number: 2,
          url: "https://slotwise.example.com/api",
          status: 200,
          body: '{"plan":"Team","number":7,"note":"' + "x".repeat(3000) + '"}',
        }),
      ],
    },
  ];
}
const ACTIVITY = [
  {
    id: "s1",
    tool: "search_web",
    query: "Slotwise pricing",
    status: "complete",
  },
  { id: "r1", tool: "read_url", query: PAGE.url, status: "complete" },
  {
    id: "r2",
    tool: "http_get",
    query: "https://slotwise.example.com/api",
    status: "complete",
  },
  {
    id: "r3",
    tool: "read_url",
    query: "https://slotwise.example.com/gone",
    status: "error",
  },
];

type Seed = {
  reply?: Record<string, unknown>;
  question?: Record<string, unknown>;
  content?: string;
  turnId?: string | null;
};
async function pausedReply(owner: Owner, seed: Seed = {}) {
  const turnId = seed.turnId === undefined ? randomUUID() : seed.turnId;
  const stored = await appendChatMessagesToThread({
    ...owner,
    turnId,
    messages: [
      {
        role: "user",
        content: QUESTION,
        ...(seed.question ? { metadata: seed.question } : {}),
      },
      {
        role: "assistant",
        content: seed.content ?? INTERIM,
        metadata: {
          model: "short-model",
          provider: "short-provider",
          agentMessages: replySteps(),
          contractEvidence: [],
          webSources: [{ title: PAGE.title, url: PAGE.url }],
          toolActivity: ACTIVITY,
          paused: "out_of_time",
          ...seed.reply,
        },
      },
    ],
  });
  const [user, reply] = stored;
  return { turnId: turnId ?? randomUUID(), user: user!, reply: reply! };
}
const escalate = (
  owner: Owner,
  pair: { turnId: string; reply: { id: string } },
  budgetMinutes: 30 | 60 = 30,
) =>
  escalateTurn(owner, {
    messageId: pair.reply.id,
    turnId: pair.turnId,
    budgetMinutes,
  });
async function metadataOf(id: string) {
  return (
    await db().query<{ content: string; metadata: Record<string, unknown> }>(
      "SELECT content, metadata_json AS metadata FROM chat_messages WHERE id=$1",
      [id],
    )
  ).rows[0]!;
}
async function runOf(id: string) {
  return (
    await db().query<{
      turnId: string;
      status: string;
      work: RunWork;
      usage: Record<string, number>;
      contract: number;
      input: Record<string, unknown>;
      digest: string;
      budget: number;
      userMessage: string | null;
      assistantMessage: string | null;
    }>(
      `SELECT turn_id AS "turnId", status, work_json AS work, usage_json AS usage,
         required_contract AS contract, input_json AS input, input_digest AS digest,
         budget_minutes AS budget, user_message_id AS "userMessage",
         assistant_message_id AS "assistantMessage"
       FROM chat_runs WHERE id=$1`,
      [id],
    )
  ).rows[0]!;
}
const runs = async (owner: Owner) =>
  (
    await db().query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chat_runs WHERE thread_id=$1",
      [owner.threadId],
    )
  ).rows[0]!.n;
const messages = async (owner: Owner) =>
  (
    await db().query<{ id: string; role: string; position: number }>(
      "SELECT id, role, position FROM chat_messages WHERE thread_id=$1 ORDER BY position",
      [owner.threadId],
    )
  ).rows;
/** Continue, as the chat route stores it: only a reply still paused for time accepts it. */
const continueReply = (owner: Owner, messageId: string) =>
  updateChatAssistantMessageForUser({
    ...owner,
    messageId,
    expected: { pausedForTime: true },
    content: "Continued in the quick reply.",
    metadata: { agentMessages: [], contractEvidence: [], toolActivity: [] },
  });

database("escalation: a paused reply continued as a background task", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_ESCALATION", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("CHAT_TASK_PARTIAL_DELIVERY", "0");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("JINA_API_KEY", "");
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const res = frozenReaderResponse(
        sources,
        input instanceof Request ? input.url : String(input),
      );
      if (!res) throw Error("Unexpected network request");
      return res.response;
    });
  });
  afterEach(async () => {
    await db().query(
      `UPDATE chat_task_controls SET starts_open=true, min_worker_contract=0,
        draining_deployments='{}', fenced_deployments='{}', note=NULL`,
    );
    await db().query(
      "DELETE FROM chat_request_budgets WHERE bucket='workflow'",
    );
    vi.unstubAllGlobals();
  });

  it("starts a run for the same turn from the reply's stripped steps, without a charge", async () => {
    const owner = await taskOwner();
    const pair = await pausedReply(owner);
    const before = (await getInferenceQuota(owner.userId)).account.used;
    const stored = (await metadataOf(pair.reply.id)).metadata;

    const started = await escalate(owner, pair, 60);
    expect(started.duplicate).toBe(false);
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(before);

    const run = await runOf(started.id);
    expect(run.turnId).toBe(pair.turnId);
    expect(run.status).toBe("starting");
    expect(run.budget).toBe(60);
    expect(run.contract).toBe(ESCALATION_CONTRACT);
    expect(TASK_WORKER_CONTRACT).toBe(10);
    expect(ESCALATION_CONTRACT).toBe(3);
    expect(run.input).toMatchObject({
      text: QUESTION,
      files: [],
      budgetMinutes: 60,
      escalation: { messageId: pair.reply.id },
    });
    // The escalation is part of the run's identity: the same turn sent as a new task conflicts.
    expect(run.digest).toBe(
      inputDigest({
        text: QUESTION,
        files: [],
        budgetMinutes: 60,
        escalation: { messageId: pair.reply.id.toUpperCase() },
      }),
    );
    expect(run.digest).not.toBe(
      inputDigest({ text: QUESTION, files: [], budgetMinutes: 60 }),
    );

    // The history is what Continue would replay, with its numbers and markers removed.
    const prefix = toModelMessages([
      {
        role: "assistant",
        content: INTERIM,
        agentMessages: stored.agentMessages as ModelMessage[],
        pausedForTime: true,
      },
    ]).resumedAgentPrefix;
    expect(prefix.length).toBe(4);
    expect(run.work.history).toEqual(
      JSON.parse(JSON.stringify(stripReplayedSources(prefix))),
    );
    const history = JSON.stringify(run.work.history);
    expect(JSON.stringify(prefix)).toMatch(/"number":1/);
    expect(JSON.stringify(prefix)).toMatch(/\\"number\\":2/);
    expect(history).not.toMatch(/\\?"number\\?":\s*[12]\b/);
    // Page text that merely holds the same characters is left alone.
    expect(history).toContain('\\\\\\"number\\\\\\":7');
    expect(history).not.toMatch(/\[\d+\](?!\()/);
    expect(history.split(REPLAYED_READ_NOTICE)).toHaveLength(3);
    expect(history).toContain("Monthly billing: $8 per user per month.");
    expect(run.work).toMatchObject({
      next: "plan",
      amendments: [],
      requirements: [],
      checks: [],
    });
    expect(run.usage).toEqual({
      modelCalls: 2,
      inputTokens: 0,
      outputTokens: 0,
      searches: 1,
      pageReads: 1,
      httpFetches: 1,
      draftRevisions: 0,
      storedBytes: 0,
      sandboxSeconds: 0,
      attempts: 0,
      paidActions: 0,
    });

    // The reply is marked instead of paused, with everything else as it was.
    const marked = (await metadataOf(pair.reply.id)).metadata;
    const { paused, ...rest } = stored;
    expect(paused).toBe("out_of_time");
    expect(marked).toEqual({ ...rest, escalated: { runId: started.id } });
    const thread = (await getChatThreadByIdForUser(
      owner.userId,
      owner.threadId,
    ))!;
    expect(thread.activeRun).toEqual({ id: started.id, turnId: pair.turnId });
    expect(thread.messages.at(-1)).toMatchObject({
      id: pair.reply.id,
      content: INTERIM,
      escalated: { runId: started.id },
    });
    expect(thread.messages.at(-1)?.paused).toBeUndefined();

    // Continue is refused while the task holds the turn, and so is a new task for it.
    expect(await continueReply(owner, pair.reply.id)).toBeNull();
    expect((await metadataOf(pair.reply.id)).content).toBe(INTERIM);
    await expect(
      acceptRun(owner, pair.turnId, {
        text: QUESTION,
        files: [],
        budgetMinutes: 60,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("returns the same run to a repeated request and refuses any other request for the turn", async () => {
    const owner = await taskOwner();
    const pair = await pausedReply(owner);
    const first = await escalate(owner, pair);
    expect(
      await escalateTurn(owner, {
        messageId: pair.reply.id.toUpperCase(),
        turnId: pair.turnId.toUpperCase(),
        budgetMinutes: 30,
      }),
    ).toEqual({ id: first.id, duplicate: true });
    await expect(escalate(owner, pair, 60)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      escalateTurn(owner, {
        messageId: pair.user.id,
        turnId: pair.turnId,
        budgetMinutes: 30,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await runs(owner)).toBe(1);
    // A repeat is answered even when the switch has since been turned off.
    vi.stubEnv("CHAT_TASK_ESCALATION", "0");
    expect(await escalate(owner, pair)).toEqual({
      id: first.id,
      duplicate: true,
    });
  });

  it("answers another owner, an unknown thread and an unknown message as not found", async () => {
    const owner = await taskOwner();
    const other = await taskOwner();
    vi.stubEnv("CHAT_TASK_OWNER_IDS", `${owner.userId},${other.userId}`);
    const pair = await pausedReply(owner);
    await expect(
      escalate({ userId: other.userId, threadId: owner.threadId }, pair),
    ).rejects.toMatchObject({ code: "gone" });
    await expect(escalate(other, pair)).rejects.toMatchObject({ code: "gone" });
    await expect(
      escalate({ ...owner, threadId: randomUUID() }, pair),
    ).rejects.toMatchObject({ code: "gone" });
    await expect(
      escalate(owner, { turnId: pair.turnId, reply: { id: randomUUID() } }),
    ).rejects.toMatchObject({ code: "gone" });
    expect(await runs(owner)).toBe(0);
    expect((await metadataOf(pair.reply.id)).metadata.paused).toBe(
      "out_of_time",
    );
  });

  const approval = {
    approvalId: "approval-1",
    toolCallId: "w1",
    tool: "save_notes",
    input: { contractId: randomUUID(), notes: "x" },
  };
  const ineligible: [string, Seed][] = [
    ["a reply that is not paused", { reply: { paused: undefined } }],
    ["pending approvals", { reply: { pendingApprovals: [approval] } }],
    ["a consumed approval", { reply: { consumedApprovalId: "approval-1" } }],
    ["an interrupted reply", { reply: { interrupted: true } }],
    ["an expired checkpoint", { reply: { checkpointExpired: true } }],
    ["invalid contract evidence", { reply: { contractEvidenceInvalid: true } }],
    [
      "contract evidence",
      { reply: { contractEvidence: [{ id: randomUUID(), revision: "r" }] } },
    ],
    [
      "a created file",
      {
        reply: {
          files: [
            {
              id: randomUUID(),
              name: "a.txt",
              mediaType: "text/plain",
              size: 1,
            },
          ],
        },
      },
    ],
    ["no steps to continue from", { reply: { agentMessages: [] } }],
    [
      "a contract tool in the tool activity only",
      {
        reply: {
          toolActivity: [
            ...ACTIVITY,
            { id: "c1", tool: "read_contract", query: "", status: "complete" },
          ],
        },
      },
    ],
    [
      "a write tool in the tool activity only",
      {
        reply: {
          toolActivity: [
            { id: "w1", tool: "save_notes", query: "", status: "error" },
          ],
        },
      },
    ],
    [
      "a tool outside the list in the steps",
      {
        reply: {
          agentMessages: [
            {
              role: "assistant",
              content: [
                {
                  type: "tool-call",
                  toolCallId: "g1",
                  toolName: "generate_image",
                  input: { prompt: "a chart" },
                },
              ],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "g1",
                  toolName: "generate_image",
                  output: { type: "json", value: { ok: true } },
                },
              ],
            },
          ],
        },
      },
    ],
    ["a question saved without a turn ID", { turnId: null }],
    [
      "an already escalated reply",
      { reply: { escalated: { runId: randomUUID() } } },
    ],
  ];
  it.each(ineligible)("refuses %s as ineligible", async (_name, seed) => {
    const owner = await taskOwner();
    const pair = await pausedReply(owner, seed);
    await expect(escalate(owner, pair)).rejects.toMatchObject({
      code: "ineligible",
    });
    expect(await runs(owner)).toBe(0);
    expect((await metadataOf(pair.reply.id)).metadata.escalated).toEqual(
      seed.reply?.escalated,
    );
  });

  it("lists exactly the read-only tools a reply may have used", () => {
    expect(ESCALATION_TOOLS).toEqual([
      "search_web",
      "read_url",
      "http_get",
      "read_file",
      "update_plan",
      "find_tools",
    ]);
  });

  it("refuses a contract chat and a question with an image, and takes a question's documents", async () => {
    const focused = await taskOwner();
    await db().query(
      "UPDATE chat_threads SET focus_contract_id=$2 WHERE id=$1",
      [focused.threadId, randomUUID()],
    );
    await expect(
      escalate(focused, await pausedReply(focused)),
    ).rejects.toMatchObject({ code: "ineligible" });

    const save = (
      owner: Owner,
      name: string,
      mediaType: string,
      text: string,
    ) =>
      saveChatFileForUser({
        ...owner,
        data: Buffer.from("Team of five."),
        file: { id: randomUUID(), name, mediaType, text, size: 13 },
      });
    const pictured = await taskOwner();
    const image = (await save(pictured, "chart.png", "image/png", ""))!;
    await expect(
      escalate(
        pictured,
        await pausedReply(pictured, { question: { files: [image] } }),
      ),
    ).rejects.toMatchObject({ code: "ineligible" });
    expect(await runs(pictured)).toBe(0);

    const owner = await taskOwner();
    const notes = (await save(
      owner,
      "notes.txt",
      "text/plain",
      "Team of five.",
    ))!;
    const pair = await pausedReply(owner, { question: { files: [notes] } });
    const { id } = await escalate(owner, pair);
    expect((await runOf(id)).input.files).toEqual([
      expect.objectContaining({ id: notes.id, name: "notes.txt" }),
    ]);
  });

  it("refuses with a conflict while a quick reply or another task holds the chat, or the reply is not the newest", async () => {
    const leased = await taskOwner();
    const pair = await pausedReply(leased);
    const release = (await claimGenerationOperation(
      leased.userId,
      "chat",
      leased.threadId,
      360,
    ))!;
    await expect(escalate(leased, pair)).rejects.toMatchObject({
      code: "conflict",
    });
    await release();
    const started = await escalate(leased, pair);
    expect(started.duplicate).toBe(false);

    // Another task's turn: a run is active in the thread for a different turn.
    const busy = await taskOwner();
    const waiting = await pausedReply(busy);
    await db().query(
      `INSERT INTO chat_runs(id,thread_id,turn_id,input_json,input_digest,budget_minutes,status,work_json,usage_json,
         started_at,deadline_at,last_message,runtime_version)
       SELECT gen_random_uuid(),$1,gen_random_uuid(),input_json,input_digest,budget_minutes,'working',work_json,usage_json,
         now(),now()+interval '30 minutes','Working',1 FROM chat_runs WHERE id=$2`,
      // This test's own run: another suite's row could be a calendar task, which version 1 refuses.
      [busy.threadId, started.id],
    );
    await expect(escalate(busy, waiting)).rejects.toMatchObject({
      code: "conflict",
    });

    const moved = await taskOwner();
    const earlier = await pausedReply(moved);
    await pausedReply(moved);
    await expect(escalate(moved, earlier)).rejects.toMatchObject({
      code: "conflict",
    });
    const mismatched = await taskOwner();
    const newest = await pausedReply(mismatched);
    await expect(
      escalate(mismatched, { ...newest, turnId: randomUUID() }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await runs(moved)).toBe(0);
    expect(await runs(mismatched)).toBe(0);
  });

  it("refuses when the switch is off, starts are closed or the Workflow allowance is used up, without a charge", async () => {
    const owner = await taskOwner();
    const pair = await pausedReply(owner);
    const before = (await getInferenceQuota(owner.userId)).account.used;

    vi.stubEnv("CHAT_TASK_ESCALATION", "0");
    await expect(escalate(owner, pair)).rejects.toMatchObject({
      code: "unavailable",
    });
    vi.stubEnv("CHAT_TASK_ESCALATION", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "0");
    await expect(escalate(owner, pair)).rejects.toMatchObject({
      code: "unavailable",
    });
    vi.stubEnv("CHAT_TASK_STARTS", "1");

    await db().query("UPDATE chat_task_controls SET starts_open=false");
    await expect(escalate(owner, pair)).rejects.toMatchObject({
      code: "closed",
    });
    await db().query("UPDATE chat_task_controls SET starts_open=true");

    // 19 of today's 250 Workflow units are left: fewer than a start needs.
    await db().query(
      `INSERT INTO chat_request_budgets(bucket,window_start,requests)
       SELECT 'workflow', day, 231 FROM (
         SELECT date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS today) t,
         LATERAL (VALUES (t.today), (t.today + interval '1 day')) AS days(day)
       ON CONFLICT (bucket,window_start) DO UPDATE SET requests=EXCLUDED.requests`,
    );
    vi.stubEnv("VERCEL", "1");
    await expect(escalate(owner, pair)).rejects.toMatchObject({
      code: "exhausted",
    });
    expect(await runs(owner)).toBe(0);
    expect((await metadataOf(pair.reply.id)).metadata.paused).toBe(
      "out_of_time",
    );
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(before);
    // Off Vercel the allowance does not apply.
    vi.stubEnv("VERCEL", "");
    expect((await escalate(owner, pair)).duplicate).toBe(false);
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(before);
  });

  async function escalated(owner: Owner, script: Parameters<typeof task>[1]) {
    const pair = await pausedReply(owner);
    const { id } = await escalate(owner, pair);
    const t = await task(QUESTION, script, {
      accepted: { ...owner, id, turnId: pair.turnId },
    });
    return { pair, t };
  }

  it("rejects a citation of a replayed read, then replaces the pair in place once the task cites its own read", async () => {
    const owner = await taskOwner();
    const before = (await getInferenceQuota(owner.userId)).account.used;
    const read = [{ name: "read_url", input: { url: PAGE.url } }];
    const { pair, t } = await escalated(owner, (i) =>
      i === 0 ? ANSWER : i === 1 ? read : ANSWER,
    );
    // An older worker, which would append a second turn, can never claim this run.
    t.services.identity = {
      contract: ESCALATION_CONTRACT - 1,
      deployment: "local",
    };
    expect(await t.advance()).toEqual({ state: "done" });
    expect((await t.load()).generation).toBe(0);
    delete t.services.identity;

    await t.drain();
    expect(t.prompts).toHaveLength(3);
    // The first decision sees the replayed steps as context, not as sources.
    expect(t.prompts[0]).toContain(ESCALATED_RUN_NOTE);
    expect(t.prompts[0]).toContain(REPLAYED_READ_NOTICE);
    expect(t.prompts[0]).toContain("Monthly billing: $8 per user per month.");
    expect(t.prompts[0]).not.toContain(INTERIM);
    expect(t.prompts[0]).not.toMatch(/\\?"number\\?":\s*[12]\b/);
    const discussion = t.prompts[0]!.slice(
      t.prompts[0]!.indexOf("Earlier discussion for context only"),
      t.prompts[0]!.indexOf("Saved task state"),
    );
    expect(discussion).not.toContain("Slotwise costs per user");
    // Its citation of [1] named nothing the task had read, so the answer was sent back.
    expect(t.prompts[0]).not.toContain("Citation [1] has no readable source");
    expect(t.prompts[1]).toContain(
      "Citation [1] has no readable source. Cite a page you read.",
    );
    expect(t.tools[0]).toEqual(expect.arrayContaining(["read_url"]));
    expect(t.tools[0]).not.toEqual(
      expect.arrayContaining(["create_file", "save_notes", "run_code"]),
    );

    const run = await runOf(t.id);
    expect(run.status).toBe("completed");
    expect(run.userMessage).toBe(pair.user.id);
    expect(run.assistantMessage).toBe(pair.reply.id);
    expect(
      (
        await db().query(
          "SELECT source_url FROM chat_run_sources WHERE run_id=$1",
          [t.id],
        )
      ).rows,
    ).toEqual([{ source_url: PAGE.url }]);
    // One question and one answer, in the rows the quick reply was stored in.
    expect(await messages(owner)).toEqual([
      { id: pair.user.id, role: "user", position: pair.user.position },
      { id: pair.reply.id, role: "assistant", position: pair.reply.position },
    ]);
    expect(pair.reply.position).toBe(pair.user.position + 1);
    const turn = (await t.turn())!;
    expect(turn.map((m) => m.id)).toEqual([pair.user.id, pair.reply.id]);
    expect(turn[0]!.content).toBe(QUESTION);
    expect(turn[1]!.content).toContain("Slotwise costs $8 per user per month");
    expect(turn[1]!.content).toContain(PAGE.url);
    expect(turn[1]!.content).not.toContain(INTERIM);
    expect(turn[1]!.files ?? []).toEqual([]);
    expect(turn[1]!.paused).toBeUndefined();
    expect(turn[1]!.escalated).toEqual({ runId: t.id, status: "completed" });
    expect(turn[1]!.model).toBe("stub");
    const question = (await metadataOf(pair.user.id)).metadata;
    expect(question).toMatchObject({ turnId: pair.turnId, runId: t.id });
    const reply = (await metadataOf(pair.reply.id)).metadata;
    expect(reply).toMatchObject({
      runId: t.id,
      taskStatus: "completed",
      files: [],
      escalated: { runId: t.id, status: "completed" },
    });
    expect(reply).not.toHaveProperty("paused");
    // The quick reply's activity went with its text; the task's own record replaces it.
    expect(reply).not.toHaveProperty("toolActivity");
    expect(
      (await getChatThreadByIdForUser(owner.userId, owner.threadId))!.activeRun,
    ).toBeUndefined();
    // Still one request: the quick reply's. The task charged none.
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(before);
    // The answer is final: neither Continue nor a second escalation applies.
    expect(await continueReply(owner, pair.reply.id)).toBeNull();
    await expect(escalate(owner, pair)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("keeps the reply, adds the ending and restores Continue when the task is stopped or runs out of time", async () => {
    const endings: [
      string,
      string,
      (t: Awaited<ReturnType<typeof escalated>>["t"]) => Promise<void>,
    ][] = [
      [
        "cancelled",
        "**Background task: Cancelled.** ",
        async (t) => {
          await t.advanceMany(1);
          await t.command({ type: "stop" });
          await t.drain();
        },
      ],
      [
        "blocked",
        "**Background task: Blocked.** ",
        async (t) => {
          await t.advanceMany(1);
          await db().query(
            "UPDATE chat_runs SET deadline_at = now() - interval '1 second' WHERE id=$1",
            [t.id],
          );
          await t.drain();
        },
      ],
    ];
    for (const [status, notice, end] of endings) {
      const owner = await taskOwner();
      const { pair, t } = await escalated(owner, () => [
        { name: "read_url", input: { url: PAGE.url } },
      ]);
      const stored = (await metadataOf(pair.reply.id)).metadata;
      await end(t);
      const run = await runOf(t.id);
      expect(run.status).toBe(status);
      expect(run.userMessage).toBe(pair.user.id);
      expect(run.assistantMessage).toBe(pair.reply.id);
      expect(await messages(owner)).toHaveLength(2);

      const question = await metadataOf(pair.user.id);
      expect(question.content).toBe(QUESTION);
      expect(question.metadata).toEqual({ turnId: pair.turnId });
      const reply = await metadataOf(pair.reply.id);
      // The reply's own text, then the same app-written ending a task's turn would show.
      expect(reply.content.startsWith(INTERIM + "\n\n" + notice)).toBe(true);
      expect(reply.content.length).toBeGreaterThan(
        INTERIM.length + notice.length + 10,
      );
      expect(reply.content.split(notice)).toHaveLength(2);
      const { escalated: _marker, ...before } = stored;
      expect(reply.metadata).toEqual({
        ...before,
        paused: "out_of_time",
        escalated: { runId: t.id, status },
      });

      const newest = (await getRecentChatMessagesForThreadForUser(
        owner.userId,
        owner.threadId,
        2,
      ))!.at(-1)!;
      expect(newest.paused).toBe("out_of_time");
      expect(newest.agentMessages?.length).toBe(4);
      const shown = (await getChatThreadByIdForUser(
        owner.userId,
        owner.threadId,
      ))!;
      expect(shown.activeRun).toBeUndefined();
      expect(shown.messages.at(-1)).toMatchObject({
        id: pair.reply.id,
        paused: "out_of_time",
        escalated: { runId: t.id, status },
      });
      // The turn's one task has run: only Continue is left, and it works as before.
      await expect(escalate(owner, pair)).rejects.toMatchObject({
        code: "conflict",
      });
      const continued = await continueReply(owner, pair.reply.id);
      expect(continued?.[0]).toMatchObject({
        id: pair.reply.id,
        content: "Continued in the quick reply.",
      });
      expect(continued?.[0]?.paused).toBeUndefined();
    }
  });

  it("ends as blocked with the reply restored when the task's answer keeps failing its checks", async () => {
    const owner = await taskOwner();
    const { pair, t } = await escalated(owner, () => ANSWER);
    await t.drain();
    // Every attempt cited the quick reply's [1], which is no source of the task.
    expect(await t.load().catch(() => null)).toBeNull();
    const run = await runOf(t.id);
    expect(run.status).toBe("blocked");
    expect(t.prompts.at(-1)).toContain(
      "Citation [1] has no readable source. Cite a page you read.",
    );
    const reply = await metadataOf(pair.reply.id);
    expect(
      reply.content.startsWith(
        INTERIM +
          "\n\n**Background task: Blocked.** The answer kept failing SignLoop's checks of its links, citations or claims.",
      ),
    ).toBe(true);
    // The rejected answer is not published, even as part of the ending.
    expect(reply.content).not.toContain("Slotwise costs $8");
    expect(reply.metadata).toMatchObject({
      paused: "out_of_time",
      escalated: { runId: t.id, status: "blocked" },
    });
    expect(reply.metadata).not.toHaveProperty("taskStatus");
  });

  it("refuses to settle into a turn that changed underneath the task", async () => {
    for (const breakTurn of [
      (pair: Awaited<ReturnType<typeof pausedReply>>) =>
        db().query(
          `UPDATE chat_messages SET metadata_json = metadata_json || '{"escalated":{"runId":"00000000-0000-4000-8000-000000000000"}}'::jsonb WHERE id=$1`,
          [pair.reply.id],
        ),
      (pair: Awaited<ReturnType<typeof pausedReply>>) =>
        db().query(
          `UPDATE chat_messages SET metadata_json = metadata_json || '{"paused":"out_of_time"}'::jsonb WHERE id=$1`,
          [pair.reply.id],
        ),
      (pair: Awaited<ReturnType<typeof pausedReply>>) =>
        db().query(
          `UPDATE chat_messages SET metadata_json = metadata_json - 'turnId' WHERE id=$1`,
          [pair.user.id],
        ),
    ]) {
      const owner = await taskOwner();
      const { pair, t } = await escalated(owner, () => [
        { name: "read_url", input: { url: PAGE.url } },
      ]);
      await t.advanceMany(1);
      await breakTurn(pair);
      const broken = await metadataOf(pair.reply.id);
      await t.command({ type: "stop" });
      // settleRun raises "conflict", which the worker reports as an unavailable checkpoint:
      // nothing is written, and the run is left for recovery rather than settled elsewhere.
      await expect(t.advance()).rejects.toThrow("Task checkpoint unavailable.");
      expect((await runOf(t.id)).status).toBe("stopping");
      expect(await metadataOf(pair.reply.id)).toEqual(broken);
      expect(await messages(owner)).toHaveLength(2);
    }
  });
});
