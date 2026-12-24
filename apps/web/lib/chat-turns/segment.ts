import { randomUUID } from "node:crypto";
import type { ModelMessage } from "ai";
import type { ChatPauseReason, ChatStep } from "@repo/chat-engine/chat";
import { mergeAgentMessages } from "@repo/chat-engine/chat-prompt";
import {
  generateTurnSegmentStream,
  type ChatMessage,
  type ChatSegmentChunk,
} from "@/lib/chat";
import { savedChatFile } from "@/lib/chat-files-constants";
import type { GeneratedChatFile } from "@/lib/chat-file-generation";
import { chatGenerationOptions } from "@/lib/chat-generation-options";
import { CHAT_TOOL_REGISTRY } from "@/lib/chat-tool-registry";
import { canonicalDigest, digest } from "@/lib/chat-runs/store";
import { clip } from "@/lib/chat-runs/text";
import type { LiveTurn, TurnEventBody } from "@/lib/chat-turn-events";
import type { GenerationMilestone } from "@/lib/generation-timings";
import { turnOutboundPolicy } from "@/lib/turn-tools/egress";
import { guardTools } from "@/lib/turn-tools/grants";
import { encodeStep, type StepBody } from "./bodies";
import type { TurnContext } from "./context";
import type { EventWriter } from "./event-log";
import type { CheckpointWrite } from "./lease";
import { TURN_LIMITS, TURN_REPLAY, WRAP_UP_AT } from "./limits";
import { FINAL_ANSWER_NOTE, FLAT_PROGRESS_NOTE, WRAP_UP_NOTE } from "./note";
import type { TurnLease, TurnWork } from "./types";

// One engine call of a turn, from its checkpoint to an answer or a pause. Every finished step is
// saved before the next model call starts.

/** A turn while a host holds it. `saved` is its last checkpoint with the large parts loaded. */
export type TurnSession = {
  lease: TurnLease;
  work: TurnWork;
  /** What a viewer sees now, including events not yet checkpointed. */
  turn: LiveTurn;
  saved: StepBody;
};

export type SegmentClock = {
  /** Pause between steps from here on. */
  softAt: number;
  /** Abort whatever runs. */
  hardAt: number;
  /** When the turn has used its active time. */
  activeEndsAt: number;
};

export type SegmentResult =
  | { type: "answer" }
  | { type: "paused"; reason: ChatPauseReason };

/** Which ceiling leaves room only for the final answer, or null. */
export function ceilingReached(
  work: Pick<TurnWork, "usage" | "progress"> & {
    checkpoint: { step: number } | null;
  },
  activeEndsAt: number,
  now = Date.now(),
): string | null {
  const { usage, progress, checkpoint } = work;
  if (now >= activeEndsAt) return "time";
  if ((checkpoint?.step ?? 0) >= TURN_LIMITS.steps - 1) return "steps";
  // The call being started is already counted, so at the limit it is the last one.
  if (usage.modelCalls >= TURN_LIMITS.modelCalls) return "model calls";
  if (usage.inputTokens >= TURN_LIMITS.inputTokens) return "input";
  if (usage.outputTokens >= TURN_LIMITS.outputTokens) return "output";
  if (progress.flatSteps >= TURN_LIMITS.flatSteps + TURN_LIMITS.flatStepsAfterNote)
    return "progress";
  return null;
}

/**
 * Whether to stop between two steps. A disconnected reader is not a reason here: without a
 * background host a pause would only leave the turn waiting for its owner.
 */
export function pauseReason(
  work: Parameters<typeof ceilingReached>[0],
  clock: SegmentClock,
  now = Date.now(),
): ChatPauseReason | undefined {
  if (ceilingReached(work, clock.activeEndsAt, now)) return "ceiling";
  return now >= clock.softAt ? "host_deadline" : undefined;
}

const GENERATED_IMAGE =
  /!\[Generated image\]\(data:image\/png;base64,([A-Za-z0-9+/=]+)\)/g;
const MAX_ACTIVITY_QUERY = 500;
const READ_WAIT_MS = 2_000;

const hasNote = (messages: readonly ModelMessage[], note: string) =>
  messages.some((message) => message.role === "user" && message.content === note);

