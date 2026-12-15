import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { VercelPoolClient } from "@vercel/postgres";
import { unstatedDecisionKey } from "../clarify-keys";
import {
  CONTRACT_ID as FIXTURE_CONTRACT_ID,
  CONTRACT_TEXT,
  storedAnalysis,
} from "../fixtures/clarify-analysis";
import {
  createAnalysisForContract,
  createContractForUser,
  deleteContractForUser,
  getContractRevisionForUser,
  getContractWithLatestAnalysisForUser,
  listClarifyDecisionsForUser,
  saveClarifyDecisionForUser,
  saveContractNotesForUser,
  saveContractUploadForUser,
  setContractJurisdictionForUser,
  setContractPartyForUser,
} from "../server-db";
import type { ContractWriteToolName } from "../chat-approval";
import {
  executeContractMutation,
  type ContractMutationResult,
  type ContractMutationTarget,
} from "./contract-mutations";

const TITLE = "Gym membership";
const PARTIES = ["Example Gym Ltd", "The Member"];
const TERM_KEY = unstatedDecisionKey("Term");
const TERM_LABEL = "Term: Not specified";
const PRIVATE_NOTE = "Walk away above forty pounds";

/** The fixture analysis, re-pointed at `contractId`, with two listed parties. */
function analysisFor(contractId: string): Record<string, unknown> {
  return {
    ...(JSON.parse(
      JSON.stringify(storedAnalysis()).replaceAll(
        FIXTURE_CONTRACT_ID,
        contractId,
      ),
    ) as Record<string, unknown>),
    parties: PARTIES,
  };
}

async function analyse(userId: string, contractId: string): Promise<string> {
  const snapshot = await getContractWithLatestAnalysisForUser(
    userId,
    contractId,
  );
  const { id } = await createAnalysisForContract({
    userId,
    contractId,
    expectedRevision: snapshot!.revision,
    riskBadge: "LOW",
    resultJson: analysisFor(contractId),
    llmProvider: "test",
    llmModel: "test",
  });
  return id;
}

/** An analysed contract and the target a task records when the owner asks for a change. */
async function analysedContract(userId: string) {
  const contract = await createContractForUser({ userId, title: TITLE });
  expect(
    await saveContractUploadForUser({
      userId,
      contractId: contract.id,
      projectId: null,
      title: TITLE,
      fileName: "gym.txt",
      storageKey: `contract-mutations-${contract.id}`,
      bucket: "test",
      contentType: "text/plain",
      sizeBytes: CONTRACT_TEXT.length,
      extractionMethod: null,
      extractionConfidence: null,
      text: CONTRACT_TEXT,
    }),
  ).toBe("saved");
  const analysisId = await analyse(userId, contract.id);
  const receipt = await getContractRevisionForUser(userId, contract.id);
  const target: ContractMutationTarget = {
    contractId: contract.id,
    title: receipt!.title,
    revision: receipt!.revision,
    analysisId,
  };
  return { contractId: contract.id, analysisId, target };
}

/**
 * Run the helper inside a transaction this test owns, as the task does, and end it with `finish`.
 * Fails if the helper ended or aborted that transaction, or used any other connection.
 */
