import type { VercelPoolClient } from "@vercel/postgres";
import { z } from "zod";
import {
  isContractWriteToolName,
  type ContractWriteToolName,
} from "@/lib/chat-approval";
import {
  CLARIFY_DECISION_KEY_MAX_CHARACTERS,
  CLARIFY_DECISION_LABEL_MAX_CHARACTERS,
  CLARIFY_DECISION_REASON_MAX_CHARACTERS,
  CLARIFY_DECISION_STATE_LABELS,
  CLARIFY_DECISION_STATES,
} from "@/lib/clarify-decision-constants";
import { CONTRACT_NOTE_MAX_CHARACTERS } from "@/lib/contract-notes-constants";
import { MAX_PARTY_LENGTH } from "@/lib/contract-party";
import {
  confirmedRegion,
  MAX_JURISDICTION_LENGTH,
} from "@/lib/regional-comparisons";
import { isSubstantiveText } from "@/lib/substantive-text";
import {
  lockContractMutationTarget,
  saveClarifyDecisionInTransaction,
  saveContractNotesInTransaction,
  setContractJurisdictionWithClient,
  setContractPartyWithClient,
} from "@/lib/server-db";
import { isUuid } from "@/lib/utils";
import { taskApprovalsEnabled, taskContractsEnabled } from "./policy";

// One approved contract write, executed inside the caller's open transaction: the caller checks the
// approval, calls this, and stores the receipt before it commits. Nothing here begins, commits or
// rolls back, opens another connection, or retries: a changed target or field fails, and the owner
// decides again. Summaries name the field and the outcome, never titles, values or notes.

/** The contract as the change was proposed and approved. */
export type ContractMutationTarget = {
  contractId: string;
  title: string;
  /** The text revision (`sha256:…`), as getContractRevisionForUser reports it. */
  revision: string;
  /** The latest analysis when the change was requested; null when there was none. */
  analysisId: string | null;
};

export type ContractMutationResult =
  /** `revision` is the changed field's new receipt timestamp; null once the field is cleared. */
  | { ok: true; summary: string; revision: string | null }
  | { ok: false; summary: string };

// The same validation as the write tools in lib/contract-tools.ts. The input is the SDK-validated
// one, so record_decision carries the itemLabel its validation resolved from the latest analysis.
const ITEM_KEY_PATTERN = /^v[0-9]+:[a-z]+:[a-z0-9:-]+$/;
const noNul = (value: string) => !value.includes("\u0000");
const codePoints = (value: string) => [...value].length;
const contractIdField = z.string().trim().refine(isUuid);
const expectedUpdatedAtField = z.iso.datetime({ offset: true }).nullable();
const noteTextField = z
  .string()
  .refine(noNul)
  .refine((value) => codePoints(value) <= CONTRACT_NOTE_MAX_CHARACTERS);

const RecordDecisionInput = z.strictObject({
  contractId: contractIdField,
  analysisId: z.string().trim().refine(isUuid),
  itemKey: z
    .string()
    .max(CLARIFY_DECISION_KEY_MAX_CHARACTERS)
    .regex(ITEM_KEY_PATTERN),
  state: z.enum(CLARIFY_DECISION_STATES),
  reason: z
    .string()
    .refine(noNul)
    .refine(
      (value) => codePoints(value) <= CLARIFY_DECISION_REASON_MAX_CHARACTERS,
    ),
  itemLabel: z
    .string()
    .refine(noNul)
    .refine((value) => value.trim().length > 0)
    .refine(
      (value) => codePoints(value) <= CLARIFY_DECISION_LABEL_MAX_CHARACTERS,
    ),
  expectedUpdatedAt: expectedUpdatedAtField,
});

const SaveNotesInput = z.strictObject({
  contractId: contractIdField,
  acceptanceReasons: noteTextField,
  openQuestions: noteTextField,
  expectedUpdatedAt: expectedUpdatedAtField,
});

const SetPartyInput = z.strictObject({
  contractId: contractIdField,
  party: z
    .string()
    .trim()
    .min(1)
    .refine(noNul)
    .refine((value) => codePoints(value) <= MAX_PARTY_LENGTH)
    .nullable(),
  expectedUpdatedAt: expectedUpdatedAtField,
});

const SetJurisdictionInput = z.strictObject({
  contractId: contractIdField,
  jurisdiction: z
    .string()
    .trim()
    .overwrite((value) => value.replace(/\s+/g, " "))
    .min(1)
    .refine(noNul)
    .refine(
      (value) =>
        codePoints(value) <= MAX_JURISDICTION_LENGTH &&
        isSubstantiveText(value),
    )
    .nullable(),
  expectedUpdatedAt: expectedUpdatedAtField,
});

