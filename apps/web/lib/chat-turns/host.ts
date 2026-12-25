import {
  compactAgentMessages,
  ReplayLimitError,
} from "@repo/chat-engine/chat-agent-history";
import { providerRetryHint } from "@repo/chat-engine/retry-hint";
import { withoutVisualPages } from "@/lib/visuals/tool";
import { IMAGE_INPUT_UNAVAILABLE } from "@repo/chat-engine/routing";
import type { ChatPauseReason } from "@repo/chat-engine/chat";
import { verifyFigures } from "@repo/chat-engine/web-citations";
import {
  finishReplyContent,
  withQuoteCheckEvidence,
} from "@/lib/chat-reply-content";
import { canWork, turnHandoffEnabled, turnReviewEnabled } from "@/lib/chat-runs/policy";
import { sql } from "@vercel/postgres";
import {
  foldTurnEvent,
  type TurnEventBody,
  type TurnStreamLine,
} from "@/lib/chat-turn-events";
import type { GenerationMilestone } from "@/lib/generation-timings";
import { resolvePrimaryModel } from "@/lib/llm-client";
import { readActions } from "./approvals";
import { commitmentGaps } from "./commitments";
import { expectedLevel } from "./effort";
import type { TurnContext } from "./context";
import { EventWriter } from "./event-log";
import { rewindTo } from "./fold";
import { readAdded } from "./inbox";
import { earlierInLine, NOTHING_EARLIER, type Earlier } from "./line";
import { claimNote, recap } from "./note";
import {
  appendTurnEvents,
  checkLease,
  checkpointTurn,
  isLeaseCurrent,
  parkForOwner,
  parkTurn,
  releaseTurn,
  renewTurn,
  saveReview,
  TurnContractError,
} from "./lease";
import { TURN_LEASE, TURN_LIMITS } from "./limits";
import { savePlanUnderLease } from "./plan";
import { continueAfterAnswer, recapNote, resolvePending } from "./resolve";
import {
  ceilingReached,
  runSegment,
  sharingOf,
  type SegmentClock,
  type TurnSession,
} from "./segment";
import { CHECKS } from "@/lib/turn-files/limits";
import { interimNote } from "@/lib/turn-files/note";
import { checkNote, checkReply, isInterim, openNote, type CheckedReply } from "./verify";
import { settleTurn, TurnUnreadError, type TurnReply } from "./settle";
import { loadEnd, loadLiveTurn } from "./store";
import { TurnFencedError, type TurnInput } from "./types";

// Works on a turn under its lease until it ends, or until this host's time is short: then a
// background host goes on, or, without one, the turn waits for its owner. host-inline.ts runs this in
// the request that accepted or continued the turn, host-background.ts in a step of a Workflow run.

export type HostOutcome =
  | "ended"
  | "waiting"
  | "lost"
  /** It waits for its owner to answer what a step asked. */
  | "asked"
  /** Handed over. In a Workflow run its next step goes on. */
  | "released"
  /** Handed over with a tool call that needs a function of its own. */
  | "deferred";

/** Ends only the model call: the owner added a message while its answer was being written. */
class TurnSteered extends Error {}

