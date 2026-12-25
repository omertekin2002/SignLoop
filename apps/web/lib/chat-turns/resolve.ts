import { sql } from "@vercel/postgres";
import type { ModelMessage } from "ai";
import type { TurnEffect } from "@/lib/chat-approval";
import { mergeAgentMessages } from "@repo/chat-engine/chat-prompt";
import { requestKey } from "@/lib/turn-tools/egress";
import {
  isOutboundTool,
  outboundText,
} from "@repo/chat-engine/outbound-policy";
import { planDigest } from "@/lib/turn-tools/long-work";
import { isRecord } from "@/lib/utils";
import {
  readActions,
  REPLACED,
  settledOutcome,
  UNVERIFIED,
  type TurnAction,
} from "./approvals";
import { encodeStep, loadSteps } from "./bodies";
import { PYTHON_DENIED, sameCell } from "@/lib/python-workspace/tools";
import { DEFERRED_RESULT, inCallOrder } from "./deferred";
import { allowPython, claimOutbound, executeWrite } from "./execute";
import { addedMessage, readAdded } from "./inbox";
import { APPROVED_PLAN_NOTE } from "./note";
import { resolveCalls } from "./propose";
import { recordForTurn } from "@/lib/python-workspace/contracts";
import { adoptContracts, saveWork, type SegmentInput, type TurnSession } from "./segment";
import type { DeferredCall, PendingCall, TurnWork } from "./types";

// Goes on after the owner answered what a step asked: carries out what they approved, puts each
// result in the place its call left open, and saves that before the next model call.

const callInput = (messages: readonly ModelMessage[], callId: string) => {
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content)
      if (part.type === "tool-call" && part.toolCallId === callId)
        return part.input;
  }
  return undefined;
};

type Answer = Record<string, unknown>;
const questionAnswer = ({ state, result }: TurnAction): Answer | null =>
  state === "succeeded" && isRecord(result)
    ? { answer: result.answer }
    : state === "proposed"
      ? null
      : {
          answered: false,
          note: "The user did not answer, but added a message instead. Read it and go on.",
        };

/**
 * `asks`: something still needs the owner, so the turn must wait. Otherwise nothing is open any more,
 * except approved outside requests. Those are left as they are, because the host may first have calls to
 * run that were put off, and have no time afterwards: a claimed request that is not sent looks like one
 * whose result was lost. When it is certain to send them, the segment comes back for them (`send`), and
 * they are claimed and handed to it (`session.sending`). An approved download goes to the calls that were
 * put off, where each is claimed right before it runs.
 */
