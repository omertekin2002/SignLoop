// What the suites about an owner's part in a turn share: owners who are cleaned up afterwards, an
// analysed contract, and commands sent through the route. Import after test-route.ts. Tests only.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, vi } from "vitest";
import { POST } from "@/app/api/chat/route";
import { POST as command } from "@/app/api/chat/runs/[id]/commands/route";
import { POST as queueCommand } from "@/app/api/chat/threads/[id]/queue/route";
import { db } from "../chat-runs/test-database";
import { unstatedDecisionKey } from "../clarify-keys";
import {
  CONTRACT_ID as FIXTURE_CONTRACT_ID,
  CONTRACT_TEXT,
  storedAnalysis,
} from "../fixtures/clarify-analysis";
import { admissionLimits } from "../inference-policy";
import {
  createAnalysisForContract,
  createContractForUser,
  getChatThreadByIdForUser,
  getContractWithLatestAnalysisForUser,
} from "../server-db";
import type { TurnAction } from "./approvals";
import { loadLiveTurn } from "./store";
import {
  accountState,
  chatRequest,
  commandRequest,
  readLines,
  runOf,
  turnOwner,
  type Reply,
} from "./test-host";
import { afterwards, resetRoute, signIn, useModel as scriptModel } from "./test-route";
import type { TurnOwner } from "./types";

export const PARTIES = ["Example Gym Ltd", "The Member"];
export const TERM_KEY = unstatedDecisionKey("Term");
export const TERM_LABEL = "Term: Not specified";
export const SECRET = "test-approval-secret-of-32-characters!";

export function ownerSuite() {
  const owners: TurnOwner[] = [];
  beforeEach(() => {
    resetRoute();
    vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", SECRET);
    // Turns do not need the switches of saved tasks for any of this.
    for (const name of ["CONTRACTS", "APPROVALS", "FILES"])
      vi.stubEnv(`CHAT_TASK_${name}`, "0");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.useRealTimers();
    const left = owners.splice(0);
    for (const { userId } of left) {
      await db().query("DELETE FROM chat_threads WHERE user_id=$1", [userId]);
      await db().query("DELETE FROM contracts WHERE user_id=$1", [userId]);
    }
    await afterwards();
    for (const { userId } of left)
      await db().query("DELETE FROM chat_admissions WHERE principal=$1", [
        admissionLimits(userId).principal,
      ]);
    await db().query("SELECT set_chat_turn_controls(true, NULL)");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  return {
    async owner(): Promise<TurnOwner> {
      const created = await turnOwner();
      owners.push(created);
      signIn(created.userId);
      return created;
    },
  };
}

/** A contract with text and an analysis that describes it. */
export async function analysedContract(userId: string, title = "Gym membership") {
  const { id } = await createContractForUser({ userId, title });
  await db().query("UPDATE contracts SET text_content=$2 WHERE id=$1", [id, CONTRACT_TEXT]);
  const snapshot = await getContractWithLatestAnalysisForUser(userId, id);
  const analysis = await createAnalysisForContract({
    userId,
    contractId: id,
    expectedRevision: snapshot!.revision,
    riskBadge: "LOW",
    resultJson: {
      ...(JSON.parse(
        JSON.stringify(storedAnalysis()).replaceAll(FIXTURE_CONTRACT_ID, id),
      ) as Record<string, unknown>),
      parties: PARTIES,
    },
    llmProvider: "test",
    llmModel: "test",
  });
  return { id, analysisId: analysis.id };
}

export const notesCall = (contractId: string, openQuestions = "Who pays?", expectedUpdatedAt: string | null = null) => ({
  name: "save_notes",
  input: { contractId, acceptanceReasons: "", openQuestions, expectedUpdatedAt },
});
export const notesOf = async (contractId: string) =>
  (await db().query("SELECT * FROM contract_notes WHERE contract_id=$1", [contractId])).rows;

/** The script's replies in order; the last one repeats. */
export const inOrder = (replies: Reply[]) =>
  scriptModel((_call, index) => replies[Math.min(index, replies.length - 1)]!);

/** Send a message and read its reply until the request ends. */
export async function ask(o: TurnOwner, text: string, extra?: Record<string, unknown>) {
  const lines = await readLines(await POST(chatRequest(o, text, extra))).all();
  return { lines, id: runOf(lines).id };
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
export const send = (id: string, body: object, commandId = randomUUID()) =>
  command(commandRequest(body, commandId), params(id));
export const queue = (threadId: string, body: object, commandId = randomUUID()) =>
  queueCommand(commandRequest(body, commandId), params(threadId));

/** The end of whatever answered: a turn's lines, or a receipt. */
export async function finish(response: Response) {
  if (response.headers.get("Content-Type")?.includes("ndjson"))
    return { status: response.status, lines: await readLines(response).all(), body: null };
  return { status: response.status, lines: [], body: (await response.json()) as Record<string, unknown> };
}
export const live = async (o: TurnOwner, id: string) => (await loadLiveTurn(o.userId, id))!;
export const threadOf = async (o: TurnOwner) =>
  (await getChatThreadByIdForUser(o.userId, o.threadId))!;
export const account = (o: TurnOwner) =>
  accountState(admissionLimits(o.userId).principal);
export const rowsOf = async (id: string) =>
  (
    await db().query<
      Pick<TurnAction, "id" | "tool" | "state" | "approved"> & {
        input_json: Record<string, unknown>;
        result_json: unknown;
        approval_json: Record<string, unknown> | null;
      }
    >("SELECT * FROM chat_run_actions WHERE run_id=$1 ORDER BY batch, ordinal", [id])
  ).rows;
