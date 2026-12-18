import { sql, type VercelPoolClient } from "@vercel/postgres";
import {
  CONTRACT_TEXT_REVISION,
  type ChatFocusContractRecord,
} from "@/lib/server-db";
import { taskContractsEnabled } from "./policy";
import type { RunRow } from "./types";
import { RunError } from "./store";

export type ContractTarget = {
  contractId: string;
  title: string;
  revision: string;
  analysisId: string | null;
};

export async function contractTarget(
  userId: string,
  contractId: string,
  db?: VercelPoolClient,
) {
  const client = db ?? sql;
  // Lock before reading the latest analysis so a concurrent analysis creation
  // cannot leave the second query on an old READ COMMITTED snapshot.
  const { rows } = await client.query<
    ContractTarget & { confirmedJurisdiction: string | null }
  >(
    `SELECT id AS "contractId", title, ${CONTRACT_TEXT_REVISION} AS revision,
       confirmed_jurisdiction AS "confirmedJurisdiction"
       FROM contracts WHERE user_id=$1 AND id=$2 ${db ? "FOR SHARE" : ""}`,
    [userId, contractId],
  );
  const contract = rows[0];
  if (!contract) return null;
  const latest = await client.query<{ id: string }>(
    `SELECT a.id FROM analyses a JOIN contracts c ON a.contract_id=c.id
      WHERE c.user_id=$1 AND c.id=$2 ORDER BY a.created_at DESC, a.id DESC LIMIT 1`,
    [userId, contractId],
  );
  const { confirmedJurisdiction, ...target } = contract;
  return {
    target: { ...target, analysisId: latest.rows[0]?.id ?? null },
    confirmedJurisdiction,
  };
}

export async function verifiedFocus(
  run: RunRow,
  db?: VercelPoolClient,
): Promise<ChatFocusContractRecord | null> {
  const id = run.input.focusContractId;
  if (!id && !run.focus) return null;
  if (
    !id ||
    !run.focus ||
    run.focus.contractId !== id ||
    run.input.compute ||
    run.runtimeVersion !== 2 ||
    !taskContractsEnabled(run.userId)
  )
    throw new RunError("unverified");
  const current = await contractTarget(run.userId, id, db);
  if (
    !current ||
    current.target.revision !== run.focus.revision ||
    current.target.title !== run.focus.title ||
    current.target.analysisId !== run.focus.analysisId
  )
    throw new RunError("unverified");
  return {
    id,
    title: current.target.title,
    confirmedJurisdiction: current.confirmedJurisdiction,
  };
}