export async function resolvePending(
  input: Pick<SegmentInput, "session" | "writer" | "emit" | "checkpoint" | "signal">,
  stage: "answers" | "send" = "answers",
): Promise<"asks" | "resolved"> {
  const { session, emit } = input;
  const { work, lease } = session;
  const pending = work.checkpoint?.pending;
  if (!pending) return "resolved";
  // What a message cancels was cancelled with it (inbox.ts), so the rows say where each call stands.
  const actions = new Map(
    (await readActions(sql, lease.id, pending.batch)).map((item) => [item.id, item]),
  );
  if (pending.calls.some(({ id }) => actions.get(id)?.state === "proposed"))
    return "asks";
  const last = await loadSteps(lease.id, work.checkpoint!.steps.slice(-1));
  const results = new Map<string, unknown>();
  const effects: TurnEffect[] = [];
  const sending: TurnSession["sending"] = [];
  let startPlan: string | undefined;
  let { longWork, python } = work;
  const allowed: DeferredCall[] = [];
  const unsent = ({ id, kind }: PendingCall) =>
    kind === "outbound" && actions.get(id)?.state === "pending" && actions.get(id)?.approved === true;
  const isPutOff = (call: PendingCall) => unsent(call) && call.tool === "download_to_workspace";
  const held = stage === "answers" ? pending.calls.filter((call) => unsent(call) && !isPutOff(call)) : [];
  if (pending.calls.length === held.length) return "resolved";
  for (const call of pending.calls) {
    input.signal.throwIfAborted();
    if (held.includes(call)) continue;
    const action = actions.get(call.id);
    if (call.kind === "plan") {
      if (action?.state === "pending" && action.approved === true) startPlan = call.id;
      longWork =
        startPlan || action?.state === "succeeded"
          ? { ...longWork, started: true }
          : action?.state === "denied" && session.turn.plan
            ? { ...longWork, declined: planDigest(session.turn.plan) }
            : longWork;
      continue;
    }
    const callId = call.callId!;
    if (!action) {
      results.set(callId, UNVERIFIED);
      continue;
    }
    if (call.kind === "question") {
      results.set(callId, questionAnswer(action) ?? REPLACED);
      continue;
    }
    const approved = {
      id: call.id,
      callId,
      tool: call.tool,
      input: callInput(last.messages, callId),
    };
    if (call.kind === "python") {
      const refused =
        action.state === "denied" ? { result: { error: PYTHON_DENIED } }
        : action.state === "obsolete" ? { result: REPLACED }
        : await allowPython(lease, approved);
      if (action.state === "denied") python = "denied";
      if (refused) results.set(callId, refused.result);
      else {
        python = "approved";
        // It runs like any call that was put off: before the next model call, on a host with time for it.
        allowed.push({ callId, tool: call.tool, input: approved.input });
      }
      continue;
    }
    if (isPutOff(call)) {
      results.set(callId, DEFERRED_RESULT);
      allowed.push({ callId, tool: call.tool, input: approved.input, approved: call.id });
      continue;
    }
    if (action.state === "denied") session.declined.add(action.digest);
    const outcome =
      settledOutcome(action) ??
      (call.kind === "write"
        ? await executeWrite(lease, approved)
        : await claimOutbound(lease, approved));
    if (outcome) {
      results.set(callId, outcome.result);
      if (outcome.effect) effects.push(outcome.effect);
    } else if (call.approvalId && isOutboundTool(call.tool))
      sending.push({
        ...call,
        callId,
        approvalId: call.approvalId,
        key: requestKey(call.tool, outboundText(call.tool, approved.input)),
      });
    else results.set(callId, UNVERIFIED);
  }

  const messages = resolveCalls(last.messages, results);
  const bodies = encodeStep({ ...last, messages });
  input.writer.hold();
  for (const [callId, result] of results) {
    const shown = session.turn.toolActivity.find(({ id }) => id === callId);
    if (!shown || result === DEFERRED_RESULT) continue;
    const failed = isRecord(result) && "error" in result;
    const state = actions.get(pending.calls.find((call) => call.callId === callId)!.id)?.state;
    emit({
      type: "tool",
      activity: {
        ...shown,
        status: failed ? "error" : "complete",
        ...(state === "denied"
          ? { refused: "declined" as const }
          : state === "obsolete"
            ? { refused: "replaced" as const }
            : {}),
      },
    });
  }
  emit({ type: "approval", pending: 0, effects });
  const { pending: _done, ...checkpoint } = work.checkpoint!;
  const next: TurnWork = {
    ...work,
    longWork,
    ...(python ? { python } : {}),
    faults: 0,
    checkpoint: {
      ...checkpoint,
      steps: [...checkpoint.steps.slice(0, -1), bodies.map(({ digest }) => digest)],
      toolActivity: session.turn.toolActivity,
      ...(allowed.length ? {
            deferred: inCallOrder([...allowed, ...(checkpoint.deferred ?? [])], last.messages, [
              { name: "python", same: sameCell },
            ]),
          } : {}),
      // Until its result is saved, a sent request stays open: another host must not send it again.
      ...(held.length ? { pending: { batch: pending.batch, calls: held } } : {}),
      ...(sending.length
        ? {
            pending: {
              batch: pending.batch,
              calls: sending.map(({ key: _key, ...call }): PendingCall => call),
            },
          }
        : {}),
    },
  };
  await saveWork(input, next, bodies, { startPlan });
  const { pending: open, ...rest } = next.checkpoint!;
  session.work = held.length ? next : { ...next, checkpoint: rest };
  session.inFlight = held.length ? null : (open ?? null);
  session.saved = {
    ...session.saved,
    messages: resolveCalls(session.saved.messages, results),
  };
  session.sending = sending;
  if (startPlan && next.longWork.started) session.notes.push(APPROVED_PLAN_NOTE);
  return "resolved";
}

