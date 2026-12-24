import {
  compactAgentMessages,
  ReplayLimitError,
} from "@repo/chat-engine/chat-agent-history";
import { providerRetryHint } from "@repo/chat-engine/retry-hint";
import { IMAGE_INPUT_UNAVAILABLE } from "@repo/chat-engine/routing";
import type { ChatPauseReason } from "@repo/chat-engine/chat";
import { verifyFigures } from "@repo/chat-engine/web-citations";
import {
  finishReplyContent,
  withQuoteCheckEvidence,
} from "@/lib/chat-reply-content";
import { canWork, turnHandoffEnabled } from "@/lib/chat-runs/policy";
import {
  foldTurnEvent,
  type TurnEventBody,
  type TurnStreamLine,
} from "@/lib/chat-turn-events";
import type { GenerationMilestone } from "@/lib/generation-timings";
import { resolvePrimaryModel } from "@/lib/llm-client";
import type { TurnContext } from "./context";
import { EventWriter } from "./event-log";
import { rewindTo } from "./fold";
import {
  appendTurnEvents,
  checkpointTurn,
  isLeaseCurrent,
  parkTurn,
  releaseTurn,
  renewTurn,
  TurnContractError,
} from "./lease";
import { TURN_LEASE, TURN_LIMITS } from "./limits";
import { savePlanUnderLease } from "./plan";
import {
  ceilingReached,
  runSegment,
  type SegmentClock,
  type TurnSession,
} from "./segment";
import { settleTurn, type TurnReply } from "./settle";
import { loadEnd, loadLiveTurn } from "./store";
import { TurnFencedError, type TurnInput } from "./types";

// Works on a turn under its lease until it ends, or until this host's time is short: then a
// background host goes on, or, without one, the turn waits for its owner. host-inline.ts runs this in
// the request that accepted or continued the turn, host-background.ts in a step of a Workflow run.

export type HostOutcome =
  | "ended"
  | "waiting"
  | "lost"
  /** Handed over. In a Workflow run its next step goes on. */
  | "released"
  /** Handed over with a tool call that needs a function of its own. */
  | "deferred";

const MAX_RETRY_WAIT_MS = 10_000;
const CUT_OFF =
  "The model stopped responding before this answer was finished. Ask again to go on from here.";
const CONTRACT_GONE =
  "A contract this reply was using was deleted, so the reply was not finished.";
const TOO_LARGE =
  "This reply gathered more than it can work with at once. Ask for a smaller part of it.";

/** What the owner may be told; anything else about the failure stays in the content-free log. */
function publicReason(error: unknown): string | null {
  if (error instanceof TurnContractError) return CONTRACT_GONE;
  if (error instanceof ReplayLimitError) return TOO_LARGE;
  return error instanceof Error && error.message === IMAGE_INPUT_UNAVAILABLE
    ? IMAGE_INPUT_UNAVAILABLE
    : null;
}

