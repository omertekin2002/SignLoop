import { after } from "next/server";
import type { output } from "zod";
import { toPublicChatMessage } from "@/lib/chat-public-message";
import { privateHeaders } from "@/lib/chat-runs/http";
import { generateChatTitle } from "@/lib/chat-title";
import type { GenerationTimings } from "@/lib/generation-timings";
import { turnHandoffEnabled } from "@/lib/chat-runs/policy";
import { interruptCell } from "@/lib/python-workspace/interrupt";
import {
  updateChatThreadTitleForUser,
  type UserSettingsRecord,
} from "@/lib/server-db";
import { acceptTurn, type AcceptedTurn, type TurnSubmission } from "./accept";
import { armRecovery } from "./alarm";
import {
  acceptEffort,
  answerTurn,
  continueTurn,
  declineEffort,
  keepWorking,
  ref,
  resumeAnswered,
  sendAfterEnd,
  stopTurn,
  type Continued,
  type turnCommandSchema,
} from "./commands";
import { loadTurnContext, type TurnSettings } from "./context";
import { turnFromCheckpoint } from "./fold";
import { dispatchTurn, wakeWaitingTurn } from "./dispatch";
import type { HostOutcome } from "./host";
import { runInlineTurn } from "./host-inline";
import { notifyOwner } from "./notices";
import {
  endedTurnResponse,
  liveTurnResponse,
  streamTurn,
  turnFailure,
} from "./http";
import { afterTurn, changeQueue, promoteHead, type queueCommandSchema } from "./queue";
import { claimedTurnView, claimedTurnWork, newSession } from "./session";
import {
  readTurnSettings,
  turnSettings,
  type ModelSnapshot,
} from "./settings";
import { pruneTurnEvents } from "./settle";
import { loadEnd, loadLiveTurn } from "./store";
import { TurnError, newTurnWork, type TurnOwner } from "./types";

// The requests that work on a turn: a new message, "Continue" and "Keep working" run it in their
// own response; Stop only ends it.

const readSettings = (userId: string) =>
  readTurnSettings(userId, (refresh) => after(refresh));

/** Replace the title taken from the question, unless the owner has renamed the chat meanwhile. */
async function nameThread(
  owner: TurnOwner,
  question: string,
  provisional: string,
  settings: Promise<TurnSettings>,
) {
  try {
    const title = await generateChatTitle(question, {
      primaryModel: (await settings).primaryModel,
      signal: AbortSignal.timeout(30_000),
      recordTelemetry: false,
    });
    await updateChatThreadTitleForUser(
      owner.userId,
      owner.threadId,
      title,
      provisional,
    );
  } catch {
    console.error("Chat title generation failed");
  }
}

/** Housekeeping after a turn: its failure is not the reply's. */
const prune = (userId: string) =>
  pruneTurnEvents(userId).catch(() =>
    console.error("Turn event clean-up failed"),
  );

/** After this request stopped working on a turn: a background host goes on with it, or the chat's next
 * message is sent, and its slot goes to a turn that waits for one. */
async function afterHost(
  { id, userId, threadId }: TurnOwner & { id: string },
  outcome: HostOutcome,
) {
  if (outcome === "ended") await afterTurn({ userId, threadId });
  else if (turnHandoffEnabled(userId)) {
    if (outcome === "released" || outcome === "deferred")
      await Promise.all([armRecovery({ id, userId }), dispatchTurn(id)]);
    await wakeWaitingTurn(userId);
  }
  await prune(userId);
}

/** Keeps the function alive for what follows the response: the turn's work, then its notification. */
function keepAlive(
  settled: Promise<void>,
  ran: { ref: TurnOwner & { id: string }; outcome: HostOutcome },
  others: readonly unknown[],
) {
  // after() starts its work only once the response has ended.
  after(() =>
    Promise.all([settled.then(() => notifyOwner(ran.ref, ran.outcome)), ...others]),
  );
}

type RequestScope = {
  /** Date.now() when the request arrived. */
  startedAt: number;
  timings?: GenerationTimings;
};

