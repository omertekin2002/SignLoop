import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { task, type Output } from "./test-worker";
import {
  createContractForUser,
  createAnalysisForContract,
  listClarifyDecisionsForUser,
  appendChatMessagesToThread,
  deleteContractForUser,
  getContractNotesForUser,
  getContractByIdForUser,
  getAccountExportForUser,
  getContractWithLatestAnalysisForUser,
  saveContractNotesForUser,
  getRecentChatMessagesForThreadForUser,
} from "../server-db";
import { unstatedDecisionKey } from "../clarify-keys";
import {
  CONTRACT_ID,
  CONTRACT_TEXT,
  storedAnalysis,
} from "../fixtures/clarify-analysis";
import { admissionLimits } from "../inference-policy";
import { acceptRun, getRunEvents, getRunSnapshot } from "./store";
import { getActions } from "./artifacts";
import { submitCommand } from "./commands";
import { claimOperation, saveStep } from "./operations";
import { prepareAction } from "./decide";
import { taskContext } from "./context";
import type { RunWork } from "./types";
import comparisonCase from "@/evals/agent/cases/vendor-comparison-04.json";
import oracle from "@/evals/agent/oracle/vendor-comparison-04.json";
import {
  frozenReaderResponse,
  loadFrozenSourceSet,
} from "@/evals/agent/sources";

const text =
  "Either party may terminate this agreement on thirty days' written notice.";
const request =
  "Save the contract notes with my open question 'Confirm renewal'. Set the jurisdiction to England and Wales.";
const answer =
  "I saved the contract notes and set the jurisdiction to England and Wales.";
const key = "synthetic-approval-secret-only-for-integration";
const note = { acceptanceReasons: "", openQuestions: "Confirm renewal" };

async function setup() {
  const owner = await taskOwner();
  const { id: contractId } = await createContractForUser({
    userId: owner.userId,
    title: "Synthetic membership",
  });
  await db().query("UPDATE contracts SET text_content=$2 WHERE id=$1", [
    contractId,
    text,
  ]);
  const reads = [
    { name: "get_notes", input: { contractId } },
    { name: "get_analysis", input: { contractId } },
  ];
  const writes = [
    {
      name: "save_notes",
      input: { contractId, ...note, expectedUpdatedAt: null },
    },
    {
      name: "set_jurisdiction",
      input: {
        contractId,
        jurisdiction: "England and Wales",
        expectedUpdatedAt: null,
      },
    },
  ];
  return { owner, contractId, reads, writes };
}

async function batch(finalAnswer: Output = answer) {
  const { owner, contractId, reads, writes } = await setup();
  const t = await task(
    request,
    (i) => (i === 0 ? reads : i === 1 ? writes : finalAnswer),
    { owner, focusContractId: contractId },
  );
  await t.advanceMany(5);
  const snap = (await t.snapshot())!;
  expect(snap).toMatchObject({
    status: "needs_input",
    approvals: [
      {
        kind: "contract",
        tool: "save_notes",
        cost: 0,
        goalVersion: 1,
        input: writes[0]!.input,
        contractTitle: "Synthetic membership",
      },
      { kind: "contract", tool: "set_jurisdiction", input: writes[1]!.input },
    ],
  });
  expect(JSON.stringify(snap)).not.toMatch(
    /signature|binding|approvalId|secret|workflowId|dispatchKey/i,
  );
  const [a, b] = snap.approvals!;
  const choose = (i: number, approved = true) => ({
    type: "approval" as const,
    operationId: i ? b!.operationId : a!.operationId,
    approved,
  });
  const decide = async (first = true, second = true) => {
    await t.command(choose(0, first));
    await t.command(choose(1, second));
  };
  const notes = () => getContractNotesForUser(t.userId, contractId);
  const contract = () =>
    getContractWithLatestAnalysisForUser(t.userId, contractId);
  return { ...t, owner, contractId, choose, decide, notes, contract, snap };
}