export async function runSegment(input: {
  session: TurnSession;
  context: TurnContext;
  writer: EventWriter;
  /** Shows and logs one event; it also becomes part of session.turn. */
  emit: (event: TurnEventBody) => void;
  checkpoint: (write: CheckpointWrite) => Promise<number>;
  clock: SegmentClock;
  signal: AbortSignal;
  /** Answer without tools: a ceiling was reached. */
  final: boolean;
  mayDispatch: () => Promise<boolean>;
  savePlan: Parameters<typeof generateTurnSegmentStream>[2]["savePlan"];
  onTiming: (milestone: GenerationMilestone) => void;
}): Promise<SegmentResult> {
  const { session, context, emit, clock, signal, final } = input;
  const { lease, saved } = session;
  const { setup } = context;
  const start = session.work.checkpoint;
  let step = start?.step ?? 0;
  let messages = saved.messages;
  const evidence = new Set(saved.evidence.map(digest));
  let read = saved.evidence.length;
  let shown = saved.shownUrls.length;
  const usage = { ...session.work.usage };
  const calls = { ...session.work.calls };
  let files: GeneratedChatFile[] = [];
  let images: { id: string; base64: string }[] = [];
  let imageLinks = "";
  let stepHasText = false;
  /** The step's text as read here, without images. */
  let readText = "";

  const onDelta = (raw: string) => {
    // The engine writes a finished image into the text as megabytes of base64. Store it with the
    // step and carry its link into the answer that follows.
    const text = raw.replace(GENERATED_IMAGE, (_match, base64: string) => {
      const id = randomUUID();
      images.push({ id, base64 });
      imageLinks += `![Generated image](/api/chat/threads/${lease.threadId}/images/${id})\n\n`;
      return "";
    });
    readText += text;
    // Blank lines the engine puts between two steps belong to neither.
    if (!text || (!stepHasText && !text.trim())) return;
    stepHasText = true;
    emit({ type: "delta", step, text });
  };

  /** Whether the loop below has read everything this step streamed. */
  const isRead = (done: ChatStep) =>
    readText.trim().length >= done.text.trim().length &&
    done.messages.every(
      (message) =>
        message.role !== "tool" ||
        message.content.every(
          (part) =>
            part.type !== "tool-result" ||
            !Object.hasOwn(CHAT_TOOL_REGISTRY, part.toolName) ||
            session.turn.toolActivity.some(
              (item) => item.id === part.toolCallId && item.status !== "running",
            ),
        ),
    );

  const onStepEnd = async (done: ChatStep) => {
    const { work } = session;
    // Claude's stream can break off and still finish, as "other". That text is not an answer.
    if (done.finishReason !== "stop" && done.finishReason !== "tool-calls")
      throw new Error(`Chat did not complete (${done.finishReason})`);
    // The SDK calls this while the step's last parts can still be on their way to the loop. A
    // checkpoint taken now would miss them.
    for (const until = Date.now() + READ_WAIT_MS; !isRead(done); ) {
      signal.throwIfAborted();
      if (Date.now() >= until) throw new Error("The step's stream was not read");
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const toolStep = done.toolCalls > 0;
    if (!toolStep) input.onTiming("generation_complete");
    // The step's last events and its checkpoint are saved together.
    input.writer.hold();
    const level = done.effort?.level ?? session.turn.level;
    if (done.model !== session.turn.model || level !== session.turn.level)
      emit({
        type: "effort",
        step,
        model: done.model,
        level,
        by: session.turn.effortTrail.at(-1)?.by ?? "thread",
      });
    emit({ type: "step", step, commentary: toolStep });
    for (const file of files)
      emit({ type: "file", file: savedChatFile(file, lease.threadId) });
    if (imageLinks) emit({ type: "delta", step: step + 1, text: imageLinks });
    // A model can end without a word after narrating its last tool call.
    const narration = session.turn.commentary.at(-1)?.text;
    if (!toolStep && !session.turn.answerText.trim() && narration)
      emit({ type: "revision", text: narration });

    const { figureEvidence, shownUrls = [], ...state } = done.state;
    const body: StepBody = {
      messages: done.messages,
      evidence: figureEvidence.slice(read),
      shownUrls: shownUrls.slice(shown),
    };
    for (const text of body.evidence) evidence.add(digest(text));
    usage.inputTokens += done.usage.inputTokens ?? 0;
    usage.outputTokens += done.usage.outputTokens ?? 0;
    // Counted before it is made: a host lost during the next call leaves it spent.
    if (toolStep) usage.modelCalls += 1;
    const lastDigest = canonicalDigest([
      [...evidence].sort(),
      state.contractEvidence,
      state.webSearch?.attemptedQueries ?? [],
      session.turn.files.map(({ id }) => id),
      session.turn.plan?.items ?? [],
    ]);
    const bodies = encodeStep(body);
    const next: TurnWork = {
      ...work,
      next: toolStep || !session.turn.answerText.trim() ? "segment" : "publish",
      setup,
      usage: { ...usage },
      calls: { ...calls },
      faults: 0,
      progress: {
        lastDigest,
        flatSteps:
          lastDigest === work.progress.lastDigest
            ? work.progress.flatSteps + 1
            : 0,
      },
      contracts: [
        ...new Set([
          ...work.contracts,
          ...state.contractEvidence.map(({ id }) => id.toLowerCase()),
        ]),
      ],
      checkpoint: {
        step: step + 1,
        steps: [
          ...(work.checkpoint?.steps ?? []),
          bodies.map((part) => part.digest),
        ],
        answerText: session.turn.answerText,
        commentary: session.turn.commentary,
        toolActivity: session.turn.toolActivity,
        effortTrail: session.turn.effortTrail,
        files: session.turn.files,
        plan: session.turn.plan,
        state,
        model: done.model,
        provider: done.provider,
        // The statement that saves this sets the number its events reached.
        throughSeq: 0,
      },
    };
    await input.writer.commit(async (events) => {
      const seq = await input.checkpoint({
        work: next,
        events,
        bodies,
        files,
        images,
      });
      next.checkpoint!.throughSeq = seq;
      return seq;
    });
    session.work = next;
    messages = mergeAgentMessages(messages, done.messages);
    session.saved = {
      messages,
      evidence: figureEvidence,
      shownUrls,
    };
    read = figureEvidence.length;
    shown = shownUrls.length;
    step += 1;
    files = [];
    images = [];
    imageLinks = "";
    stepHasText = false;
    readText = "";
  };

  /** The application's own notes. They become part of the saved work, so each is given once. */
  const notes = (): ModelMessage[] => {
    const note = (content: string): ModelMessage[] => [{ role: "user", content }];
    if (final) return hasNote(messages, FINAL_ANSWER_NOTE) ? [] : note(FINAL_ANSWER_NOTE);
    if (session.work.progress.flatSteps === TURN_LIMITS.flatSteps)
      return note(FLAT_PROGRESS_NOTE);
    const wrapUpAt =
      clock.activeEndsAt - TURN_LIMITS.activeMs * (1 - WRAP_UP_AT);
    return Date.now() >= wrapUpAt && !hasNote(messages, WRAP_UP_NOTE)
      ? note(WRAP_UP_NOTE)
      : [];
  };

  const resumed: ChatMessage[] = start
    ? [{ role: "assistant", content: "", agentMessages: messages, pausedForTime: true }]
    : [];
  const stream: AsyncGenerator<ChatSegmentChunk> = generateTurnSegmentStream(
    [...context.messages, ...resumed],
    chatGenerationOptions({
      userId: lease.userId,
      temporary: false,
      primaryModel: setup.primaryModel,
      primaryImageInputSupported: setup.imageInput,
      enableImageGeneration: setup.images,
      enableWebSearch: true,
      documents: context.documents,
      focusContract: setup.focus,
      // Contract changes need the approval handler of plan phase 6.
      approvalSecret: null,
      signal,
      onTiming: input.onTiming,
      previousDownloadCount: session.turn.files.length,
      plan: {
        threadId: lease.threadId,
        plan: setup.plan,
        onPlan: (plan) => emit({ type: "plan", plan }),
      },
    }),
    {
      turn: { id: lease.id, segment: lease.segment },
      // The instructions hold the time, so it stays that of the start for the whole turn.
      now: () => new Date(session.turn.startedAt),
      deadlineAt: clock.hardAt,
      maxSteps: final ? 1 : TURN_LIMITS.steps - step,
      reasoningEffort: session.turn.level,
      replayLimits: TURN_REPLAY,
      ...(start
        ? {
            resumeState: {
              ...start.state,
              figureEvidence: saved.evidence,
              shownUrls: saved.shownUrls,
            },
          }
        : {}),
      toolBudgets: {
        searches: TURN_LIMITS.searches - usage.searches,
        urlReads: TURN_LIMITS.pageReads - usage.pageReads,
        httpFetches: TURN_LIMITS.httpFetches - usage.httpFetches,
        images: TURN_LIMITS.images - usage.images,
        onUse: (call) => {
          usage[
            (
              {
                search: "searches",
                url_read: "pageReads",
                http_fetch: "httpFetches",
                image: "images",
              } as const
            )[call]
          ] += 1;
        },
      },
      injectMessages: notes,
      pauseWhen: () => (final ? undefined : pauseReason(session.work, clock)),
      onStepEnd,
      outboundPolicy: turnOutboundPolicy({
        privateThread: setup.privateThread,
        mayDispatch: () => !signal.aborted,
      }),
      guardExtension: guardTools({ mayDispatch: input.mayDispatch, calls }),
      onFile: (file) => files.push(file),
      savePlan: input.savePlan,
      privatePlan: setup.privateThread,
    },
  );

  for await (const chunk of stream) {
    switch (chunk.type) {
      case "delta":
        if (chunk.text) input.onTiming("first_output");
        onDelta(chunk.text);
        break;
      case "tool":
        input.onTiming("first_output");
        emit({
          type: "tool",
          activity: {
            ...chunk.activity,
            query: clip(chunk.activity.query, MAX_ACTIVITY_QUERY),
          },
        });
        break;
      case "step":
        break;
      case "done":
        return chunk.reply.paused
          ? { type: "paused", reason: chunk.reply.pauseReason ?? "host_deadline" }
          : { type: "answer" };
      default:
        // Approvals, repairs and tool events are not part of this turn's menu yet.
        throw new Error(`Unexpected ${chunk.type} in a unified turn`);
    }
  }
  throw new Error("The turn's model call ended without a result");
}