function runAccepted(
  accepted: Extract<AcceptedTurn, { kind: "accepted" }>,
  settings: Promise<TurnSettings>,
  scope: RequestScope,
): Response {
  const { lease, input, userMessage, quota, provisionalTitle } = accepted;
  const owner = { userId: lease.userId, threadId: lease.threadId };
  const ran = { ref: { ...owner, id: lease.id }, outcome: "lost" as HostOutcome };
  const naming = provisionalTitle
    ? nameThread(owner, input.text, provisionalTitle, settings)
    : null;
  const { response, settled } = streamTurn(
    {
      type: "turn",
      run: { id: lease.id, threadId: lease.threadId, turnId: lease.turnId },
      userMessage: toPublicChatMessage(userMessage),
      quota,
      seq: 1,
    },
    quota,
    async (send, gone) => {
      const { timings } = scope;
      let outcome: HostOutcome = "lost";
      try {
        outcome = await runInlineTurn({
          session: {
            lease,
            work: {
              ...newTurnWork(accepted.level),
              contracts: input.focusContractId ? [input.focusContractId] : [],
            },
            turn: {
              ...turnFromCheckpoint({
                id: lease.id,
                turnId: lease.turnId,
                userMessageId: userMessage.id,
                status: "working",
                level: accepted.level,
                segment: 1,
                startedAt: accepted.startedAt,
                activeMs: 0,
                leaseLive: true,
                checkpoint: null,
              }),
              lastSeq: 1,
            },
            saved: { messages: [], evidence: [], shownUrls: [] },
            ...newSession(0),
          },
          request: input,
          loadContext: async () =>
            loadTurnContext(
              owner,
              { userMessageId: userMessage.id, input },
              { settings: await settings },
            ),
          send,
          gone,
          startedAt: scope.startedAt,
          onTiming: timings?.mark ?? (() => {}),
        });
        ran.outcome = outcome;
        if (timings) timings.outcome = outcome === "lost" ? "error" : "success";
      } finally {
        timings?.finish(false);
      }
      await afterHost(lease, outcome);
    },
  );
  // The function must outlive a reader who leaves, until the turn has ended or is parked.
  // Set now, not in after(): a host lost before the response has ended is what the alarm is for.
  keepAlive(settled, ran, [naming, armRecovery(lease)]);
  return response;
}

async function answerDuplicate(owner: TurnOwner, id: string, turnId: string) {
  const end = await loadEnd(owner.userId, id);
  if (end)
    return endedTurnResponse({ id, threadId: owner.threadId, turnId }, end);
  const live = await loadLiveTurn(owner.userId, id);
  if (!live) throw new TurnError("gone");
  return liveTurnResponse(owner.threadId, live);
}

/**
 * Answer a new saved message as a turn; `hosted` while this request works on it. Null when turns are closed on this deployment, or when a
 * request-bound reply already answered this message: the caller then replies without a turn.
 */
export async function startTurn(
  owner: TurnOwner,
  turnId: string,
  submission: TurnSubmission,
  scope: RequestScope & {
    settings: Promise<UserSettingsRecord | null>;
    snapshot: Promise<ModelSnapshot>;
  },
): Promise<{ response: Response; hosted: boolean } | null> {
  try {
    const { timings } = scope;
    const accept = () => acceptTurn(owner, turnId, submission);
    const accepted = await (timings
      ? timings.measure("admission", accept)
      : accept());
    if (accepted.kind === "degraded") return null;
    if (accepted.kind === "duplicate") {
      if (timings) timings.outcome = "reused";
      return {
        response: await answerDuplicate(owner, accepted.id, turnId.toLowerCase()),
        hosted: false,
      };
    }
    const settings = Promise.all([scope.settings, scope.snapshot]).then(
      ([saved, snapshot]) => turnSettings(saved, snapshot),
    );
    // The host awaits them; this keeps an earlier failure from being unhandled.
    settings.catch(() => {});
    return { response: runAccepted(accepted, settings, scope), hosted: true };
  } catch (error) {
    return { response: turnFailure(error), hosted: false };
  }
}

/** Work on a turn this request has taken over, or say how it stands. */
async function hostClaimed(
  userId: string,
  id: string,
  claimed: Continued,
  scope: RequestScope,
): Promise<Response> {
  if (claimed.kind === "running") {
    const end = await loadEnd(userId, id);
    const live = end ? null : await loadLiveTurn(userId, id);
    if (!end && !live) throw new TurnError("gone");
    return Response.json(
      { ok: true, seq: end?.seq ?? live!.lastSeq, status: end?.status ?? live!.status },
      { headers: privateHeaders },
    );
  }
  const { lease } = claimed;
  const ran = {
    ref: { id, userId, threadId: lease.threadId },
    outcome: "lost" as HostOutcome,
  };
  const turn = await claimedTurnView(claimed);
  const { response, settled } = streamTurn(
    {
      type: "turn",
      run: { id, threadId: lease.threadId, turnId: lease.turnId },
      seq: turn.lastSeq,
      liveTurn: turn,
    },
    undefined,
    async (send, gone) => {
      const outcome = await runInlineTurn({
        ...(await claimedTurnWork(claimed, () => readSettings(userId))),
        send,
        gone,
        startedAt: scope.startedAt,
        onTiming: () => {},
      });
      ran.outcome = outcome;
      await afterHost(lease, outcome);
    },
  );
  keepAlive(settled, ran, [armRecovery(lease)]);
  return response;
}