/**
 * Go on after an answer that was already saved: the owner added a message before it could be
 * published, or it has to be written again. What follows it is saved as part of the turn, so the
 * model sees its own answer before it.
 */
export async function continueAfterAnswer(
  input: Pick<SegmentInput, "session" | "writer" | "emit" | "checkpoint">,
  reason:
    | { type: "added" }
    | { type: "repair"; note: string }
    /** The answer only said how things stand. It stays as a note, and the work goes on. */
    | { type: "interim"; note: string },
): Promise<void> {
  const { session, emit } = input;
  const { work, lease } = session;
  const step = work.checkpoint!.step;
  let { consumedInbox } = work;
  const steerSteps = { ...work.steerSteps };
  const messages: ModelMessage[] = [];
  input.writer.hold();
  if (reason.type === "repair") {
    // The claim must not stay on screen while it is corrected.
    emit({ type: "revision", text: "" });
    messages.push({ role: "user", content: reason.note });
  } else if (reason.type === "interim") {
    emit({ type: "step", step: step - 1, commentary: true });
    messages.push({ role: "user", content: reason.note });
  } else {
    // The answer so far stays readable as a note above the next one.
    emit({ type: "step", step: step - 1, commentary: true });
    const messagesAdded = await readAdded(lease.id, consumedInbox);
    if (messagesAdded.some(({ refs }) => refs.length)) adoptContracts(session, await recordForTurn(lease));
    for (const added of messagesAdded) {
      consumedInbox = added.seq;
      steerSteps[added.seq] = step;
      messages.push(addedMessage(added, { python: Boolean(work.setup?.python) }));
      emit({
        type: "steer",
        id: String(added.seq),
        text: added.text,
        state: "applied",
        step,
        ...(added.refs.length ? { refs: added.refs } : {}),
      });
    }
  }
  const bodies = encodeStep({ messages, evidence: [], shownUrls: [] });
  const next: TurnWork = {
    ...work,
    contracts: session.work.contracts,
    next: "segment",
    consumedInbox,
    steerSteps,
    repairs: work.repairs + (reason.type === "repair" ? 1 : 0),
    // The call that answers it, counted before it is made.
    usage: { ...work.usage, modelCalls: work.usage.modelCalls + 1 },
    checkpoint: {
      ...work.checkpoint!,
      steps: [...work.checkpoint!.steps, bodies.map(({ digest }) => digest)],
      answerText: session.turn.answerText,
      commentary: session.turn.commentary,
    },
  };
  await saveWork(input, next, bodies);
  session.work = next;
  session.saved = {
    ...session.saved,
    messages: mergeAgentMessages(session.saved.messages, messages),
  };
}

/** What an answer may not lose when the turn has to begin again from its question. */
export async function recapNote(runId: string): Promise<string | null> {
  const lines = (await readActions(sql, runId)).flatMap((action) => {
    if (action.tool === "ask_owner" && isRecord(action.result))
      // Without its scheme an address the model wrote does not count as one the owner gave.
      return [
        `You asked: ${String(action.input.question).replace(/https?:\/\//gi, "")}\nThe user answered: ${action.result.answer}`,
      ];
    const done = action.state === "succeeded" ? settledOutcome(action)?.effect : null;
    return done ? [`Already done, with the user's approval: ${done.summary}`] : [];
  });
  return lines.length ? lines.join("\n") : null;
}