async function execute(
  userId: string,
  target: ContractMutationTarget,
  tool: ContractWriteToolName,
  input: unknown,
  finish: "COMMIT" | "ROLLBACK" = "COMMIT",
): Promise<ContractMutationResult> {
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    const now = async () =>
      (await client.query<{ at: string }>("SELECT now()::text AS at")).rows[0]!
        .at;
    const started = await now();
    const connect = vi.spyOn(db(), "connect");
    const query = vi.spyOn(db(), "query");
    let result: ContractMutationResult;
    try {
      result = await executeContractMutation(
        client as unknown as VercelPoolClient,
        userId,
        target,
        tool,
        input,
      );
      expect(connect).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
      query.mockRestore();
    }
    // now() is the transaction's start: the same value means the same transaction is still open.
    expect(await now()).toBe(started);
    await client.query(finish);
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function storedFields(contractId: string) {
  const { rows } = await db().query<{
    party: string | null;
    partyAt: Date | null;
    jurisdiction: string | null;
    jurisdictionAt: Date | null;
  }>(
    `SELECT confirmed_party AS party, party_confirmed_at AS "partyAt",
       confirmed_jurisdiction AS jurisdiction, jurisdiction_confirmed_at AS "jurisdictionAt"
     FROM contracts WHERE id = $1`,
    [contractId],
  );
  return rows[0]!;
}

async function storedNotes(contractId: string) {
  const { rows } = await db().query<{
    acceptanceReasons: string;
    openQuestions: string;
    updatedAt: Date;
  }>(
    `SELECT acceptance_reasons AS "acceptanceReasons", open_questions AS "openQuestions",
       updated_at AS "updatedAt"
     FROM contract_notes WHERE contract_id = $1`,
    [contractId],
  );
  return rows[0] ?? null;
}

const iso = (value: Date | string | null | undefined) =>
  value == null ? null : new Date(value).toISOString();

function refusedWith(result: ContractMutationResult, pattern: RegExp) {
  expect(result.ok).toBe(false);
  expect(result.summary).toMatch(pattern);
}

const decisionInput = (
  contractId: string,
  analysisId: string,
  overrides: Record<string, unknown> = {},
) => ({
  contractId,
  analysisId,
  itemKey: TERM_KEY,
  state: "accepted",
  reason: PRIVATE_NOTE,
  itemLabel: TERM_LABEL,
  expectedUpdatedAt: null,
  ...overrides,
});

database("approved contract changes inside a task's transaction", () => {
  setupTaskDatabase();
  beforeAll(() => {
    vi.stubEnv("CHAT_TASK_CONTRACTS", "1");
    vi.stubEnv("CHAT_TASK_APPROVALS", "1");
  });

  it("saves each field in the caller's transaction, returns its receipt, and leaves commit to the caller", async () => {
    const { userId } = await taskOwner();
    const { contractId, analysisId, target } = await analysedContract(userId);

    // A rolled-back transaction keeps nothing: the helper did not commit on its own.
    const rolledBack = await execute(
      userId,
      target,
      "set_party",
      { contractId, party: PARTIES[0], expectedUpdatedAt: null },
      "ROLLBACK",
    );
    expect(rolledBack).toMatchObject({
      ok: true,
      revision: expect.any(String),
    });
    expect(await storedFields(contractId)).toMatchObject({
      party: null,
      partyAt: null,
    });

    const party = await execute(userId, target, "set_party", {
      contractId,
      party: PARTIES[0],
      expectedUpdatedAt: null,
    });
    let stored = await storedFields(contractId);
    expect(stored.party).toBe(PARTIES[0]);
    expect(party).toEqual({
      ok: true,
      summary: "Saved the confirmed party.",
      revision: iso(stored.partyAt),
    });

    // The receipt is the field's next expectedUpdatedAt.
    const changed = await execute(userId, target, "set_party", {
      contractId,
      party: PARTIES[1],
      expectedUpdatedAt: party.ok ? party.revision : null,
    });
    stored = await storedFields(contractId);
    expect(stored.party).toBe(PARTIES[1]);
    expect(changed).toMatchObject({ ok: true, revision: iso(stored.partyAt) });
    const cleared = await execute(userId, target, "set_party", {
      contractId,
      party: null,
      expectedUpdatedAt: changed.ok ? changed.revision : null,
    });
    expect(cleared).toEqual({
      ok: true,
      summary: "Cleared the confirmed party.",
      revision: null,
    });
    expect(await storedFields(contractId)).toMatchObject({
      party: null,
      partyAt: null,
    });

    const jurisdiction = await execute(userId, target, "set_jurisdiction", {
      contractId,
      jurisdiction: "England  and   Wales",
      expectedUpdatedAt: null,
    });
    stored = await storedFields(contractId);
    expect(stored.jurisdiction).toBe("England and Wales");
    expect(jurisdiction).toEqual({
      ok: true,
      summary: "Saved the confirmed jurisdiction.",
      revision: iso(stored.jurisdictionAt),
    });

    const notes = await execute(userId, target, "save_notes", {
      contractId,
      acceptanceReasons: PRIVATE_NOTE,
      openQuestions: "",
      expectedUpdatedAt: null,
    });
    const savedNotes = await storedNotes(contractId);
    expect(savedNotes).toMatchObject({
      acceptanceReasons: PRIVATE_NOTE,
      openQuestions: "",
    });
    expect(notes).toEqual({
      ok: true,
      summary: "Saved the contract notes.",
      revision: iso(savedNotes!.updatedAt),
    });
    const notesAgain = await execute(userId, target, "save_notes", {
      contractId,
      acceptanceReasons: "",
      openQuestions: PRIVATE_NOTE,
      expectedUpdatedAt: notes.ok ? notes.revision : null,
    });
    expect(notesAgain).toMatchObject({
      ok: true,
      revision: iso((await storedNotes(contractId))!.updatedAt),
    });

    const decision = await execute(
      userId,
      target,
      "record_decision",
      decisionInput(contractId, analysisId),
    );
    const decisions = await listClarifyDecisionsForUser(userId, contractId);
    expect(decisions).toHaveLength(1);
    expect(decisions![0]).toMatchObject({
      analysisId,
      itemKey: TERM_KEY,
      sourceRevision: target.revision,
      state: "accepted",
      reason: PRIVATE_NOTE,
      itemLabel: TERM_LABEL,
    });
    expect(decision).toEqual({
      ok: true,
      summary: 'Recorded the decision "Accepted" on one Before you sign item.',
      revision: iso(decisions![0]!.updatedAt),
    });
    const resolved = await execute(
      userId,
      target,
      "record_decision",
      decisionInput(contractId, analysisId, {
        state: "resolved",
        expectedUpdatedAt: decision.ok ? decision.revision : null,
      }),
    );
    expect(resolved).toMatchObject({ ok: true });
    expect(
      (await listClarifyDecisionsForUser(userId, contractId))![0],
    ).toMatchObject({
      state: "resolved",
    });

    // Summaries name the field, never the contract, values or notes.
    for (const result of [
      party,
      changed,
      jurisdiction,
      notes,
      notesAgain,
      decision,
      resolved,
    ]) {
      expect(result.summary).not.toContain(TITLE);
      expect(result.summary).not.toContain(PRIVATE_NOTE);
      expect(result.summary).not.toContain("Example Gym");
      expect(result.summary).not.toContain("Wales");
    }
  });

  it("refuses a stale expectedUpdatedAt for that field without rebasing, and keeps the transaction usable", async () => {
    const { userId } = await taskOwner();
    const { contractId, analysisId, target } = await analysedContract(userId);

    const party = await setContractPartyForUser({
      userId,
      contractId,
      party: PARTIES[0]!,
      expectedUpdatedAt: null,
    });
    expect(party.status).toBe("saved");
    const partyBefore = await storedFields(contractId);
    refusedWith(
      await execute(userId, target, "set_party", {
        contractId,
        party: PARTIES[1],
        expectedUpdatedAt: null,
      }),
      /confirmed party changed since the approved change/,
    );
    refusedWith(
      await execute(userId, target, "set_party", {
        contractId,
        party: PARTIES[1],
        expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
      }),
      /nothing was overwritten/,
    );
    expect(await storedFields(contractId)).toEqual(partyBefore);

    // Another field's receipt does not gate this one.
    expect(
      await execute(userId, target, "set_jurisdiction", {
        contractId,
        jurisdiction: "Ontario",
        expectedUpdatedAt: null,
      }),
    ).toMatchObject({ ok: true });
    const jurisdictionBefore = await storedFields(contractId);
    refusedWith(
      await execute(userId, target, "set_jurisdiction", {
        contractId,
        jurisdiction: "Quebec",
        expectedUpdatedAt: null,
      }),
      /confirmed jurisdiction changed since the approved change/,
    );
    expect(
      await setContractJurisdictionForUser({
        userId,
        contractId,
        jurisdiction: "Quebec",
        expectedUpdatedAt: iso(jurisdictionBefore.jurisdictionAt),
      }),
    ).toMatchObject({ status: "saved" });
    refusedWith(
      await execute(userId, target, "set_jurisdiction", {
        contractId,
        jurisdiction: "Ontario",
        expectedUpdatedAt: iso(jurisdictionBefore.jurisdictionAt),
      }),
      /nothing was overwritten/,
    );
    expect((await storedFields(contractId)).jurisdiction).toBe("Quebec");

    expect(
      await saveContractNotesForUser(
        userId,
        contractId,
        { acceptanceReasons: "Kept", openQuestions: "" },
        null,
      ),
    ).toMatchObject({ status: "saved" });
    const notesBefore = await storedNotes(contractId);
    refusedWith(
      await execute(userId, target, "save_notes", {
        contractId,
        acceptanceReasons: PRIVATE_NOTE,
        openQuestions: "",
        expectedUpdatedAt: null,
      }),
      /contract notes changed since the approved change/,
    );
    refusedWith(
      await execute(userId, target, "save_notes", {
        contractId,
        acceptanceReasons: PRIVATE_NOTE,
        openQuestions: "",
        expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
      }),
      /nothing was overwritten/,
    );
    expect(await storedNotes(contractId)).toEqual(notesBefore);

    expect(
      await saveClarifyDecisionForUser(
        userId,
        contractId,
        {
          analysisId,
          itemKey: TERM_KEY,
          state: "open",
          reason: "Kept",
          itemLabel: TERM_LABEL,
        },
        null,
      ),
    ).toMatchObject({ status: "saved" });
    const decisionsBefore = await listClarifyDecisionsForUser(
      userId,
      contractId,
    );
    refusedWith(
      await execute(
        userId,
        target,
        "record_decision",
        decisionInput(contractId, analysisId),
      ),
      /checklist decision changed since the approved change/,
    );
    refusedWith(
      await execute(
        userId,
        target,
        "record_decision",
        decisionInput(contractId, analysisId, {
          expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
        }),
      ),
      /nothing was overwritten/,
    );
    expect(await listClarifyDecisionsForUser(userId, contractId)).toEqual(
      decisionsBefore,
    );
  });

  it("refuses when the title, text revision or latest analysis differ from the approved target", async () => {
    const { userId } = await taskOwner();
    const { contractId, analysisId, target } = await analysedContract(userId);
    const party = { contractId, party: PARTIES[0], expectedUpdatedAt: null };

    refusedWith(
      await execute(
        userId,
        { ...target, title: "Another title" },
        "set_party",
        party,
      ),
      /title changed/,
    );
    refusedWith(
      await execute(
        userId,
        { ...target, revision: `sha256:${"0".repeat(64)}` },
        "set_party",
        party,
      ),
      /text changed/,
    );
    refusedWith(
      await execute(
        userId,
        { ...target, analysisId: null },
        "set_party",
        party,
      ),
      /latest analysis changed/,
    );
    refusedWith(
      await execute(
        userId,
        target,
        "record_decision",
        decisionInput(contractId, randomUUID()),
      ),
      /analysis other than the latest/,
    );

    // A re-analysis after the request stales every field, not only the analysis-bound ones.
    const newer = await analyse(userId, contractId);
    refusedWith(
      await execute(userId, target, "set_jurisdiction", {
        contractId,
        jurisdiction: "Ontario",
        expectedUpdatedAt: null,
      }),
      /latest analysis changed/,
    );
    refusedWith(
      await execute(
        userId,
        target,
        "record_decision",
        decisionInput(contractId, analysisId),
      ),
      /latest analysis changed/,
    );
    expect(await storedFields(contractId)).toMatchObject({
      party: null,
      jurisdiction: null,
    });
    expect(await listClarifyDecisionsForUser(userId, contractId)).toEqual([]);

    // The same change against the current target goes through.
    expect(
      await execute(
        userId,
        { ...target, analysisId: newer },
        "record_decision",
        decisionInput(contractId, newer),
      ),
    ).toMatchObject({ ok: true });
  });

  it("refuses other owners, deleted contracts, disabled switches, invalid input and unlisted values without writing", async () => {
    const { userId } = await taskOwner();
    const other = await taskOwner();
    const { contractId, analysisId, target } = await analysedContract(userId);
    const party = { contractId, party: PARTIES[0], expectedUpdatedAt: null };

    refusedWith(
      await execute(other.userId, target, "set_party", party),
      /no longer available/,
    );

    vi.stubEnv("CHAT_TASK_APPROVALS", "0");
    try {
      refusedWith(
        await execute(userId, target, "set_party", party),
        /turned off/,
      );
    } finally {
      vi.stubEnv("CHAT_TASK_APPROVALS", "1");
    }

    refusedWith(
      await execute(
        userId,
        target,
        "read_contract" as string as ContractWriteToolName,
        party,
      ),
      /not a contract change/,
    );
    refusedWith(
      await execute(
        userId,
        { ...target, contractId: "not-a-contract" },
        "set_party",
        party,
      ),
      /no valid contract target/,
    );
    refusedWith(
      await execute(userId, target, "set_party", {
        ...party,
        contractId: randomUUID(),
      }),
      /different contract/,
    );
    refusedWith(
      await execute(userId, target, "set_party", { ...party, extra: true }),
      /no longer passes validation/,
    );
    refusedWith(
      await execute(userId, target, "set_party", {
        contractId,
        party: PARTIES[0],
      }),
      /no longer passes validation/,
    );
    refusedWith(
      await execute(userId, target, "save_notes", {
        contractId,
        acceptanceReasons: "a\u0000b",
        openQuestions: "",
        expectedUpdatedAt: null,
      }),
      /no longer passes validation/,
    );
    refusedWith(
      await execute(
        userId,
        target,
        "record_decision",
        decisionInput(contractId, analysisId, { itemLabel: " " }),
      ),
      /no longer passes validation/,
    );
    refusedWith(
      await execute(userId, target, "set_jurisdiction", {
        contractId,
        jurisdiction: "Unknown",
        expectedUpdatedAt: null,
      }),
      /no longer passes validation/,
    );
    refusedWith(
      await execute(userId, target, "set_party", {
        ...party,
        party: "Someone Else Ltd",
      }),
      /not listed/,
    );
    refusedWith(
      await execute(
        userId,
        target,
        "record_decision",
        decisionInput(contractId, analysisId, {
          itemKey: "v1:question:0000000000000000",
        }),
      ),
      /no longer matches exactly one item/,
    );
    expect(await storedFields(contractId)).toMatchObject({
      party: null,
      jurisdiction: null,
    });
    expect(await storedNotes(contractId)).toBeNull();
    expect(await listClarifyDecisionsForUser(userId, contractId)).toEqual([]);

    expect(await deleteContractForUser({ userId, contractId })).toEqual({
      deleted: true,
    });
    refusedWith(
      await execute(userId, target, "set_party", party),
      /no longer available/,
    );
    refusedWith(
      await execute(userId, target, "save_notes", {
        contractId,
        acceptanceReasons: PRIVATE_NOTE,
        openQuestions: "",
        expectedUpdatedAt: null,
      }),
      /no longer available/,
    );
  });

  it("holds the contract row lock until the caller's transaction ends", async () => {
    const { userId } = await taskOwner();
    const { contractId, target } = await analysedContract(userId);
    const writer = await db().connect();
    const other = await db().connect();
    try {
      await writer.query("BEGIN");
      expect(
        await executeContractMutation(
          writer as unknown as VercelPoolClient,
          userId,
          target,
          "set_jurisdiction",
          { contractId, jurisdiction: "Ontario", expectedUpdatedAt: null },
        ),
      ).toMatchObject({ ok: true });
      // A re-analysis or deletion would need this lock, so it cannot slip in before the caller
      // stores its receipt and commits.
      await other.query("SET lock_timeout = '200ms'");
      await expect(
        other.query("SELECT id FROM contracts WHERE id = $1 FOR UPDATE", [
          contractId,
        ]),
      ).rejects.toMatchObject({ code: "55P03" });
      await writer.query("COMMIT");
      expect(
        (
          await other.query(
            "SELECT id FROM contracts WHERE id = $1 FOR UPDATE",
            [contractId],
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      await writer.query("ROLLBACK").catch(() => {});
      await other.query("RESET lock_timeout").catch(() => {});
      writer.release();
      other.release();
    }
    expect((await storedFields(contractId)).jurisdiction).toBe("Ontario");
  });
});
