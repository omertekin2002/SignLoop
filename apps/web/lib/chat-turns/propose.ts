import type { ModelMessage } from "ai";
import {
  isOutboundTool,
  opensAddress,
  outboundText,
} from "@repo/chat-engine/outbound-policy";
import { validatePublicHttpUrl } from "@repo/chat-engine/url-reader";
import {
  isContractWriteToolName,
  MAX_PENDING_APPROVALS,
  type ContractWriteToolName,
} from "@/lib/chat-approval";
import type { ChatPlan } from "@/lib/chat-plan";
import {
  CLARIFY_DECISION_STATE_LABELS,
  type ClarifyDecisionState,
} from "@/lib/clarify-decision-constants";
import {
  getContractByIdForUser,
  getContractNotesForUser,
  getContractRevisionForUser,
  listClarifyDecisionsForUser,
} from "@/lib/server-db";
import { revealHidden } from "@/lib/turn-tools/hidden-text";
import { isRecord, isUuid } from "@/lib/utils";
import type { Proposal } from "./approvals";

// Turns the calls of a step that need the owner into requests they can judge. Every fact on a card is
// read here, from the owner's own records or from the exact text that would be sent. A call that could
// not be carried out as shown goes back to the model instead of to the owner.

export type WaitingCall = {
  callId: string;
  approvalId: string;
  tool: string;
  input: Record<string, unknown>;
};
export type Proposed =
  | { call: WaitingCall; proposal: Proposal }
  | { call: WaitingCall; refused: { error: string } };

const refuse = (error: string) => ({ refused: { error } });

/** The calls of a step that the engine left for approval, as the step's messages have them. */
export function waitingCalls(messages: readonly ModelMessage[]): WaitingCall[] {
  return messages.flatMap((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
    const { content } = message;
    return content.flatMap((part) => {
      if (part.type !== "tool-approval-request") return [];
      const call = content.find(
        (item) => item.type === "tool-call" && item.toolCallId === part.toolCallId,
      );
      return call?.type === "tool-call"
        ? [
            {
              callId: part.toolCallId,
              approvalId: part.approvalId,
              tool: call.toolName,
              input: isRecord(call.input) ? call.input : {},
            },
          ]
        : [];
    });
  });
}

const time = (value: unknown) =>
  value == null ? null : new Date(value as string).getTime();

/** What the field holds now, for the card and to refuse a change prepared from an older value. */
async function currentValue(
  userId: string,
  contractId: string,
  tool: ContractWriteToolName,
  input: Record<string, unknown>,
): Promise<{ replaces?: string; unchanged?: string[]; updatedAt: unknown; analysisId: string | null } | null> {
  const contract = await getContractByIdForUser(userId, contractId);
  if (!contract) return null;
  const analysisId = contract.analyses[0]?.id ?? null;
  switch (tool) {
    case "save_notes": {
      const notes = await getContractNotesForUser(userId, contractId);
      if (!notes) return null;
      const unchanged = (["acceptanceReasons", "openQuestions"] as const).filter(
        (field) => String(input[field] ?? "").trim() === notes[field].trim(),
      );
      return {
        analysisId,
        updatedAt: notes.updatedAt,
        ...(unchanged.length ? { unchanged } : {}),
        ...(notes.acceptanceReasons || notes.openQuestions
          ? { replaces: "Both of the notes saved on this contract now" }
          : {}),
      };
    }
    case "record_decision": {
      const decisions = await listClarifyDecisionsForUser(userId, contractId);
      const now = decisions?.find((item) => item.itemKey === input.itemKey);
      return {
        analysisId,
        updatedAt: now?.updatedAt ?? null,
        ...(now
          ? {
              replaces: `Your decision "${CLARIFY_DECISION_STATE_LABELS[now.state as ClarifyDecisionState] ?? now.state}" on this item`,
            }
          : {}),
      };
    }
    case "set_party":
      return {
        analysisId,
        updatedAt: contract.partyConfirmedAt,
        ...(contract.confirmedParty ? { replaces: contract.confirmedParty } : {}),
      };
    case "set_jurisdiction":
      return {
        analysisId,
        updatedAt: contract.jurisdictionConfirmedAt,
        ...(contract.confirmedJurisdiction
          ? { replaces: contract.confirmedJurisdiction }
          : {}),
      };
  }
}

async function proposeWrite(
  userId: string,
  call: WaitingCall,
  tool: ContractWriteToolName,
): Promise<{ proposal: Proposal } | { refused: { error: string } }> {
  const contractId = String(call.input.contractId).toLowerCase();
  const contract = isUuid(contractId)
    ? await getContractRevisionForUser(userId, contractId)
    : null;
  const now = contract
    ? await currentValue(userId, contractId, tool, call.input)
    : null;
  if (!contract || !now)
    return refuse("Contract not found. Call list_contracts to see available ids.");
  if (time(now.updatedAt) !== time(call.input.expectedUpdatedAt))
    return refuse(
      `This was prepared from an older value, so the user was not asked. Read the current record, then ask again with expectedUpdatedAt ${now.updatedAt == null ? "null" : `"${new Date(now.updatedAt as string).toISOString()}"`}.`,
    );
  return {
    proposal: {
      call: { kind: "write", tool, callId: call.callId, approvalId: call.approvalId },
      input: call.input,
      effect: "local",
      card: {
        kind: "contract",
        tool,
        contractTitle: revealHidden(contract.title),
        ...(now.replaces ? { replaces: revealHidden(now.replaces) } : {}),
        ...(now.unchanged ? { unchanged: now.unchanged } : {}),
      },
      target: {
        contractId: contract.id,
        title: contract.title,
        revision: contract.revision,
        analysisId: now.analysisId,
      },
    },
  };
}