type ParsedMutation =
  | { tool: "record_decision"; input: z.output<typeof RecordDecisionInput> }
  | { tool: "save_notes"; input: z.output<typeof SaveNotesInput> }
  | { tool: "set_party"; input: z.output<typeof SetPartyInput> }
  | { tool: "set_jurisdiction"; input: z.output<typeof SetJurisdictionInput> };

function parseMutation(
  tool: ContractWriteToolName,
  input: unknown,
): ParsedMutation | null {
  switch (tool) {
    case "record_decision": {
      const parsed = RecordDecisionInput.safeParse(input);
      return parsed.success ? { tool, input: parsed.data } : null;
    }
    case "save_notes": {
      const parsed = SaveNotesInput.safeParse(input);
      return parsed.success ? { tool, input: parsed.data } : null;
    }
    case "set_party": {
      const parsed = SetPartyInput.safeParse(input);
      return parsed.success ? { tool, input: parsed.data } : null;
    }
    case "set_jurisdiction": {
      const parsed = SetJurisdictionInput.safeParse(input);
      return parsed.success ? { tool, input: parsed.data } : null;
    }
  }
}

const FIELD: Record<ContractWriteToolName, string> = {
  record_decision: "checklist decision",
  save_notes: "contract notes",
  set_party: "confirmed party",
  set_jurisdiction: "confirmed jurisdiction",
};

const TEXT_REVISION_PATTERN = /^sha256:[0-9a-f]{64}$/;

function validTarget(target: ContractMutationTarget): boolean {
  return (
    typeof target === "object" &&
    target !== null &&
    typeof target.contractId === "string" &&
    isUuid(target.contractId) &&
    typeof target.title === "string" &&
    typeof target.revision === "string" &&
    TEXT_REVISION_PATTERN.test(target.revision) &&
    (target.analysisId === null ||
      (typeof target.analysisId === "string" && isUuid(target.analysisId)))
  );
}

const sameId = (a: string | null, b: string | null) =>
  a === null || b === null ? a === b : a.toLowerCase() === b.toLowerCase();

/** The field's new revision as clients send it back: ISO 8601 in UTC, to the millisecond. */
function receiptTimestamp(value: unknown): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const refused = (summary: string): ContractMutationResult => ({
  ok: false,
  summary,
});
const unavailable = (field: string) =>
  refused(
    `The contract is no longer available to this account, so the ${field} was not changed.`,
  );
const changedSince = (field: string) =>
  refused(
    `The ${field} changed since the approved change was prepared, so nothing was overwritten. Read the current value before asking again.`,
  );

/**
 * Execute one approved contract write inside the caller's open transaction on `db`, rechecking
 * everything the approval relied on: the task switches, the input's schema, the owner's contract,
 * its title, text revision and latest analysis under the contract's row lock, and the field's
 * `expectedUpdatedAt`. Any difference fails without a write. It never begins, commits or rolls
 * back, opens another connection, or rebases onto newer data; an unexpected database error is
 * thrown for the caller to roll back. `enabled` replaces the task switches for a unified turn, which
 * has its own.
 */