export async function runTurnCommand(
  userId: string,
  id: string,
  { commandId, command }: output<typeof turnCommandSchema>,
  scope: RequestScope,
): Promise<Response> {
  try {
    switch (command.type) {
      case "stop": {
        const receipt = await stopTurn(userId, id, commandId);
        if (turnHandoffEnabled(userId)) after(() => wakeWaitingTurn(userId));
        return Response.json({ ok: true, ...receipt }, { headers: privateHeaders });
      }
      case "interrupt_cell": {
        const target = await ref(userId, id);
        if (!(await interruptCell(target, id, command.callId))) throw new TurnError("stale");
        return Response.json({ ok: true, status: "working" }, { headers: privateHeaders });
      }
      case "continue_inline":
        return await hostClaimed(
          userId,
          id,
          await continueTurn(userId, id, commandId),
          scope,
        );
      case "steer":
      case "approval":
      case "answer":
      case "start_plan":
      case "change_plan": {
        const receipt = await answerTurn(userId, id, commandId, command);
        if (receipt.ended && command.type === "steer") {
          const next = await sendAfterEnd(userId, id, commandId, command);
          if (next.kind === "accepted") {
            const settings = readSettings(userId);
            settings.catch(() => {});
            return runAccepted(next, settings, scope);
          }
          return Response.json(
            { ok: true, seq: receipt.seq, status: receipt.status, next: true },
            { headers: privateHeaders },
          );
        }
        if (receipt.resume) return await goOn(userId, id, scope);
        return Response.json(
          {
            ok: true,
            seq: receipt.seq,
            status: receipt.status,
            ...(receipt.added ? { added: receipt.added } : {}),
          },
          { headers: privateHeaders },
        );
      }
      case "decline_effort":
        return Response.json(
          { ok: true, ...(await declineEffort(userId, id, command.offerId)) },
          { headers: privateHeaders },
        );
      case "keep_working":
      case "accept_effort": {
        const accepted = await (command.type === "keep_working"
          ? keepWorking(userId, id, commandId)
          : acceptEffort(userId, id, commandId, command.offerId));
        if (accepted.kind !== "accepted") {
          const next = accepted.kind === "duplicate" ? accepted.id : "";
          const live = await loadLiveTurn(userId, next);
          const end = await loadEnd(userId, next);
          if (!live && !end) throw new TurnError("gone");
          return Response.json(
            { ok: true, runId: next, status: end?.status ?? live!.status },
            { headers: privateHeaders },
          );
        }
        const settings = readSettings(userId);
        settings.catch(() => {});
        return runAccepted(accepted, settings, scope);
      }
    }
  } catch (error) {
    return turnFailure(error);
  }
}

/** Work on a turn its owner has just answered or added to, in this request. */
async function goOn(userId: string, id: string, scope: RequestScope) {
  const claimed = await resumeAnswered(userId, id);
  if (claimed.kind === "running" && turnHandoffEnabled(userId))
    after(() => dispatchTurn(id));
  return hostClaimed(userId, id, claimed, scope);
}

/**
 * Change a chat's queue. When nothing is being worked on, the first message is sent at once and this
 * request answers it, with or without background work.
 */
export async function runQueueCommand(
  owner: TurnOwner,
  { commandId, command }: output<typeof queueCommandSchema>,
  scope: RequestScope,
): Promise<Response> {
  try {
    const result = await changeQueue(owner, commandId, command);
    if (result.kind === "added" && result.resume)
      return await goOn(owner.userId, result.runId, scope);
    if (
      result.kind === "saved" &&
      result.idle &&
      (command.type === "queue" || command.type === "queue_send_now")
    ) {
      const accepted = await promoteHead(owner, "request").catch((error: unknown) => {
        // It keeps its place in line, which now says why it waits.
        if (error instanceof TurnError) return null;
        throw error;
      });
      if (accepted) {
        const settings = readSettings(owner.userId);
        settings.catch(() => {});
        return runAccepted(accepted, settings, scope);
      }
    }
    return Response.json({ ok: true }, { headers: privateHeaders });
  } catch (error) {
    return turnFailure(error);
  }
}