const SERVICES: Record<string, string> = {
  search_web: "The web search service",
  generate_image: "The image service",
};

/** Nobody is asked about an address that could not be downloaded from anyway. */
const isPublicAddress = (text: string) => {
  try {
    return Boolean(validatePublicHttpUrl(text));
  } catch {
    return false;
  }
};

function proposeRequest(
  call: WaitingCall,
  privateRequest: boolean,
): { proposal: Proposal } | { refused: { error: string } } {
  const { input } = call;
  const tool: string = call.tool;
  if (!isOutboundTool(tool)) return refuse("This call cannot be approved.");
  const text = outboundText(tool, input);
  let destination: string;
  if (opensAddress(tool)) {
    // The host as the browser would resolve it: what follows a user name, with lookalikes spelled out.
    const url = URL.canParse(text) ? new URL(text) : null;
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password ||
      (tool === "download_to_workspace" && !isPublicAddress(text)))
      return refuse("This is not a public web address.");
    destination = url.host;
  } else destination = SERVICES[tool]!;
  return {
    proposal: {
      call: { kind: "outbound", tool, callId: call.callId, approvalId: call.approvalId },
      input,
      effect: "external",
      card: {
        kind: "outbound",
        tool,
        text: revealHidden(text),
        destination,
        reason: privateRequest ? "private" : "address",
      },
      target: null,
    },
  };
}

export async function proposeCalls(
  userId: string,
  calls: readonly WaitingCall[],
  context: {
    /** Private material may have shaped the step's outside requests. */
    hasPrivate: boolean;
    /** The owner declined this very operation earlier in the turn. */
    wasDeclined: (tool: string, input: unknown) => boolean;
  },
): Promise<Proposed[]> {
  return Promise.all(
    calls.map(async (call, index): Promise<Proposed> => {
      if (index >= MAX_PENDING_APPROVALS)
        return {
          call,
          ...refuse(
            `The user can be asked about ${MAX_PENDING_APPROVALS} things at a time. Ask again for this one afterwards.`,
          ),
        };
      if (context.wasDeclined(call.tool, call.input))
        return {
          call,
          ...refuse("The user already declined exactly this in this reply. Go on without it."),
        };
      const { tool } = call;
      return {
        call,
        ...(isContractWriteToolName(tool)
          ? await proposeWrite(userId, call, tool)
          : proposeRequest(call, context.hasPrivate)),
      };
    }),
  );
}

export const planProposal = (plan: ChatPlan): Proposal => ({
  call: { kind: "plan", tool: "start_plan" },
  input: { items: plan.items.map(({ text }) => text) },
  effect: "local",
  card: {
    kind: "plan",
    tool: "start_plan",
    items: revealHidden(plan.items.map(({ text }) => text)),
  },
  target: null,
});

/** The first cell of a reply whose owner wants to be asked. Their answer counts for all of the reply. */
export const pythonProposal = (
  callId: string,
  input: Record<string, unknown>,
  code: string,
  description: string | undefined,
): Proposal => ({
  call: { kind: "python", tool: "python", callId },
  input,
  effect: "local",
  card: {
    kind: "python",
    tool: "python",
    code: revealHidden(code),
    ...(description ? { description: revealHidden(description) } : {}),
  },
  target: null,
});

/** `messages` with a result for each of these calls, whose approval requests are then over. */
export function resolveCalls(
  messages: readonly ModelMessage[],
  results: ReadonlyMap<string, unknown>,
): ModelMessage[] {
  if (!results.size) return [...messages];
  const left = new Map(results);
  const out: ModelMessage[] = [];
  const json = (value: unknown) => ({
    type: "json" as const,
    value: (value ?? null) as never,
  });
  for (const message of messages) {
    if (message.role === "tool") {
      // A placeholder of a call that waited, such as a question's.
      out.push({
        ...message,
        content: message.content.map((part) => {
          if (part.type !== "tool-result" || !left.has(part.toolCallId)) return part;
          const value = left.get(part.toolCallId);
          left.delete(part.toolCallId);
          return { ...part, output: json(value) };
        }),
      });
      continue;
    }
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      out.push(message);
      continue;
    }
    out.push({
      ...message,
      content: message.content.filter(
        (part) =>
          part.type !== "tool-approval-request" || !results.has(part.toolCallId),
      ),
    });
  }
  // Calls that never ran have no result yet: put theirs right after the step that made them.
  for (let index = out.length - 1; index >= 0 && left.size; index -= 1) {
    const message = out[index]!;
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const added = message.content.flatMap((part) =>
      part.type === "tool-call" && left.has(part.toolCallId)
        ? [
            {
              type: "tool-result" as const,
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              output: json(left.get(part.toolCallId)),
            },
          ]
        : [],
    );
    if (!added.length) continue;
    for (const { toolCallId } of added) left.delete(toolCallId);
    const next = out[index + 1];
    if (next?.role === "tool")
      out[index + 1] = { ...next, content: [...next.content, ...added] };
    else out.splice(index + 1, 0, { role: "tool", content: added });
  }
  return out;
}
