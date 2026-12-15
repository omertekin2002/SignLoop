import { z } from "zod";
import {
  CONTRACT_WRITE_TOOL_NAMES,
  type ContractWriteToolName,
} from "@/lib/chat-approval";
import { createContractTools, contractFocusNote } from "@/lib/contract-tools";
import { createChatToolSelection } from "@/lib/chat-tool-registry";
import { isRecord } from "@/lib/utils";
import { approvalSecret } from "./approvals";
import { taskContractsEnabled } from "./policy";
import type { TaskContext } from "./context";
import type { Capability } from "./task-tools";
import type { RunAction, RunRow } from "./types";

const reads = [
  "read_contract",
  "get_notes",
  "list_decisions",
  "get_analysis",
  "check_quotes",
] as const;
const requiredRead: Record<ContractWriteToolName, (typeof reads)[number]> = {
  save_notes: "get_notes",
  set_party: "get_analysis",
  set_jurisdiction: "get_analysis",
  record_decision: "list_decisions",
};

// Tool discovery in short chats favours recall. A durable task also uses
// these fields as completion criteria, so require a direct edit instruction.
// "Confirm which party owes the fee" and "update me on the law" are reads.
const explicitEdits: Record<ContractWriteToolName, RegExp> = {
  save_notes:
    /\b(?:save|store|add|update|change|set|record|put|write down)\s+(?:(?:a|this|that|the|these|my|your|to|in|as|contract|new|following|open|acceptance)\s+){0,5}(?:notes?|questions?|reasons?)\b|\b(?:save|add|put|record)\b.{1,120}\b(?:to|in|as) (?:my |the )?(?:contract )?notes?\b|notlarımı.{0,40}(?:kaydet|güncelle)/iu,
  set_party:
    /\b(?:set|save|change|update|record|store)\s+(?:(?:my|the|confirmed|contract|selected)\s+){0,3}(?:party|side)\b|\bconfirm (?:my|the) (?:party|side) (?:as|to)\b|\b(?:we are|i am|i['’]m|we['’]re) (?:the )?\w+.{0,40}\bsave that\b|tarafımı.{0,40}(?:kaydet|ayarla|güncelle)/iu,
  set_jurisdiction:
    /\b(?:set|save|change|update|record|store)\s+(?:(?:my|the|confirmed|contract|selected)\s+){0,3}(?:jurisdiction|governing law|region)\b|\bconfirm (?:my|the) (?:jurisdiction|governing law|region) (?:as|to)\b|(?:yargı|hukuk).{0,40}(?:kaydet|ayarla|güncelle)/iu,
  record_decision:
    /\b(?:record|save|update|set|change|add|store)\s+(?:(?:a|my|the|this|that|checklist|new)\s+){0,3}decisions?\b|\bmark\b.{0,80}\b(?:accepted?|resolved?|still open|done)\b|\bresolve (?:the |this |that )?(?:item|finding|question)\b|karar.{0,40}(?:kaydet|işaretle|güncelle)/iu,
};

