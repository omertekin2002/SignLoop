import type { VercelPoolClient } from "@vercel/postgres";
import { isRecord } from "@/lib/utils";
import {
  isContractWriteToolName,
  type ContractWriteToolName,
} from "@/lib/chat-approval";
import { requestedContractWrites } from "./contract-menu";
import { taskApprovalsEnabled } from "./policy";
import { canonicalDigest, RunError } from "./store";
import type { RunAction, RunRow } from "./types";

const fields: Record<ContractWriteToolName, string> = {
  save_notes: "contract notes",
  set_party: "confirmed party",
  set_jurisdiction: "confirmed jurisdiction",
  record_decision: "checklist decision",
};

// Require the right operation. A receipt for notes says nothing about the
// party, a second decision, or a message the model says it sent.
export function contractReceipt(a: RunAction) {
  return (
    a.effect === "local" &&
    isContractWriteToolName(a.tool) &&
    a.approved === true &&
    a.state === "succeeded" &&
    a.digest === canonicalDigest([a.tool, a.input]) &&
    a.approval?.preview.kind === "contract" &&
    a.approval.preview.operationId === a.id &&
    a.approval.preview.tool === a.tool &&
    canonicalDigest(a.approval.preview.input) === canonicalDigest(a.input) &&
    isRecord(a.receipt) &&
    a.receipt.kind === "contract-v1" &&
    a.receipt.operationId === a.id &&
    a.receipt.ok === true &&
    typeof a.receipt.summary === "string" &&
    !!a.receipt.summary &&
    (a.receipt.revision === null || typeof a.receipt.revision === "string")
  );
}

const claimedFields: Record<ContractWriteToolName, RegExp> = {
  save_notes: /\b(?:notes?|acceptance reasons?|open questions?)\b/i,
  set_party: /\b(?:part(?:y|ies)|your side|my side)\b/i,
  set_jurisdiction: /\b(?:jurisdiction|governing law|region)\b/i,
  record_decision: /\b(?:decision|checklist|finding)\b/i,
};

export function checkContractResults(
  run: RunRow,
  actions: RunAction[],
  answer: string,
  failures: string[],
) {
  const required = new Set(run.focus ? requestedContractWrites(run) : []);
  for (const clause of answer.split(/[.!?;\n]+|\b(?:and|but)\b/i)) {
    if (
      !/\b(?:(?:I|we)(?:['’]ve| have)? (?:just |already )?|successfully |(?:was |were |is |are |has been |have been )|^)(?:saved|updated|changed|set|cleared|recorded|marked|stored|confirmed(?!\s+(?:which|whether|that|who|what|why|how)))\b/i.test(
        clause.trim(),
      )
    )
      continue;
    for (const name of Object.keys(fields) as ContractWriteToolName[])
      if (claimedFields[name].test(clause)) required.add(name);
  }
  for (const name of required) {
    if (actions.some((a) => a.tool === name && contractReceipt(a))) continue;
    const declined = actions.some(
      (a) => a.tool === name && a.state === "denied",
    );
    failures.push(
      declined
        ? "The owner declined the change to the " +
            fields[name] +
            ". Do not retry or claim it was made."
        : "There is no confirmed receipt for the " +
            fields[name] +
            ". Do not claim a change that was not made.",
    );
  }
}

/** The contract is locked by verifiedFocus. Check that each saved field
 * still matches the returned revision and the exact approved values.
 * A later manual edit is not silently replaced by repeating the operation. */
export async function confirmContractResults(
  db: VercelPoolClient,
  run: RunRow,
  actions: RunAction[],
) {
  for (const a of actions) {
    if (a.effect !== "local" || a.state !== "succeeded") continue;
    if (
      !taskApprovalsEnabled(run.userId) ||
      !run.focus ||
      !contractReceipt(a) ||
      !isRecord(a.input) ||
      !isRecord(a.receipt) ||
      a.input.contractId !== run.focus.contractId
    )
      throw new RunError("unverified");
    const args = [run.userId, run.focus.contractId, a.receipt.revision];
    let matches = false;
    switch (a.tool) {
      case "save_notes":
        matches = !!(
          await db.query(
            `SELECT 1 FROM contract_notes WHERE user_id=$1 AND contract_id=$2
            AND date_trunc('milliseconds',updated_at)=$3::timestamptz
            AND acceptance_reasons=$4 AND open_questions=$5 FOR SHARE`,
            [...args, a.input.acceptanceReasons, a.input.openQuestions],
          )
        ).rowCount;
        break;
      case "set_party":
      case "set_jurisdiction": {
        const field = a.tool === "set_party" ? "party" : "jurisdiction";
        matches = !!(
          await db.query(
            `SELECT 1 FROM contracts WHERE user_id=$1 AND id=$2
            AND date_trunc('milliseconds',${field}_confirmed_at) IS NOT DISTINCT FROM $3::timestamptz
            AND confirmed_${field} IS NOT DISTINCT FROM $4::text`,
            [...args, a.input[field]],
          )
        ).rowCount;
        break;
      }
      case "record_decision":
        matches = !!(
          await db.query(
            `SELECT 1 FROM clarify_decisions WHERE user_id=$1 AND contract_id=$2
            AND date_trunc('milliseconds',updated_at)=$3::timestamptz
            AND analysis_id=$4 AND item_key=$5 AND state=$6 AND reason=$7 AND item_label=$8
            AND source_revision=$9 FOR SHARE`,
            [
              ...args,
              a.input.analysisId,
              a.input.itemKey,
              a.input.state,
              a.input.reason,
              a.input.itemLabel,
              run.focus.revision,
            ],
          )
        ).rowCount;
        break;
    }
    if (!matches) throw new RunError("unverified");
  }
}