database("timed contract turns and signed operations", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_CONTRACTS", "1");
    vi.stubEnv("CHAT_TASK_APPROVALS", "1");
    vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", key);
  });

  it("freezes before any effect, resumes on another scheduler after the first commit and publishes once", async () => {
    const t = await batch();
    expect(t.tools[0]).toContain("get_notes");
    expect(t.tools[0]).not.toContain("save_notes");
    expect(t.tools[1]).toEqual(
      expect.arrayContaining(["save_notes", "set_jurisdiction"]),
    );
    expect(t.tools.flat()).not.toContain("search_web");
    expect(t.tools.flat()).not.toContain("record_decision");
    expect(t.tools.flat()).not.toContain("list_contracts");
    const choice = {
      commandId: randomUUID(),
      expectedVersion: t.snap.version,
      action: t.choose(0),
    };
    const first = await submitCommand(t.userId, t.id, choice);
    expect(await submitCommand(t.userId, t.id, choice)).toEqual({
      ...first,
      duplicate: true,
    });
    await expect(
      submitCommand(t.userId, t.id, { ...choice, action: t.choose(0, false) }),
    ).rejects.toMatchObject({ code: "conflict" });
    const secondDevice = await t.snapshot();
    expect(secondDevice).toMatchObject({
      status: "needs_input",
      remainingMs: t.snap.remainingMs,
      approvals: [
        { decision: { approved: true } },
        { tool: "set_jurisdiction" },
      ],
    });
    expect((await t.load()).slot).toBeNull();
    expect((await t.advance()).state).toBe("sleep");
    expect((await t.notes())?.updatedAt).toBeNull();
    await t.command(t.choose(1));
    expect((await t.snapshot())?.approvals).toBeUndefined();
    await t.advanceMany(1);
    const saved = await t.notes();
    expect(saved).toMatchObject(note);
    expect((await t.contract())?.confirmedJurisdiction).toBeNull();
    await t.restart();
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(await t.notes()).toEqual(saved);
    expect((await t.contract())?.confirmedJurisdiction).toBe(
      "England and Wales",
    );
    expect(t.tools[2]).not.toContain("save_notes");
    expect(t.reviews[0]).toContain("Saved the confirmed jurisdiction.");
    const effects = (await getActions(t)).filter((a) => a.effect === "local");
    expect(effects).toHaveLength(2);
    expect(effects.map((a) => a.state)).toEqual(["succeeded", "succeeded"]);
    expect(effects.map((a) => a.receipt)).toMatchObject(
      effects.map((a) => ({ operationId: a.id, ok: true })),
    );
    const sig = effects[0]!.approval!.signature;
    expect(sig).toBeTruthy();
    expect(
      JSON.stringify([t.reviews, await t.turn(), await t.snapshot()]),
    ).not.toContain(sig);
    expect((await t.turn())![1]!.contractEvidence).toBeUndefined();
    expect(
      await getRecentChatMessagesForThreadForUser(t.userId, t.threadId, 2),
    ).toMatchObject([
      { role: "user" },
      {
        role: "assistant",
        content: `${answer}\n\n_Reviewed for:_ \`Save the contract notes with my open question 'Confirm renewal'.\` · \`Set the jurisdiction to England and Wales.\``,
        contractEvidence: [{ id: t.contractId }],
      },
    ]);
    expect(
      (
        await db().query(
          "SELECT focus_contract_id FROM chat_threads WHERE id=$1",
          [t.threadId],
        )
      ).rows[0].focus_contract_id,
    ).toBe(t.contractId);
    expect(await submitCommand(t.userId, t.id, choice)).toEqual({
      ...first,
      duplicate: true,
    });
    expect(
      (
        await db().query(
          "SELECT action_id FROM chat_run_attempts WHERE run_id=$1 AND operation='effect'",
          [t.id],
        )
      ).rowCount,
    ).toBe(2);
  });

  it.each([
    "Confirm which party is responsible for insurance.",
    "Update me on the governing law.",
    "How do I save notes on my contract?",
    "Tell me whether to record a decision on this item.",
    "Read the notes. Do not change my party.",
  ])(
    "keeps read-only wording out of both proposals and receipt checks for %s",
    async (question) => {
      const { owner, contractId, reads } = await setup();
      const t = await task(
        question,
        (i) =>
          i === 0
            ? [...reads, { name: "read_contract", input: { contractId } }]
            : "The available records do not establish that. I made no changes.",
        { owner, focusContractId: contractId },
      );
      await t.drain();
      expect(
        t.tools
          .flat()
          .filter((name) =>
            [
              "save_notes",
              "set_party",
              "set_jurisdiction",
              "record_decision",
            ].includes(name),
          ),
      ).toEqual([]);
      expect((await t.snapshot())?.status).toBe("completed");
    },
  );

  it("requires an actual receipt for a claimed edit, even in a read-only task", async () => {
    const { owner, contractId, reads } = await setup();
    const t = await task(
      "Update me on the governing law.",
      (i) => (i ? "I set the jurisdiction." : reads),
      { owner, focusContractId: contractId },
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("blocked");
    expect(t.reviews).toEqual([]);
  });

  it("resolves a new turn at its own start without rebasing the active task's approved write", async () => {
    const t = await batch();
    const question = "Read the current contract.";
    await t.command({ type: "queue_next", text: question });
    await t.decide();
    await db().query("UPDATE contracts SET title='New title' WHERE id=$1", [
      t.contractId,
    ]);
    await t.drain();
    expect((await t.notes())?.updatedAt).toBeNull();
    expect((await t.snapshot())?.status).toBe("blocked");
    const {
      rows: [next],
    } = await db().query(
      `SELECT id,turn_id AS "turnId" FROM chat_runs WHERE thread_id=$1 AND status='starting'`,
      [t.threadId],
    );
    const second = await task(
      question,
      (i) =>
        i
          ? "The notice period is thirty days."
          : [{ name: "read_contract", input: { contractId: t.contractId } }],
      { accepted: { ...t.owner, ...next } },
    );
    expect((await second.load()).focus?.title).toBe("New title");
    await second.drain();
    expect((await second.snapshot())?.status).toBe("completed");
  });

  it("keeps a denial, credits only the approved first action, and exports no signed state", async () => {
    const t = await batch(
      "Saved the notes. The jurisdiction change was declined.",
    );
    const other = await taskOwner();
    await expect(
      submitCommand(other.userId, t.id, {
        commandId: randomUUID(),
        expectedVersion: t.snap.version,
        action: t.choose(1),
      }),
    ).rejects.toMatchObject({ code: "gone" });
    expect(await getRunSnapshot(other.userId, t.id)).toBeNull();
    await t.decide(true, false);
    await t.drain();
    expect(await t.notes()).toMatchObject(note);
    expect((await t.contract())?.confirmedJurisdiction).toBeNull();
    expect((await t.snapshot())?.status).toBe("partial");
    expect((await t.turn())![1]!.content).toMatch(
      /Saved the contract notes[\s\S]+declined/,
    );
    expect(t.tools.slice(2).flat()).not.toContain("set_jurisdiction");
    expect(t.prompts).toHaveLength(3);
    const mine = await getAccountExportForUser(t.userId);
    expect(mine.chatRunActions).toMatchObject([
      {
        approved: true,
        state: "succeeded",
        proposal: { kind: "contract", tool: "save_notes", input: note },
        receiptSummary: "Saved the contract notes.",
      },
      {
        approved: false,
        state: "denied",
        proposal: { kind: "contract", tool: "set_jurisdiction" },
      },
    ]);
    expect(mine.chatRunActions.every((a) => !!a.decidedAt)).toBe(true);
    expect(JSON.stringify(mine)).not.toMatch(
      /binding|signature|approvalId|synthetic-approval-secret/,
    );
    expect(
      (await getAccountExportForUser(other.userId)).chatRunActions,
    ).toEqual([]);
  });

  it("pairs an all-denied batch once and never offers a rejected field again", async () => {
    const t = await batch("I made no changes.");
    await t.decide(false, false);
    await t.drain();
    expect((await t.snapshot())?.status).toBe("blocked");
    expect((await t.notes())?.updatedAt).toBeNull();
    expect((await t.contract())?.confirmedJurisdiction).toBeNull();
    expect(t.prompts[2]).toContain("denied");
    expect(
      t.tools
        .slice(2)
        .flat()
        .filter((n) => n === "set_jurisdiction" || n === "save_notes"),
    ).toEqual([]);
    expect(t.reviews).toEqual([]);
  });

  it("keeps the owner's declined operations, with their inputs, in the next decision's state", async () => {
    const t = await batch("I made no changes.");
    await t.decide(false, false);
    await t.drain();
    // The prompt holds the state as JSON inside a JSON string, so quotes may be escaped.
    const state = t.prompts[2]!.replace(/\\+"/g, '"');
    const declined = state.match(/"declined":(\[.*?\])/)?.[1];
    expect(declined).toBeDefined();
    expect(JSON.parse(declined!)).toEqual([
      {
        tool: "save_notes",
        input: { contractId: t.contractId, ...note, expectedUpdatedAt: null },
        goal: 1,
      },
      {
        tool: "set_jurisdiction",
        input: {
          contractId: t.contractId,
          jurisdiction: "England and Wales",
          expectedUpdatedAt: null,
        },
        goal: 1,
      },
    ]);
  });

  it("rolls back the mutation and receipt together on a failure between them, then reclaims safely", async () => {
    const t = await batch();
    await t.decide();
    const run = await t.load();
    const action = prepareAction(
      run,
      await taskContext(run),
      new AbortController().signal,
    );
    const lease = await claimOperation(run, action.operation);
    const commit = await action.execute(lease);
    if (typeof commit !== "function") throw Error("Expected local operation");
    await expect(
      saveStep(lease, async (client, latest) => {
        const result = await commit(client, latest);
        expect(result.action?.receipt).toMatchObject({ ok: true });
        throw Error("interrupted before receipt");
      }),
    ).rejects.toThrow("interrupted before receipt");
    expect((await t.notes())?.updatedAt).toBeNull();
    expect(
      (await getActions(t)).find((a) => a.id === lease.actionId),
    ).toMatchObject({ state: "pending", receipt: null });
    await t.restart();
    await expect(saveStep(lease, commit)).rejects.toMatchObject({
      code: "stale",
    });
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(await t.notes()).toMatchObject(note);
  });

  it("keeps an owner's manual overwrite after approval, without rebasing or blocking independent changes", async () => {
    const t = await batch();
    await t.decide();
    const replacement = { ...note, openQuestions: "Newer manual edit" };
    await saveContractNotesForUser(t.userId, t.contractId, replacement, null);
    await t.drain();
    expect(await t.notes()).toMatchObject(replacement);
    expect((await t.contract())?.confirmedJurisdiction).toBe(
      "England and Wales",
    );
    expect((await t.snapshot())?.status).toBe("partial");
    expect((await t.turn())![1]!.content).toContain("nothing was overwritten");
    expect(t.reviews).toEqual([]);
  });

  it.each(["receipt", "replaced", "text"] as const)(
    "withholds an answer if the %s changes between review and publication",
    async (fault) => {
      const t = await batch();
      await t.decide();
      await t.advanceMany(5);
      expect((await t.load()).work.next).toBe("publish");
      if (fault === "receipt")
        await db().query(
          "UPDATE chat_run_actions SET receipt_json=receipt_json - 'revision' WHERE run_id=$1 AND tool='save_notes'",
          [t.id],
        );
      if (fault === "replaced") {
        const revision = (await t.notes())!.updatedAt!;
        await saveContractNotesForUser(
          t.userId,
          t.contractId,
          { ...note, openQuestions: "Later manual version" },
          new Date(revision).toISOString(),
        );
      }
      if (fault === "text")
        await db().query(
          "UPDATE contracts SET text_content='Later terms' WHERE id=$1",
          [t.contractId],
        );
      await t.drain();
      expect((await t.snapshot())?.status).toBe("partial");
      expect((await t.turn())![1]!.content).not.toContain(answer);
    },
  );

  it.each(["pause", "stop", "steer"] as const)(
    "fences the second effect across %s after the first receipt",
    async (type) => {
      const t = await batch("The first change was saved.");
      await t.decide();
      await t.advanceMany(1);
      const run = await t.load();
      const action = prepareAction(
        run,
        await taskContext(run),
        new AbortController().signal,
      );
      const lease = await claimOperation(run, action.operation);
      const commit = await action.execute(lease);
      await t.command(
        type === "steer"
          ? {
              type,
              text: "Leave the jurisdiction alone. Report the first change.",
            }
          : { type },
      );
      await expect(saveStep(lease, commit)).rejects.toMatchObject({
        code: "stale",
      });
      if (type === "pause") {
        expect((await t.contract())?.confirmedJurisdiction).toBeNull();
        await t.command({ type: "resume" });
      }
      await t.restart();
      await t.drain();
      const snap = (await t.snapshot())!;
      expect(snap.status).toBe(type === "stop" ? "cancelled" : "completed");
      expect(snap.effects?.[0]).toMatchObject({
        tool: "save_notes",
        state: "succeeded",
      });
      if (type !== "pause") {
        expect(snap.effects?.[1]).toMatchObject({
          state: "obsolete",
          tool: "set_jurisdiction",
        });
        expect((await t.turn())![1]!.content).toContain(
          "Confirmed jurisdiction — you approved this change, but it was not made.",
        );
      }
      if (type === "stop")
        expect((await t.turn())![1]!.content).toContain(
          "Saved the contract notes.",
        );
      expect((await t.contract())?.confirmedJurisdiction).toBe(
        type === "pause" ? "England and Wales" : null,
      );
      expect(await t.notes()).toMatchObject(note);
    },
  );

  it("cancels an open proposal when the authenticated goal changes", async () => {
    const t = await batch("No change requested.");
    await t.command(t.choose(0));
    await t.command({
      type: "steer",
      text: "Do not change anything. Just read the notes.",
    });
    await expect(t.command(t.choose(1))).rejects.toMatchObject({
      code: "stale",
    });
    await t.drain();
    expect(
      (await getActions(t))
        .filter((a) => a.effect === "local")
        .map((a) => a.state),
    ).toEqual(["obsolete", "obsolete"]);
    expect((await t.notes())?.updatedAt).toBeNull();
    expect((await t.snapshot())?.approvals).toBeUndefined();
  });

  it.each([
    "signature",
    "input",
    "preview",
    "expiry",
    "binding",
    "switch",
    "rotation",
    "amendment",
    "missing-command",
  ] as const)(
    "revalidates %s at dispatch and never writes an invalidated approval",
    async (fault) => {
      const t = await batch();
      await t.decide();
      const change = {
        signature:
          "approval_json=jsonb_set(approval_json,'{signature}','\"different\"')",
        binding:
          "approval_json=jsonb_set(approval_json,'{binding}','\"different\"')",
        input:
          "input_json=jsonb_set(input_json,'{openQuestions}','\"different\"')",
        preview:
          "approval_json=jsonb_set(approval_json,'{preview,input,openQuestions}','\"different\"')",
        expiry:
          "approval_json=jsonb_set(approval_json,'{preview,expiresAt}','\"2001-01-01T00:00:00.000Z\"')",
      };
      if (fault === "switch") vi.stubEnv("CHAT_TASK_APPROVALS", "0");
      else if (fault === "rotation")
        vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", key + "-changed");
      else if (fault === "amendment")
        await db().query(
          "UPDATE chat_runs SET work_json=jsonb_set(work_json,'{amendments}','[\"Another instruction\"]') WHERE id=$1",
          [t.id],
        );
      else if (fault === "missing-command")
        await db().query(
          "DELETE FROM chat_run_commands WHERE run_id=$1 AND seq=1",
          [t.id],
        );
      else
        await db().query(
          "UPDATE chat_run_actions SET " +
            change[fault] +
            " WHERE run_id=$1 AND tool='save_notes'",
          [t.id],
        );
      await t.drain();
      expect((await t.snapshot())?.status).toBe("blocked");
      expect((await t.notes())?.updatedAt).toBeNull();
      expect((await t.contract())?.confirmedJurisdiction).toBeNull();
    },
  );

  it("expires a partial approval and releases the thread without applying it", async () => {
    const t = await batch();
    await t.command(t.choose(0));
    await db().query(
      "UPDATE chat_runs SET frozen_at=now()-interval '25 hours' WHERE id=$1",
      [t.id],
    );
    await expect(t.command(t.choose(1))).rejects.toMatchObject({
      code: "stale",
    });
    await t.drain();
    expect((await t.snapshot())?.status).toBe("blocked");
    expect((await t.snapshot())?.effects).toMatchObject([
      { state: "obsolete", tool: "save_notes" },
    ]);
    expect((await t.turn())![1]!.content).toContain(
      "Contract notes — you approved this change, but it was not made.",
    );
    expect((await t.notes())?.updatedAt).toBeNull();
    expect(
      (await getActions(t))
        .filter((a) => a.effect === "local")
        .map((a) => a.state),
    ).toEqual(["obsolete", "obsolete"]);
  });

  it("does not treat two contract receipts as evidence of an external send", async () => {
    const t = await batch(
      "I saved your contract notes. I sent the invitation.",
    );
    await t.decide();
    await t.drain();
    expect((await t.snapshot())?.status).toBe("partial");
    expect(t.reviews).toEqual([]);
    expect((await t.turn())![1]!.content).not.toContain("sent the invitation");
  });

  it("deletes an active run and queued work with its contract, preventing late writes", async () => {
    const t = await batch();
    await t.command({ type: "queue_next", text: "Review it next." });
    await t.decide();
    const run = await t.load();
    const action = prepareAction(
      run,
      await taskContext(run),
      new AbortController().signal,
    );
    const lease = await claimOperation(run, action.operation);
    const commit = await action.execute(lease);
    const other = await taskOwner();
    expect(
      await deleteContractForUser({
        userId: other.userId,
        contractId: t.contractId,
      }),
    ).toEqual({ deleted: false });
    expect((await t.snapshot())?.queued).toBe("Review it next.");
    expect(
      await deleteContractForUser({
        userId: t.userId,
        contractId: t.contractId,
      }),
    ).toEqual({ deleted: true });
    await expect(saveStep(lease, commit)).rejects.toMatchObject({
      code: "gone",
    });
    expect(
      (
        await db().query("SELECT id FROM chat_runs WHERE thread_id=$1", [
          t.threadId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(await t.snapshot()).toBeNull();
    expect((await t.advance()).state).toBe("done");
    expect(await getActions(t)).toEqual([]);
    expect(
      (
        await db().query(
          "SELECT 1 FROM chat_admissions WHERE slot_kind='task' AND principal=$1",
          [admissionLimits(t.userId).principal],
        )
      ).rowCount,
    ).toBe(0);
  });

  it("rejects cross-owner targets and refuses a switch from an existing contract thread", async () => {
    const { owner, contractId } = await setup();
    const other = await taskOwner();
    const input = {
      text: "read it",
      files: [],
      budgetMinutes: 30 as const,
      focusContractId: contractId,
    };
    await expect(acceptRun(other, randomUUID(), input)).rejects.toMatchObject({
      code: "gone",
    });
    const t = await task(
      "Read the contract.",
      (i) =>
        i
          ? "It has a notice period."
          : [{ name: "read_contract", input: { contractId } }],
      { owner, focusContractId: contractId },
    );
    await t.drain();
    const otherContract = await createContractForUser({
      userId: owner.userId,
      title: "Another contract",
    });
    await expect(
      acceptRun(owner, randomUUID(), {
        ...input,
        focusContractId: otherContract.id,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      acceptRun(owner, randomUUID(), { ...input, focusContractId: undefined }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("blocks an absent or invented quotation until the exact requested text is verified", async () => {
    const { owner, contractId } = await setup();
    vi.stubEnv("CHAT_TASK_APPROVALS", "0");
    const t = await task(
      "Quote the termination clause.",
      (i) =>
        i === 0
          ? [{ name: "read_contract", input: { contractId } }]
          : i === 1
            ? "There is a termination provision."
            : i === 2
              ? "“Either party can end this immediately with no notice.”"
              : "“" + text + "”",
      { owner, focusContractId: contractId },
    );
    await t.drain();
    expect(t.prompts).toHaveLength(4);
    expect(t.reviews).toHaveLength(1);
    expect((await t.snapshot())?.status).toBe("completed");
    expect((await t.turn())![1]!.quoteChecks).toMatchObject({
      contractId,
      checks: [{ status: "found", quote: text.slice(0, -1) }],
    });
    expect((await getAccountExportForUser(t.userId)).chatRunActions).toEqual(
      [],
    );
  });

  it("signs the server-resolved checklist label and a listed party alongside a mixed read", async () => {
    const { owner, contractId } = await setup();
    await db().query("UPDATE contracts SET text_content=$2 WHERE id=$1", [
      contractId,
      CONTRACT_TEXT,
    ]);
    const userId = owner.userId;
    const contract = await getContractWithLatestAnalysisForUser(
      userId,
      contractId,
    );
    const { id: analysisId } = await createAnalysisForContract({
      userId,
      contractId,
      expectedRevision: contract!.revision,
      riskBadge: "LOW",
      resultJson: {
        ...JSON.parse(
          JSON.stringify(storedAnalysis()).replaceAll(CONTRACT_ID, contractId),
        ),
        parties: ["The Gym", "The Member"],
      },
      llmProvider: "local",
      llmModel: "fixture",
    });
    const itemKey = unstatedDecisionKey("Term");
    const t = await task(
      "Set my party to The Member. Record a decision to accept the Term item.",
      (i) =>
        i === 0
          ? [
              { name: "get_analysis", input: { contractId } },
              { name: "list_decisions", input: { contractId } },
            ]
          : i === 1
            ? [
                {
                  name: "record_decision",
                  input: {
                    contractId,
                    analysisId,
                    itemKey,
                    state: "accepted",
                    reason: "Agreed",
                    expectedUpdatedAt: null,
                    itemLabel: "Unrelated model label",
                  },
                },
                { name: "read_contract", input: { contractId } },
                {
                  name: "set_party",
                  input: {
                    contractId,
                    party: "The Member",
                    expectedUpdatedAt: null,
                  },
                },
              ]
            : "I recorded your decision and set the confirmed party.",
      { owner, focusContractId: contractId },
    );
    // The batch's read_contract runs before the approvals appear (WP2 §2.7): plan, two
    // decisions, two reads of the first batch, then this batch's read.
    await t.advanceMany(5);
    expect(await t.snapshot()).toMatchObject({
      status: "working",
      message: "Working on the independent steps before your approval",
    });
    // The clock freezes only once the owner is asked.
    expect((await t.load()).expiresAt).toBeNull();
    await t.advanceMany(1);
    expect((await t.snapshot())?.status).toBe("needs_input");
    expect((await t.load()).expiresAt).not.toBeNull();
    const approvals = (await t.snapshot())?.approvals;
    expect(approvals).toMatchObject([
      { tool: "record_decision", input: { itemLabel: "Term: Not specified" } },
      { tool: "set_party" },
    ]);
    for (const a of approvals!)
      await t.command({
        type: "approval",
        operationId: a.operationId,
        approved: true,
      });
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(
      (await getContractByIdForUser(userId, contractId))?.confirmedParty,
    ).toBe("The Member");
    expect(await listClarifyDecisionsForUser(userId, contractId)).toMatchObject(
      [{ itemLabel: "Term: Not specified", state: "accepted" }],
    );
    expect(t.reviews[0]).not.toContain("Unrelated model label");
  });

  it("cannot use a foreign target or an unrequested change suggested by a document", async () => {
    const { owner, contractId } = await setup();
    const other = await taskOwner();
    const privateContract = await createContractForUser({
      userId: other.userId,
      title: "Not in this task",
    });
    const t = await task(
      "Read my notes.",
      (i) =>
        i === 0
          ? [
              { name: "get_notes", input: { contractId } },
              {
                name: "read_contract",
                input: { contractId: privateContract.id },
              },
            ]
          : i === 1
            ? [
                {
                  name: "save_notes",
                  input: { ...note, contractId, expectedUpdatedAt: null },
                },
              ]
            : "There are no saved notes.",
      { owner, focusContractId: contractId },
    );
    await t.drain();
    expect(
      (await getActions(t)).find((a) => a.tool === "read_contract")?.state,
    ).toBe("failed");
    expect((await getActions(t)).some((a) => a.effect === "local")).toBe(false);
    expect(t.tools.flat()).not.toContain("save_notes");
    expect(JSON.stringify([t.prompts, t.reviews])).not.toContain(
      privateContract.title,
    );
    expect(
      (await getContractNotesForUser(owner.userId, contractId))?.updatedAt,
    ).toBeNull();
  });

  it("keeps an unanswered legacy approval in the last resumable turn", async () => {
    const { owner, contractId, writes } = await setup();
    const pendingApprovals = [
      {
        tool: "save_notes",
        approvalId: "legacy-approval",
        input: writes[0]!.input,
      },
    ];
    await appendChatMessagesToThread({
      ...owner,
      turnId: randomUUID(),
      messages: [
        {
          role: "user",
          content: "Save my notes",
          metadata: { focusContractId: contractId },
        },
        {
          role: "assistant",
          content: "Review the change",
          metadata: { pendingApprovals },
        },
      ],
    });
    await expect(
      acceptRun(owner, randomUUID(), {
        text: "Read it",
        focusContractId: contractId,
        budgetMinutes: 30,
        files: [],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      (
        await getRecentChatMessagesForThreadForUser(
          owner.userId,
          owner.threadId,
          2,
        )
      )?.at(-1)?.pendingApprovals,
    ).toEqual(pendingApprovals);
  });
});

const sources = loadFrozenSourceSet("scheduling-vendors");
const comparisonRequest = comparisonCase.turns[0]!.user;
const reads = oracle.steps[0]!.tool_calls!;
const NOTES = "Write a TXT note and a PDF summary about spring.";

/** WP2's completion loop through the worker (§2.2, §2.4-§2.7). */
database("WP2 completion loop", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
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
  afterEach(() => vi.unstubAllGlobals());

  const messages = async (t: { userId: string; id: string }) =>
    (await getRunEvents(t.userId, t.id, 0))!.events.map((e) => e.message);

  it("checks a draft batch inline with no extra operation, then blocks the item that fails three times", async () => {
    const t = await task(NOTES, (i) =>
      i === 0
        ? [
            {
              name: "create_file",
              input: { name: "note", format: "txt", content: "Spring" },
            },
          ]
        : "Done.",
    );
    await t.advanceMany(3);
    const checked = await t.load();
    // Plan, decision and draft: the inline check used no claim of its own.
    expect(checked.usage.attempts).toBe(3);
    expect(checked.work.next).toBe("decide");
    expect(checked.work.feedback).toBe(
      "Fix this first: The request asks for a PDF, and no readable PDF file was created. Create it.",
    );
    expect(
      checked.work.records?.map((r) => `${r.family} ${r.subject} ${r.result}`),
    ).toEqual(
      expect.arrayContaining([
        "files file:pdf failed",
        "files file:txt passed",
      ]),
    );
    expect(checked.message).toBe(
      "Checked 0 of 1 requirements so far · 1 to fix.",
    );
    await t.drain();
    expect(t.prompts).toHaveLength(4);
    expect(t.prompts[1]).toContain("Fix this first");
    expect(t.prompts[3]).toContain("This approach has stalled");
    expect((await t.snapshot())?.status).toBe("blocked");
    expect(t.reviews).toHaveLength(0);
    expect(await messages(t)).toContain("Blocked: the PDF.");
  });

  it("writes evidence records after every batch, without opening a draft", async () => {
    const t = await task(
      "Use my attached document. Tell me the season.",
      (i, run) =>
        i === 0
          ? [{ name: "read_file", input: { fileId: run.input.files[0]!.id } }]
          : "Spring.",
      { document: "The season is spring." },
    );
    await t.advanceMany(3);
    const run = await t.load();
    const document = run.input.files[0]!.id;
    expect(run.work.records).toEqual([
      expect.objectContaining({
        family: "evidence",
        subject: `document:${document}`,
        result: "passed",
        requirementId: run.work.requirements[0]!.id,
        verifier: "evidence-v1",
      }),
    ]);
    expect(run.work.coverage?.map((s) => s.kind)).toEqual(["documents"]);
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
  });

  it("names how many vendors' prices serial reads found", async () => {
    // Slotwise and Bookwell: both pages state one monthly price for 12 people.
    const t = await task(comparisonRequest, (i) =>
      i === 0 ? [reads[0]!, reads[2]!] : "Unexpected",
    );
    await t.advanceMany(4);
    expect(await messages(t)).toEqual(
      expect.arrayContaining([
        "Prices found for 1 of 8 products",
        "Prices found for 2 of 8 products",
      ]),
    );
    expect(
      (await t.load()).work.records?.filter((r) =>
        r.subject.startsWith("found:"),
      ),
    ).toHaveLength(2);
  });

  it("offers the note tools, records an assumption and an idea, refuses a link and names checklist gaps", async () => {
    const t = await task(NOTES, (i) =>
      i === 0
        ? [
            {
              name: "update_plan",
              input: {
                items: [{ text: "Write the TXT note", status: "in_progress" }],
              },
            },
            {
              name: "note_assumption",
              input: { text: "Spring means the season, not a water source." },
            },
            {
              name: "suggest_improvement",
              input: { text: "Add a picture from www.example.com." },
            },
            {
              name: "suggest_improvement",
              input: { text: "Add a short poem about blossoms." },
            },
          ]
        : "Unexpected",
    );
    await t.advanceMany(7);
    expect(t.tools[0]).toEqual(
      expect.arrayContaining(["note_assumption", "suggest_improvement"]),
    );
    expect(t.prompts[0]).toContain(
      "Never retry an item marked blocked; finish the other items instead.",
    );
    const actions = await getActions(t);
    expect(actions.map((a) => [a.tool, a.state, a.result])).toEqual([
      ["update_plan", "succeeded", { saved: true, missing: ["1 PDF"] }],
      ["note_assumption", "succeeded", { saved: true }],
      [
        "suggest_improvement",
        "failed",
        { error: "Write the idea as plain text without links or identifiers." },
      ],
      ["suggest_improvement", "succeeded", { saved: true }],
    ]);
    const run = await t.load();
    expect(run.work.assumptions).toEqual([
      "Spring means the season, not a water source.",
    ]);
    expect(run.work.improvements).toEqual(["Add a short poem about blossoms."]);
    expect(t.prompts[1]).toContain("Add a short poem about blossoms.");
    expect(t.prompts[1]).toMatch(/\\?"improvements\\?":/);
  });

  it("puts uncovered points to the reviewer and records each verdict", async () => {
    const t = await task(
      "Draft an email to Alice Smith about the lease renewal.",
      () => "Dear Alice Smith, shall we renew the lease for another year?",
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(t.reviews).toHaveLength(1);
    expect(t.reviews[0]).toContain(
      "Points to confirm from the owner's wording",
    );
    expect(t.reviews[0]).toMatch(
      /[0-9a-f]{16}: Alice Smith → Addressed to Alice Smith/,
    );
    expect(t.reviews[0]).toContain(
      "Check each listed point against the result.",
    );
    const work = (
      await db().query<{ work: RunWork }>(
        "SELECT work_json AS work FROM chat_runs WHERE id=$1",
        [t.id],
      )
    ).rows[0]!.work;
    expect(work.reviewPoints).toEqual(["recipient:alice smith"]);
    expect(
      work.records
        ?.filter((r) => r.family === "review")
        .map((r) => [r.requirementId, r.subject, r.result, r.verifier]),
    ).toEqual(
      work.requirements.map((r) => [r.id, "review", "passed", "review-v2"]),
    );
  });

  it("keeps replay-dropped calls as working-summary lines", async () => {
    const text = Array.from(
      { length: 12 },
      (_, i) => `Section ${i + 1}. ` + "Account details. ".repeat(700),
    ).join("\n");
    const t = await task(
      "Use only my attached document. Report the last section's number.",
      (i, run) =>
        i < 6
          ? [0, 1].map((half) => ({
              name: "read_file",
              input: {
                fileId: run.input.files[0]!.id,
                offset: (i * 2 + half) * 12_000,
              },
            }))
          : "Section 12.",
      { document: text },
    );
    await t.advanceMany(1 + 6 * 3);
    const run = await t.load();
    expect(run.work.summary?.earlier).toEqual([
      "read_file internal-notes.txt → succeeded",
    ]);
    await t.advanceMany(1);
    expect(t.prompts.at(-1)).toMatch(/\\?"summary\\?":/);
    expect(t.prompts.at(-1)).toContain("read_file internal-notes.txt");
  });
});