export function requestedContractWrites(run: Pick<RunRow, "input" | "work">) {
  // Steering always cancels outstanding approvals. Only fresh, explicit
  // instructions can request another change in the revised task.
  const question = (run.work.amendments.at(-1) ?? run.input.text).replace(
    /https?:\/\/\S+|`[^`]*`|"[^"]*"|“[^”]*”|^\s*>.*$/gimu,
    " ",
  );
  const selection = createChatToolSelection({
    messages: [{ role: "user", content: question }],
    focused: true,
    hasPlan: false,
  });
  const permitted = selection.selectTools(CONTRACT_WRITE_TOOL_NAMES);
  const clauses = question
    .split(/[.!?;\n]|\b(?:but|and then|and (?=(?:do not|don['’]t|never)))\b/iu)
    .filter(
      (clause) =>
        !/\b(?:don['’]t|do not|never|without|draft only|read.only|no changes?|how (?:can|do|would|should) (?:i|we)|whether to|if (?:i|we)|should (?:i|we)|explain how)\b/iu.test(
          clause,
        ),
    );
  return CONTRACT_WRITE_TOOL_NAMES.filter(
    (t) =>
      permitted.includes(t) &&
      clauses.some((clause) => explicitEdits[t].test(clause)),
  );
}

function latestRead(run: RunRow, actions: RunAction[], tool: string) {
  return [...actions]
    .reverse()
    .find(
      (a) =>
        a.tool === tool &&
        a.goalVersion === run.goalVersion &&
        a.state === "succeeded" &&
        isRecord(a.result) &&
        a.result.revision === run.focus?.revision &&
        a.result.id === run.focus?.contractId,
    )?.result;
}

export function matchesRead(
  run: RunRow,
  actions: RunAction[],
  tool: ContractWriteToolName,
  input: unknown,
) {
  if (
    !run.focus ||
    !isRecord(input) ||
    input.contractId !== run.focus.contractId
  )
    return false;
  const read = latestRead(run, actions, requiredRead[tool]);
  if (!isRecord(read)) return false;
  if (tool === "record_decision") {
    const latest = latestRead(run, actions, "get_analysis");
    if (
      !isRecord(latest) ||
      !isRecord(latest.analysis) ||
      latest.analysis.stale ||
      latest.analysis.id !== run.focus.analysisId ||
      input.analysisId !== run.focus.analysisId ||
      !Array.isArray(read.decisions)
    )
      return false;
    const prior = read.decisions.find(
      (d) =>
        d.itemKey === input.itemKey && d.sourceRevision === run.focus?.revision,
    );
    return input.expectedUpdatedAt === (prior?.updatedAt ?? null);
  }
  const column =
    tool === "save_notes"
      ? "updatedAt"
      : tool === "set_party"
        ? "partyConfirmedAt"
        : "jurisdictionConfirmedAt";
  return (
    Object.hasOwn(read, column) && input.expectedUpdatedAt === read[column]
  );
}

/** Share validated schemas and owner-scoped readers with quick replies.
 * The existing writes are never invoked here. They require a new, atomic
 * operation claim and receipt under the task's owner and revision locks. */
export function composeContractTools(
  run: RunRow,
  ctx: TaskContext,
  signal: AbortSignal,
  menu: Map<string, Capability>,
) {
  const focus = ctx.focus;
  if (!focus || !run.focus || !taskContractsEnabled(run.userId)) return "";
  const canWrite = !!approvalSecret(run);
  const definitions = createContractTools({
    userId: run.userId,
    signal,
    focus,
    enableWrites: canWrite,
    restrictToFocus: true,
    egressGuard: ctx.guard,
    beforeWrite: async () => {
      throw Error("Use a transactional task operation");
    },
  });
  for (const name of reads) {
    const definition = definitions[name]!;
    menu.set(name, {
      schema: definition,
      effect: "read",
      // Limit durable workspace result storage as well as provider context.
      amount: { storedBytes: 128_000 },
      async run(input) {
        const failure = {
          failed: true,
          message: "This contract read is unavailable",
          output: {
            error: "Read only the selected contract and check the arguments.",
          },
        };
        const args = await (definition.inputSchema as z.ZodType).safeParseAsync(
          input,
        );
        if (
          !args.success ||
          !isRecord(args.data) ||
          !definition.execute ||
          (name !== "check_quotes" && args.data.contractId !== focus.id) ||
          !taskContractsEnabled(run.userId)
        )
          return failure;
        const output = await definition.execute(args.data as never, {
          toolCallId: "focused-read",
          messages: [],
          abortSignal: signal,
          context: {},
        });
        if (
          !isRecord(output) ||
          "error" in output ||
          output.revision !== run.focus!.revision ||
          (output.id ?? output.contractId) !== focus.id
        )
          return failure;
        if (name === "get_analysis") {
          delete output.revisionOf;
          delete output.revisedBy;
          if (
            (isRecord(output.analysis) ? output.analysis.id : null) !==
            run.focus!.analysisId
          )
            return failure;
        }
        if (Buffer.byteLength(JSON.stringify(output)) > 128_000)
          return {
            failed: true,
            message: "The saved record exceeds this task's read limit",
            output: { error: "Read a smaller contract window instead." },
          };
        return {
          output,
          message:
            name === "read_contract"
              ? "Read the selected contract"
              : "Checked the selected contract's records",
        };
      },
    });
  }
  if (canWrite)
    for (const name of requestedContractWrites(run)) {
      // No repeated proposal after a denial, conflict, or confirmed write.
      if (
        ctx.actions.some(
          (a) =>
            a.tool === name &&
            (a.state === "denied" ||
              a.state === "succeeded" ||
              a.state === "failed"),
        )
      )
        continue;
      if (
        !latestRead(run, ctx.actions, requiredRead[name]) ||
        (name === "record_decision" &&
          !latestRead(run, ctx.actions, "get_analysis"))
      )
        continue;
      const { description, inputSchema } = definitions[name]!;
      menu.set(name, {
        schema: { description, inputSchema, needsApproval: true },
        effect: "local",
        async run() {
          throw Error("Owner approval required");
        },
      });
    }
  return [
    contractFocusNote(focus),
    "Only this contract is in scope. Never send its information to the web. Before a requested change read the current field through get_notes for notes, get_analysis for party or jurisdiction, and get_analysis plus list_decisions for a checklist item. Use the exact expectedUpdatedAt, including null. Each permitted change needs its own owner approval. Never replace a denied or conflicting request. Only claim a change supported by a saved receipt. Do not expose internal IDs.",
    canWrite
      ? "Request only the necessary changes, with at most one operation per field in the task. Keep proposed notes short."
      : "Workspace changes are unavailable in this task.",
  ].join("\n");
}