export async function executeContractMutation(
  db: VercelPoolClient,
  ownerId: string,
  target: ContractMutationTarget,
  tool: ContractWriteToolName,
  input: unknown,
  enabled = taskContractsEnabled(ownerId) && taskApprovalsEnabled(ownerId),
): Promise<ContractMutationResult> {
  if (!isContractWriteToolName(tool)) {
    return refused(
      "This is not a contract change SignLoop can make, so nothing was saved.",
    );
  }
  const field = FIELD[tool];
  if (!enabled) {
    return refused(
      `Approved contract changes are turned off for this account, so the ${field} was not changed.`,
    );
  }
  if (!validTarget(target)) {
    return refused(
      `The ${field} change has no valid contract target, so nothing was saved.`,
    );
  }
  const parsed = parseMutation(tool, input);
  if (!parsed) {
    return refused(
      `The approved ${field} change no longer passes validation, so nothing was saved.`,
    );
  }
  if (!sameId(parsed.input.contractId, target.contractId)) {
    return refused(
      `The approved ${field} change names a different contract from its target, so nothing was saved.`,
    );
  }
  if (
    parsed.tool === "record_decision" &&
    (target.analysisId === null ||
      !sameId(parsed.input.analysisId, target.analysisId))
  ) {
    return refused(
      "The decision names an analysis other than the latest one when it was requested, so it was not recorded.",
    );
  }
  let jurisdiction: string | null = null;
  if (
    parsed.tool === "set_jurisdiction" &&
    parsed.input.jurisdiction !== null
  ) {
    jurisdiction = confirmedRegion(parsed.input.jurisdiction);
    if (!jurisdiction) {
      return refused(
        "The jurisdiction must be a real jurisdiction name, not a placeholder, so it was not saved.",
      );
    }
  }

  const current = await lockContractMutationTarget(
    db,
    ownerId,
    target.contractId,
  );
  if (!current) return unavailable(field);
  if (current.title !== target.title) {
    return refused(
      `The contract's title changed after this change was requested, so the ${field} was not changed.`,
    );
  }
  if (current.revision !== target.revision) {
    return refused(
      `The contract's text changed after this change was requested, so the ${field} was not changed.`,
    );
  }
  if (!sameId(current.latestAnalysis?.id ?? null, target.analysisId)) {
    return refused(
      `The contract's latest analysis changed after this change was requested, so the ${field} was not changed.`,
    );
  }

  const userId = ownerId;
  const contractId = target.contractId;
  switch (parsed.tool) {
    case "set_party": {
      const { party, expectedUpdatedAt } = parsed.input;
      const result = await setContractPartyWithClient(db, {
        userId,
        contractId,
        party,
        expectedUpdatedAt,
      });
      switch (result.status) {
        case "saved":
          return {
            ok: true,
            summary:
              result.confirmedParty === null
                ? "Cleared the confirmed party."
                : "Saved the confirmed party.",
            revision: receiptTimestamp(result.partyConfirmedAt),
          };
        case "conflict":
          return changedSince(field);
        case "not_listed":
          return refused(
            "That party is not listed in the contract's latest analysis, so it was not saved.",
          );
        case "not_found":
          return unavailable(field);
      }
      break;
    }
    case "set_jurisdiction": {
      const result = await setContractJurisdictionWithClient(db, {
        userId,
        contractId,
        jurisdiction,
        expectedUpdatedAt: parsed.input.expectedUpdatedAt,
      });
      switch (result.status) {
        case "saved":
          return {
            ok: true,
            summary:
              result.confirmedJurisdiction === null
                ? "Cleared the confirmed jurisdiction."
                : "Saved the confirmed jurisdiction.",
            revision: receiptTimestamp(result.jurisdictionConfirmedAt),
          };
        case "conflict":
          return changedSince(field);
        case "not_found":
          return unavailable(field);
      }
      break;
    }
    case "save_notes": {
      const { acceptanceReasons, openQuestions, expectedUpdatedAt } =
        parsed.input;
      const result = await saveContractNotesInTransaction(
        db,
        userId,
        contractId,
        { acceptanceReasons, openQuestions },
        expectedUpdatedAt,
      );
      switch (result.status) {
        case "saved":
          return {
            ok: true,
            summary: "Saved the contract notes.",
            revision: receiptTimestamp(result.notes.updatedAt),
          };
        case "conflict":
          return changedSince(field);
        case "not_found":
          return unavailable(field);
      }
      break;
    }
    case "record_decision": {
      // The tool only offers items of an analysis that describes the current text; keep that here.
      if (current.latestAnalysis?.sourceRevision !== target.revision) {
        return refused(
          "The latest analysis does not describe the contract's current text, so the decision was not recorded.",
        );
      }
      const {
        analysisId,
        itemKey,
        state,
        reason,
        itemLabel,
        expectedUpdatedAt,
      } = parsed.input;
      const result = await saveClarifyDecisionInTransaction(
        db,
        userId,
        contractId,
        { analysisId, itemKey, state, reason, itemLabel },
        expectedUpdatedAt,
        { requireLatestAnalysis: true },
      );
      switch (result.status) {
        case "saved":
          return {
            ok: true,
            summary: `Recorded the decision "${CLARIFY_DECISION_STATE_LABELS[result.decision.state]}" on one Before you sign item.`,
            revision: receiptTimestamp(result.decision.updatedAt),
          };
        case "conflict":
          return changedSince(field);
        case "stale_analysis":
          return refused(
            "A newer analysis exists for this contract, so the decision was not recorded.",
          );
        case "no_revision":
          return refused(
            "The analysis has no verified source revision, so decisions cannot be recorded on it.",
          );
        case "unknown_item":
        case "ambiguous_item":
          return refused(
            "That checklist item no longer matches exactly one item of the latest analysis, so the decision was not recorded.",
          );
        case "not_found":
          return refused(
            "The contract or its analysis is no longer available to this account, so the decision was not recorded.",
          );
      }
      break;
    }
  }
  return refused(
    `The ${field} change could not be completed, so nothing was saved.`,
  );
}