const MAX_RETRY_WAIT_MS = 10_000;
/** How long a host that has stopped waits for a cell it cut off. */
const CELL_END_MS = 15_000;
const UNMET =
  "*SignLoop checked this reply: a change or file it mentions was not made. What was done is listed below it.*";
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
  let steerable = false;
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
      const inbox = renew ? await renewTurn(lease) : await checkLease(lease);
      if (inbox === null) lost.abort(new TurnFencedError());
      else {
        if (renew) renewedAt = Date.now();
        session.inbox = Math.max(session.inbox, inbox);
        // The answer being written does not know the new message. A tool at work is left alone.
        if (steerable && inbox > session.heard) {
          steerable = false;
          step.abort(new TurnSteered());
        }
      }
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

  const parts = {
    session,
    writer,
    emit,
    checkpoint: async (write: Parameters<typeof checkpointTurn>[1]) => {
      const saved = await checkpointTurn(lease, write);
      renewedAt = Date.now();
      unsaved = false;
      return saved;
    },
  };

  /** What was asked and done in the turns this one goes on from. They have ended, so it never changes. */
  let line: Promise<Earlier> | undefined;
  const earlier = () => (line ??= request.continues ? earlierInLine(lease.id) : Promise.resolve(NOTHING_EARLIER));

  /** What the saved answer claims without a receipt, or left out. */
  const findGaps = async (
    added: Awaited<ReturnType<typeof readAdded>>,
    checked: CheckedReply | null,
  ) => {
    const { work, turn } = session;
    const before = await earlier();
    return commitmentGaps({
      earlier: { ...before, files: before.files.length },
      requests: [request.text, ...added.map(({ text }) => text)],
      answer: turn.answerText,
      actions: work.batch ? await readActions(sql, lease.id) : [],
      // A missing file is said once, by the check that knows which.
      files: checked?.missing ? 1 : session.turn.files.length,
      filesChecked: Boolean(work.setup?.files),
      canWrite: Boolean(work.setup?.approvals),
      first: work.repairs === 0,
    });
  };
  /** Opens the reply's files again and compares them with what was asked. Null for a plain answer. */
  const check = async (added: Awaited<ReturnType<typeof readAdded>>): Promise<CheckedReply | null> => {
    const { setup } = session.work;
    if (!setup?.files) return null;
    const before = await earlier();
    const checked = await checkReply({
      session,
      earlier: before,
      requests: [...before.requests, request.text, ...added.map(({ text }) => text)],
      sharing: sharingOf({ session, emit }, setup),
      interim: isInterim(session, added),
      signal: AbortSignal.any([lost.signal, AbortSignal.timeout(Math.max(1, clock.hardAt - Date.now()))]),
      onStart: () => emit({ type: "status", status: "verifying", label: "Checking the result" }),
      mayReview: () =>
        !session.work.limited &&
        session.work.usage.modelCalls < TURN_LIMITS.modelCalls &&
        clock.hardAt - Date.now() > CHECKS.reviewMs,
      saveReview: async (review) => {
        const { work } = session;
        const asked = !("problems" in review);
        session.work = {
          ...work,
          review,
          usage: { ...work.usage, modelCalls: work.usage.modelCalls + (asked ? 1 : 0) },
        };
        await saveReview(lease, session.work);
      },
    });
    return checked;
  };

  /** Whether a second reader is due and only another host has the time for it. */
  const needsFreshHost = () =>
    lease.host === "request" &&
    turnHandoffEnabled(lease.userId) &&
    Boolean(session.work.setup?.files && (session.turn.plan?.items.length ?? 0) >= CHECKS.reviewPlanItems) &&
    turnReviewEnabled(lease.userId) &&
    !session.work.limited &&
    clock.hardAt - Date.now() <= CHECKS.reviewMs;

  /** Publish the answer the last step saved, or null when the turn has to go on first. It needs no
   * model, so a new host can do it too. */
  const publish = async (): Promise<HostOutcome | null> => {
    if (!session.work.limited && session.inbox > session.work.consumedInbox) {
      await continueAfterAnswer(parts, { type: "added" });
      return null;
    }
    const added = session.work.consumedInbox ? await readAdded(lease.id, 0) : [];
    // A second reader takes a while. A request that has little time left leaves that to a host with more.
    if (needsFreshHost()) return pause("host_deadline");
    const checked = await check(added);
    const goOn = async (reason: Parameters<typeof continueAfterAnswer>[1]) => {
      if (checked) emit({ type: "status", status: "working", label: "Working" });
      await continueAfterAnswer(parts, reason);
      return null;
    };
    // Written while the result was being checked, so it is read before the reply can end.
    if (!session.work.limited && session.inbox > session.work.consumedInbox) return goOn({ type: "added" });
    const claims = await findGaps(added, checked);
    const { work, turn, saved } = session;
    const open = checked?.gaps ?? [];
    const canGoOn = !work.limited && !ceilingReached(work, clock.activeEndsAt);
    if (checked?.missing && canGoOn && isInterim(session, added))
      return goOn({ type: "interim", note: checkNote(interimNote, [], open) });
    if ((claims.length || open.some(({ explained }) => !explained)) && canGoOn && work.repairs < TURN_LIMITS.repairs)
      return goOn({ type: "repair", note: checkNote(claimNote, claims, open) });
    const unmet = claims.length + open.length > 0;
    const state = work.checkpoint!.state;
    const text = [turn.answerText.trim(), claims.length ? UNMET : "", open.length ? openNote(open) : ""]
      .filter(Boolean)
      .join("\n\n");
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
      content: checked ? checked.link(assistantMessage) : assistantMessage,
      provider,
      model,
      agentMessages: compactAgentMessages(
        withoutVisualPages(saved.messages.filter((message) => message.role !== "user")),
      ),
      contractEvidence:
        withQuoteCheckEvidence(state.contractEvidence, quoteChecks) ?? [],
      webSources: state.webSearch?.sources,
      quoteChecks,
    };
    const checks = checked && {
      passed: checked.passed,
      record: { ...checked.record, ...(open.length ? { open: open.map(({ owner }) => owner) } : {}) },
    };
    return settle({
      ...(work.limited
        ? { status: "partial", offer: true }
        : { status: unmet ? "partial" : "completed" }),
      reply,
      ...(checks ? { checks } : {}),
    });
  };

  /** Requests sent at the start of a step that did not finish may have arrived. They stay with the
   * saved step, where resolvePending finds them, and are not sent again. */
  const reopen = () => {
    if (!session.inFlight) return;
    session.work = {
      ...session.work,
      checkpoint: { ...session.work.checkpoint!, pending: session.inFlight },
    };
    session.inFlight = null;
    session.sending = [];
  };
  /** The owner added a message while the answer was written: it is a note now, and the step runs
   * again with the message. */
  const steer = async () => {
    step = new AbortController();
    emit({
      type: "step",
      step: session.work.checkpoint?.step ?? 0,
      commentary: true,
    });
    unsaved = false;
    session.work = {
      ...session.work,
      usage: {
        ...session.work.usage,
        modelCalls: session.work.usage.modelCalls + 1,
      },
    };
  };
  /** Give up the step in progress: what it showed is taken back, and it may run again. */
  const giveUpStep = async () => {
    await writer.discard();
    step = new AbortController();
    unsaved = false;
    emit(rewindTo(session.work.checkpoint));
    reopen();
    session.work = {
      ...session.work,
      faults: session.work.faults + 1,
      usage: {
        ...session.work.usage,
        modelCalls: session.work.usage.modelCalls + 1,
      },
    };
  };
  /** Wait for the owner, or go on at once (null) when they have written meanwhile. */
  const waitForOwner = async (): Promise<HostOutcome | null> => {
    let parked = false;
    let seq = 0;
    await writer.commit(async (events) => {
      const result = await parkForOwner(lease, session.work, events);
      ({ parked, seq } = result);
      session.inbox = result.inbox;
      return seq;
    });
    if (!parked) return null;
    emitLast({ type: "status", status: "needs_input", label: "Waiting for you" });
    send({ type: "handoff", seq, status: "needs_input" });
    return "asked";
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
  let recapped = false;
  try {
    for (;;) {
      // Outside the step's error handling: an answer that could not be published stays saved, and
      // the next host publishes it.
      if (session.work.next === "publish")
        try {
          const outcome = await publish();
          if (outcome) return outcome;
        } catch (error) {
          // The message is saved, and the answer has not been published: read it first.
          if (!(error instanceof TurnUnreadError)) throw error;
          session.inbox = error.inbox;
          continue;
        }
      try {
        if ((await resolvePending({ ...parts, signal: lost.signal })) === "asks") {
          const outcome = await waitForOwner();
          if (outcome) return outcome;
          continue;
        }
        if (
          ceilingReached(session.work, clock.activeEndsAt) ||
          lease.segment >= TURN_LIMITS.segments
        )
          session.work = { ...session.work, limited: true };
        context ??= await input.loadContext();
        // It began again from its question, but what its owner approved and answered still holds.
        if (!session.work.checkpoint && lease.segment > 1 && !recapped) {
          recapped = true;
          const done = await recapNote(lease.id);
          if (done) session.notes.push(recap(done));
        }
        if (!session.turn.model)
          emit({
            type: "effort",
            step: 0,
            model: resolvePrimaryModel(context.setup.primaryModel) ?? "",
            level: expectedLevel(context.setup, session.work.effort.level),
            by: request.level === "auto" && !request.start ? "thread" : "owner",
          });
        const result = await runSegment({
          ...parts,
          context,
          clock,
          signal: AbortSignal.any([lost.signal, step.signal]),
          final: Boolean(session.work.limited),
          levelFixed: request.level !== "auto",
          onSteerable: (now) => {
            steerable = now;
          },
          ...(input.detached && turnHandoffEnabled(lease.userId)
            ? { detached: input.detached }
            : {}),
          mayDispatch: async () =>
            canWork(lease.userId) && (await isLeaseCurrent(lease)),
          claimApproved: () => resolvePending({ ...parts, signal: lost.signal }, "send"),
          savePlan: (items) => savePlanUnderLease(lease, items),
          onTiming,
        });
        if (result.type === "answer") continue;
        if (result.reason === "ceiling") {
          session.work = { ...session.work, limited: true };
          continue;
        }
        // resolvePending puts it to the owner, or finds that nothing is left to ask.
        if (result.reason === "owner") continue;
        return await pause(result.reason);
      } catch (error) {
        steerable = false;
        if (lost.signal.aborted || error instanceof TurnFencedError)
          return await reportLoss();
        if (session.work.next === "publish") continue;
        if (step.signal.reason instanceof TurnSteered) {
          await steer();
          continue;
        }
        const outcome = await onFailure(error);
        if (outcome) return outcome;
      }
    }
  } catch (error) {
    if (error instanceof TurnFencedError) return reportLoss();
    throw error;
  } finally {
    clearInterval(watcher);
    // A cell that was cut off is being ended: its files are saved, or its machine given up.
    if (session.cells?.size)
      await Promise.race([
        Promise.all(session.cells),
        new Promise((resolve) => setTimeout(resolve, CELL_END_MS)),
      ]);
  }
}