export async function runTurnHost(input: {
  session: TurnSession;
  request: TurnInput;
  loadContext: () => Promise<TurnContext>;
  /** Shows a line to whoever still reads the response. Never throws. */
  send: (line: TurnStreamLine) => void;
  /** Pause between steps from `softAt`, abort at `hardAt` (milliseconds since the epoch). */
  softAt: number;
  hardAt: number;
  /** Nobody reads the response any more, so a background host may as well do the work. */
  detached?: () => boolean;
  onTiming: (milestone: GenerationMilestone) => void;
}): Promise<HostOutcome> {
  const { session, request, send, onTiming } = input;
  const { lease } = session;
  const lost = new AbortController();
  let step = new AbortController();
  const clock: SegmentClock = {
    softAt: input.softAt,
    hardAt: input.hardAt,
    activeEndsAt: Date.now() + TURN_LIMITS.activeMs - session.turn.activeMs,
  };
  const synced = (seq: number) => {
    session.turn = { ...session.turn, lastSeq: seq };
    send({ type: "sync", seq });
  };
  const writer = new EventWriter({
    append: (events) => appendTurnEvents(lease, events),
    onSynced: synced,
    onError: (error) => step.abort(error),
  });
  /** The step in progress has shown something that its checkpoint does not hold. */
  let unsaved = false;
  const emit = (event: TurnEventBody) => {
    if (event.type === "delta" || event.type === "tool") unsaved = true;
    session.turn = foldTurnEvent(session.turn, event);
    send(event);
    writer.push(event);
  };

  let renewedAt = Date.now();
  let watching = false;
  const watcher = setInterval(async () => {
    if (watching || lost.signal.aborted) return;
    watching = true;
    try {
      const renew = Date.now() - renewedAt >= TURN_LEASE.renewMs;
      const held = renew ? await renewTurn(lease) : await isLeaseCurrent(lease);
      if (!held) lost.abort(new TurnFencedError());
      else if (renew) renewedAt = Date.now();
    } catch {
      // A failed read says nothing about the lease, until it must have run out.
      if (Date.now() - renewedAt >= TURN_LEASE.seconds * 1000)
        lost.abort(new TurnFencedError());
    } finally {
      watching = false;
    }
  }, TURN_LEASE.watchMs);
  watcher.unref();

  const settle = async (
    end: Omit<Parameters<typeof settleTurn>[1], "work" | "turn" | "events">,
  ): Promise<HostOutcome> => {
    let done: TurnEventBody | undefined;
    await writer.commit(async (events) => {
      const { message, seq } = await settleTurn(lease, {
        ...end,
        work: session.work,
        turn: session.turn,
        events,
      });
      done = { type: "done", status: end.status, messageId: message.id };
      return seq;
    });
    emitLast(done!);
    return "ended";
  };
  const emitLast = (event: TurnEventBody) => {
    session.turn = foldTurnEvent(session.turn, event);
    send(event);
  };

  /** Publish the answer the last step saved. It needs no model, so a new host can do it too. */
  const publish = async () => {
    const { work, turn, saved } = session;
    const state = work.checkpoint!.state;
    const text = turn.answerText.trim();
    const { provider, model } = work.checkpoint!;
    const { assistantMessage, quoteChecks } = await finishReplyContent({
      reply: {
        message: text,
        provider,
        model,
        webSearch: state.webSearch?.sources.length ? state.webSearch : null,
        readSources: state.readSources,
        figures: verifyFigures(text, saved.evidence, {
          ignoreSectionNumbers: state.contractEvidence.length > 0,
        }),
      },
      unfinished: false,
      userId: lease.userId,
      temporary: false,
      focusContract: work.setup?.focus ?? null,
    });
    const reply: TurnReply = {
      content: assistantMessage,
      provider,
      model,
      agentMessages: compactAgentMessages(
        saved.messages.filter((message) => message.role !== "user"),
      ),
      contractEvidence:
        withQuoteCheckEvidence(state.contractEvidence, quoteChecks) ?? [],
      webSources: state.webSearch?.sources,
      quoteChecks,
    };
    return settle(
      work.limited
        ? { status: "partial", reply, offer: true }
        : { status: "completed", reply },
    );
  };

  /** Give up the step in progress: what it showed is taken back, and it may run again. */
  const giveUpStep = async () => {
    await writer.discard();
    step = new AbortController();
    unsaved = false;
    emit(rewindTo(session.work.checkpoint));
    session.work = {
      ...session.work,
      faults: session.work.faults + 1,
      usage: {
        ...session.work.usage,
        modelCalls: session.work.usage.modelCalls + 1,
      },
    };
  };
  const pause = async (reason: ChatPauseReason): Promise<HostOutcome> => {
    let seq = 0;
    if (turnHandoffEnabled(lease.userId)) {
      const deferred = reason === "defer";
      await writer.commit(async (events) => {
        const sameRun = lease.host === "background" && !deferred;
        seq = await releaseTurn(lease, session.work, events, sameRun);
        return seq;
      });
      send({ type: "handoff", seq, status: "working" });
      return deferred ? "deferred" : "released";
    }
    await writer.commit(async (events) => {
      seq = await parkTurn(lease, session.work, events);
      return seq;
    });
    emitLast({ type: "status", status: "waiting", label: "Waiting to continue" });
    send({ type: "handoff", seq, status: "waiting" });
    return "waiting";
  };

  const onFailure = async (error: unknown): Promise<HostOutcome | null> => {
    const { work } = session;
    // Text of a step that read a deleted contract may quote it.
    const partial =
      error instanceof TurnContractError ? "" : session.turn.answerText.trim();
    const outOfTime = Date.now() >= clock.hardAt;
    const reason = publicReason(error);
    if (!reason && work.faults + 1 < TURN_LIMITS.faults && !work.limited) {
      if (outOfTime) {
        await giveUpStep();
        return pause("host_deadline");
      }
      // The provider chain has already tried every model for a step that never answered.
      if (unsaved && work.faults === 0) {
        await giveUpStep();
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.min(providerRetryHint(error) ?? 0, MAX_RETRY_WAIT_MS),
          ),
        );
        return null;
      }
    }
    console.error("Turn step failed", {
      name: error instanceof Error ? error.name : "unknown",
      outOfTime,
    });
    const hasWork = Boolean(work.checkpoint || partial);
    const limited = Boolean(work.limited);
    const status =
      hasWork && !(error instanceof TurnContractError) ? "partial" : "failed";
    const content = [partial, reason ?? (status === "partial" ? CUT_OFF : "")]
      .filter(Boolean)
      .join("\n\n");
    emit({ type: "error", error: reason ?? CUT_OFF, retrying: false });
    return settle({
      status,
      cut: true,
      offer: limited,
      reply: {
        content,
        provider: work.checkpoint?.provider ?? null,
        model: work.checkpoint?.model ?? null,
      },
    });
  };

  /** Another writer ended or took the turn; report what it says now. */
  const reportLoss = async (): Promise<HostOutcome> => {
    const end = await loadEnd(lease.userId, lease.id);
    if (end) {
      send({ type: "sync", seq: end.seq });
      emitLast({ type: "done", status: end.status, messageId: end.messageId });
      return "ended";
    }
    const live = await loadLiveTurn(lease.userId, lease.id);
    send(
      live
        ? { type: "handoff", seq: live.lastSeq, status: live.status }
        : { type: "error", error: "This reply is no longer available.", retrying: false },
    );
    return "lost";
  };

  let context: TurnContext | undefined;
  try {
    for (;;) {
      // Outside the step's error handling: an answer that could not be published stays saved, and
      // the next host publishes it.
      if (session.work.next === "publish") return await publish();
      try {
        if (
          ceilingReached(session.work, clock.activeEndsAt) ||
          lease.segment >= TURN_LIMITS.segments
        )
          session.work = { ...session.work, limited: true };
        context ??= await input.loadContext();
        if (!session.turn.model)
          emit({
            type: "effort",
            step: 0,
            model: resolvePrimaryModel(context.setup.primaryModel) ?? "",
            level: session.turn.level,
            by: request.level === "auto" ? "thread" : "owner",
          });
        const result = await runSegment({
          session,
          context,
          writer,
          emit,
          clock,
          signal: AbortSignal.any([lost.signal, step.signal]),
          final: Boolean(session.work.limited),
          checkpoint: async (write) => {
            const seq = await checkpointTurn(lease, write);
            renewedAt = Date.now();
            unsaved = false;
            return seq;
          },
          ...(input.detached && turnHandoffEnabled(lease.userId)
            ? { detached: input.detached }
            : {}),
          mayDispatch: async () =>
            canWork(lease.userId) && (await isLeaseCurrent(lease)),
          savePlan: (items) => savePlanUnderLease(lease, items),
          onTiming,
        });
        if (result.type === "answer") continue;
        if (result.reason === "ceiling") {
          session.work = { ...session.work, limited: true };
          continue;
        }
        return await pause(result.reason);
      } catch (error) {
        if (lost.signal.aborted || error instanceof TurnFencedError)
          return await reportLoss();
        if (session.work.next === "publish") continue;
        const outcome = await onFailure(error);
        if (outcome) return outcome;
      }
    }
  } catch (error) {
    if (error instanceof TurnFencedError) return reportLoss();
    throw error;
  } finally {
    clearInterval(watcher);
  }
}
