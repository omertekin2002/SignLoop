import { randomUUID } from "node:crypto";
import { getChatDocumentsForUser } from "@/lib/server-db";
import type { ModelMessage } from "ai";
import type { OutboundRequest } from "@repo/chat-engine";
import type { ChatToolContext, ChatToolExtension } from "@repo/chat-engine/chat";
import {
  describeToolInput,
  type ChatPauseReason,
  type ChatStep,
} from "@repo/chat-engine/chat";
import { mergeAgentMessages } from "@repo/chat-engine/chat-prompt";
import {
  generateTurnSegmentStream,
  takesPictures,
  type ChatMessage,
  type ChatSegmentChunk,
} from "@/lib/chat";
import { savedChatFile, type ChatFileInfo } from "@/lib/chat-files-constants";
import type { DocumentAccess } from "@/lib/chat-document-tools";
import type { GeneratedChatFile } from "@/lib/chat-file-generation";
import type { ChatDocument } from "@/lib/chat-files-shared";
import { chatGenerationOptions } from "@/lib/chat-generation-options";
import { canonicalDigest, digest } from "@/lib/chat-runs/store";
import { clip } from "@/lib/chat-runs/text";
import type {
  EffortLevel,
  LiveTurn,
  RefusedRequest,
  TurnEventBody,
  TurnToolActivity,
} from "@/lib/chat-turn-events";
import type { TurnEffect } from "@/lib/chat-approval";
import type { GenerationMilestone } from "@/lib/generation-timings";
import { isRecord } from "@/lib/utils";
import { chatToolApprovalSecret } from "@/lib/chat-engine-config";
import {
  askOwnerExtension,
  type AskedQuestion,
} from "@/lib/turn-tools/ask-owner";
import { requestKey, turnOutboundPolicy } from "@/lib/turn-tools/egress";
import { revealHidden } from "@/lib/turn-tools/hidden-text";
import { countLongWork, shouldAskToStart } from "@/lib/turn-tools/long-work";
import {
  actionDigest,
  effectOf,
  newProposal,
  REPLACED,
  type NewAction,
} from "./approvals";
import { addedMessage, readAdded } from "./inbox";
import {
  planProposal,
  proposeCalls,
  pythonProposal,
  resolveCalls,
  waitingCalls,
} from "./propose";
import { guardTools } from "@/lib/turn-tools/grants";
import { deferrableTools } from "@/lib/turn-tools/deferrable";
import type { CellAnswer } from "@/lib/python-workspace/cell";
import { recordForTurn, type WorkspaceContract } from "@/lib/python-workspace/contracts";
import { workspaceSeeds } from "@/lib/python-workspace/files";
import { CELLS } from "@/lib/python-workspace/limits";
import {
  pythonConsent,
  workspaceExtension,
  type WorkspaceTurn,
} from "@/lib/python-workspace/tools";
import type { SharingTurn } from "@/lib/turn-files/share";
import { SHARING } from "@/lib/turn-files/limits";
import { countShared, FULL } from "@/lib/turn-files/versions";
import { visualMayAdd, visualPage } from "@/lib/visuals/store";
import { visualExtension, type NewVisual } from "@/lib/visuals/tool";
import { isOutboundTool } from "@repo/chat-engine/outbound-policy";
import { effortExtension } from "@/lib/turn-tools/effort-tool";
import { encodeStep, loadSteps, withoutPictures, type StepBody } from "./bodies";
import type { TurnContext } from "./context";
import {
  CANNOT_ASK_ERROR,
  deferrableExtension,
  inCallOrder,
  runDeferred,
  withResult,
} from "./deferred";
import { downloadsOf, savedSources } from "./downloads";
import { claimOutbound } from "./execute";
import { expectedLevel, type TurnEffort } from "./effort";
import type { EventWriter } from "./event-log";
import { isLeaseCurrent, type CheckpointWrite, type Saved } from "./lease";
import { APPROVED_SEND, TURN_LIMITS, TURN_REPLAY, WRAP_UP_AT } from "./limits";
import { FINAL_ANSWER_NOTE, FLAT_PROGRESS_NOTE, WRAP_UP_NOTE } from "./note";
import {
  TurnFencedError,
  type DeferredCall,
  type PendingBatch,
  type PendingCall,
  type TurnLease,
  type TurnWork,
} from "./types";

// One engine call of a turn, from its checkpoint to an answer or a pause. Every finished step is
// saved before the next model call starts.

/** A turn while a host holds it. `saved` is its last checkpoint with the large parts loaded. */
export type TurnSession = {
  lease: TurnLease;
  work: TurnWork;
  /** What a viewer sees now, including events not yet checkpointed. */
  turn: LiveTurn;
  saved: StepBody;
  /** The latest message the owner added, as far as this host knows. */
  inbox: number;
  /** The latest one in the prompt being answered. Its checkpoint records that only once the step ends. */
  heard: number;
  /** Notes of the application for the next step, once. */
  notes: string[];
  /** Approved requests that the next segment sends before anything else. */
  sending: (PendingCall & { callId: string; approvalId: string; key: string })[];
  /** Those requests until their results are saved, as the checkpoint has them. */
  inFlight: PendingBatch | null;
  /** Operations the owner declined in this turn, by digest. */
  declined: Set<string>;
  /** Cells still being ended after their host gave up. It waits for them before it stops. */
  cells?: Set<Promise<unknown>>;
  /** Shared files this host has opened again, and what was wrong with each. */
  checkedFiles?: Map<string, string | null>;
  /** Contracts that reached it with a file: no later request to an outside service may repeat them. */
  protected: Map<string, WorkspaceContract>;
  /** Addresses it was told to search for first (egress.ts). A new host may say so once more. */
  redirected: Set<string>;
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
 * Whether to stop between two steps. `detached` is only given when a background host can go on:
 * without one a pause would leave the turn waiting for its owner.
 */
export function pauseReason(
  work: Parameters<typeof ceilingReached>[0],
  clock: SegmentClock,
  now = Date.now(),
  detached?: () => boolean,
): ChatPauseReason | undefined {
  if (ceilingReached(work, clock.activeEndsAt, now)) return "ceiling";
  if (now >= clock.softAt) return "host_deadline";
  return detached?.() ? "detached" : undefined;
}

const GENERATED_IMAGE =
  /!\[Generated image\]\(data:image\/png;base64,([A-Za-z0-9+/=]+)\)/g;
const MAX_ACTIVITY_QUERY = 500;

/** What the engine's activity shows of an outside request's text. */
const shownInput = (tool: OutboundRequest["tool"], text: string) =>
  describeToolInput(tool, { query: text, url: text, prompt: text });

/** Hands the engine's tool context to the turn when the tools are built. */
const withGuard = (
  extension: ChatToolExtension,
  onContext: (context: ChatToolContext) => void,
): ChatToolExtension => ({
  ...extension,
  createTools: (context) => {
    onContext(context);
    return extension.createTools!(context);
  },
});

const hasNote = (messages: readonly ModelMessage[], note: string) =>
  messages.some((message) => message.role === "user" && message.content === note);

export type SegmentInput = {
  session: TurnSession;
  context: TurnContext;
  writer: EventWriter;
  /** Shows and logs one event; it also becomes part of session.turn. */
  emit: (event: TurnEventBody) => void;
  checkpoint: (write: CheckpointWrite) => Promise<Saved>;
  clock: SegmentClock;
  signal: AbortSignal;
  /** Answer without tools: a ceiling was reached. */
  final: boolean;
  /** The owner chose the level of this message, so the model cannot change it. */
  levelFixed: boolean;
  /** Whether a message of the owner may end the model call now: its answer has begun, and nothing it
   * started could be lost. */
  onSteerable: (steerable: boolean) => void;
  /** The host's reader has gone and this segment has run long enough to hand over. */
  detached?: () => boolean;
  mayDispatch: () => Promise<boolean>;
  /** Claims the approved requests that are still open, for this pass to send (resolve.ts). */
  claimApproved: () => Promise<unknown>;
  savePlan: Parameters<typeof generateTurnSegmentStream>[2]["savePlan"];
  onTiming: (milestone: GenerationMilestone) => void;
};

/** Save changed work with every event shown so far. */
export async function saveWork(
  input: Pick<SegmentInput, "session" | "writer" | "checkpoint">,
  work: TurnWork,
  bodies: CheckpointWrite["bodies"],
  extra: Partial<Omit<CheckpointWrite, "work" | "events" | "bodies">> = {},
): Promise<ChatFileInfo[]> {
  let made: ChatFileInfo[] = [];
  await input.writer.commit(async (events) => {
    const { seq, inbox, planStarted, files = [] } = await input.checkpoint({
      work,
      events,
      bodies,
      files: [],
      images: [],
      ...extra,
    });
    work.checkpoint!.throughSeq = seq;
    if (extra.startPlan) work.longWork = { ...work.longWork, started: Boolean(planStarted) };
    input.session.inbox = inbox;
    made = files;
    return seq;
  });
  return made;
}

/** The workspace as one step or one deferred call of the turn uses it. */
function workspaceOf(
  input: SegmentInput,
  use: {
    step: () => number;
    claimed: () => Set<string>;
    isPrivate: () => boolean;
    onAnswer: (answer: CellAnswer) => void;
  },
): WorkspaceTurn | undefined {
  const { session, context, emit } = input;
  const python = context.setup.python;
  if (!python) return undefined;
  return {
    lease: session.lease,
    note: python.note,
    emit,
    consent: () => pythonConsent(session.lease.userId, session.work.python, python.mode),
    onContracts: (contracts) => rememberContracts(session, contracts),
    ...use,
    isPrivate: () => workspacePrivate(input) || use.isPrivate(),
  };
}

/** Private material had reached the turn by its last saved step. */
function workspacePrivate({ session, context }: Pick<SegmentInput, "session" | "context">): boolean {
  const state = session.work.checkpoint?.state;
  return Boolean(
    context.setup.privateThread ||
      context.setup.focus ||
      state?.hasPrivate ||
      state?.contractEvidence.length ||
      session.work.contracts.length,
  );
}

const MAX_REFUSED = 40;

/** Sharing files, in a turn that may: each shown at once. */
export function sharingOf(
  { session, emit }: Pick<SegmentInput, "session" | "emit">,
  setup: TurnWork["setup"],
  onContracts: (contracts: readonly { id: string; revision: string; phrases: string[] }[]) => void = () => {},
  room?: SharingTurn["room"],
): SharingTurn | undefined {
  if (!setup?.files || !setup.python) return undefined;
  return {
    lease: session.lease,
    ...(room ? { room } : {}),
    onContracts: (contracts) => {
      rememberContracts(session, contracts);
      onContracts(contracts);
    },
    onShared: (file) => emit({ type: "file", file }),
    refusedContent: () => session.work.refusedContent ?? [],
    onRefused: (names, noFile) => {
      const after = session.turn.files.length;
      // The file itself was delivered, and then asked for once more by a wrong path.
      const refused = names.filter((name) => !noFile || !session.turn.files.some((file) => file.name === name));
      const known = session.work.refusedFiles ?? [];
      session.work = { ...session.work, refusedFiles: [...known, ...refused.map((name) => ({ name, after }))].slice(-MAX_REFUSED) };
    },
    onWrongBase: (content) => {
      const others = (session.work.refusedContent ?? []).filter(({ digest }) => digest !== content.digest);
      session.work = { ...session.work, refusedContent: [...others, { ...content, inbox: Math.max(session.heard, session.work.consumedInbox) }] };
    },
  };
}

/** What changed in the turn's cells, apart from their numbers: a cell that only repeats is no progress. */
const cellsKey = ({ cells = [] }: LiveTurn) =>
  cells.map(({ status, error, lines, displays, files }) => [status, error, lines, displays.length, files]);

const cellState = ({ cells, workspace }: LiveTurn) => ({
  ...(cells?.length ? { cells } : {}),
  ...(workspace ? { workspace } : {}),
});

/**
 * Run the calls the last step put off, one after another, and save each result in place of its
 * placeholder. False when one is left that needs a host of its own.
 */
async function runDeferredCalls(input: SegmentInput): Promise<boolean> {
  const { session, clock, signal } = input;
  const ran: { answer?: CellAnswer } = {};
  /** What a call that shares files may have seen. A cell's answer names its own. */
  let seen: readonly { id: string; revision: string }[] = [];
  const claimed = new Set<string>();
  const tools = deferrableTools(
    workspaceOf(input, {
      // The step that made them has been saved, and counted.
      step: () => session.work.checkpoint!.step,
      claimed: () => claimed,
      isPrivate: () => false,
      onAnswer: (answer) => {
        ran.answer = answer;
      },
    }),
    sharingOf(input, input.context.setup, (contracts) => {
      seen = contracts;
    }),
    downloadsOf(session, input.context.setup, {
      isPrivate: () => workspacePrivate(input),
      sources: () => savedSources(session),
      onContracts: (contracts) => {
        rememberContracts(session, contracts);
        seen = contracts;
      },
    }),
  );
  let used = false;
  for (;;) {
    const { work, lease } = session;
    const checkpoint = work.checkpoint;
    const [call, ...deferred] = checkpoint?.deferred ?? [];
    if (!checkpoint || !call) return true;
    const { callId } = call;
    // The owner has written since the call was made, so it no longer has their consent.
    const withdrawn = session.inbox > work.consumedInbox;
    delete ran.answer;
    seen = [];
    const { approved } = call;
    let effect: TurnEffect | null = null;
    let claimed = false;
    // An approved one is asked for by its row, which says so too when a message has withdrawn it.
    const running = withdrawn && !approved ? { result: REPLACED } : runDeferred(tools, call, {
      signal,
      deadlineAt: clock.hardAt,
      // It is not answered with an error for want of time: its owner would have to approve it again.
      used: used || Boolean(approved),
      mayDispatch: input.mayDispatch,
      ...(approved
        ? {
            claim: async () => {
              const outcome = await claimOutbound(lease, { id: approved, callId, tool: call.tool, input: call.input });
              claimed = !outcome;
              effect = outcome?.effect ?? null;
              return outcome;
            },
          }
        : {}),
    });
    const done = await track(session, running);
    const answered = ran.answer as CellAnswer | undefined;
    if (done === "later") return false;
    used = true;
    signal.throwIfAborted();
    // They were all made by the last step, because the turn paused right after it.
    const last = await loadSteps(lease.id, checkpoint.steps.slice(-1));
    const bodies = encodeStep({
      ...last,
      messages: withResult(last.messages, callId, done.result),
    });
    const ok = !(isRecord(done.result) && "error" in done.result);
    if (approved && claimed)
      effect = effectOf({ id: approved, tool: call.tool, state: ok ? "succeeded" : "failed", approved: true, summary: "" });
    const shown = session.turn.toolActivity.find(({ id }) => id === callId);
    input.writer.hold();
    if (effect) input.emit({ type: "approval", pending: 0, effects: [effect] });
    if (shown)
      input.emit({
        type: "tool",
        activity: {
          ...shown,
          status: ok ? "complete" : "error",
        },
      });
    const { state } = session.work.checkpoint!;
    const nextWork: TurnWork = {
      ...work,
      usage: session.work.usage,
      ...(session.work.refusedContent ? { refusedContent: session.work.refusedContent } : {}),
      ...(session.work.refusedFiles ? { refusedFiles: session.work.refusedFiles } : {}),
      faults: 0,
      checkpoint: {
        ...checkpoint,
        steps: [...checkpoint.steps.slice(0, -1), bodies.map((part) => part.digest)],
        toolActivity: session.turn.toolActivity,
        files: session.turn.files,
        ...cellState(session.turn),
        state,
        ...(answered || seen.length
          ? {
              state: stateAfter(state, {
                privacy: { private: answered?.privacy.private === true || seen.length > 0 },
                contracts: [...seen, ...(answered?.contracts ?? [])],
              }),
            }
          : {}),
        deferred,
      },
      // With those the call was told of, also when it has no answer.
      contracts: session.work.contracts,
    };
    await saveWork(input, nextWork, bodies, approved && claimed ? { sent: [{ id: approved, ok }] } : {});
    session.work = nextWork;
    session.saved = {
      ...session.saved,
      messages: withResult(session.saved.messages, callId, done.result),
    };
  }
}

/** The turn's run names these already. What the host saves next replaces that, so it must too. */
function rememberContracts(session: TurnSession, contracts: readonly { id: string }[]) {
  session.work = {
    ...session.work,
    contracts: [...new Set([...session.work.contracts, ...contracts.map(({ id }) => id)])],
  };
}

/** Contracts that a file brings with it: the turn depends on them, and keeps their names to itself. */
export function adoptContracts(session: TurnSession, contracts: readonly WorkspaceContract[]) {
  rememberContracts(session, contracts);
  for (const contract of contracts) session.protected.set(contract.id, contract);
}

/** A cell saw contracts, or anything private: later requests to outside services must know. */
function stateAfter(
  state: NonNullable<TurnWork["checkpoint"]>["state"],
  { privacy, contracts }: { privacy: { private: boolean }; contracts: readonly { id: string; revision: string }[] },
) {
  const known = new Map(
    [...state.contractEvidence, ...contracts].map((ref) => [`${ref.id}:${ref.revision}`, ref]),
  );
  return {
    ...state,
    ...(privacy.private ? { hasPrivate: true } : {}),
    contractEvidence: [...known.values()],
  };
}

/** Waits for a call, and lets the host wait for it too when this step is given up first. */
async function track<T>(session: TurnSession, call: T | Promise<T>): Promise<T> {
  const running = Promise.resolve(call);
  const cells = (session.cells ??= new Set());
  const settled = running.catch(() => {});
  cells.add(settled);
  void settled.then(() => cells.delete(settled));
  return running;
}

/** The time an approved request needs: its own limit in the engine, and some to save what it brings. */
const sendMs = (tool: string) => (tool === "generate_image" ? APPROVED_SEND.imageMs : APPROVED_SEND.requestMs);

export async function runSegment(input: SegmentInput): Promise<SegmentResult> {
  if (!(await runDeferredCalls(input))) return { type: "paused", reason: "defer" };
  // Only now is it certain that this pass goes on to the calls it was approved to send.
  const open = input.session.work.checkpoint?.pending?.calls ?? [];
  if (open.length) {
    if (input.clock.hardAt - Date.now() < Math.max(...open.map(({ tool }) => sendMs(tool)))) return { type: "paused", reason: "defer" };
    await input.claimApproved();
  }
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
  const pageReads = TURN_LIMITS.pageReads - usage.pageReads;
  const downloadsBefore = usage.downloads ?? 0;
  const calls = { ...session.work.calls };
  let files: GeneratedChatFile[] = [];
  let images: { id: string; base64: string }[] = [];
  let visuals: NewVisual[] = [];
  let visualsTaken = 0;
  let imageLinks = "";
  let stepHasText = false;
  let guard: ChatToolContext["egressGuard"] | undefined;
  let onContractEvidence: ChatToolContext["onContractEvidence"] | undefined;
  let sources: ChatToolContext["sources"];
  let claimed = new Set<string>();
  const workspace = workspaceOf(input, {
    step: () => step + 1,
    claimed: () => claimed,
    isPrivate: () => guard?.hasPrivate() === true,
    onAnswer: ({ privacy, contracts }) => {
      if (privacy.private)
        // Its words, and at least the fact that there are some.
        for (const text of ["a private workspace was used", ...privacy.texts])
          guard?.addContractText(text);
      for (const phrase of privacy.phrases) guard?.addPrivatePhrase(phrase);
      for (const ref of contracts) onContractEvidence?.(ref);
    },
  });
  /** Later requests to outside services may not repeat these contracts. */
  const protect = (contracts: readonly { id: string; revision: string; phrases: string[] }[]) => {
    for (const { id, revision, phrases } of contracts) {
      onContractEvidence?.({ id, revision });
      for (const phrase of phrases) guard?.addPrivatePhrase(phrase);
    }
  };
  // The text of a file an earlier reply made may quote any contract that reply had seen.
  adoptContracts(session, context.contracts);
  const adopt = (contracts: readonly WorkspaceContract[]) => {
    adoptContracts(session, contracts);
    protect(contracts);
  };
  /** Room in the chat's limit of files: of calls under way, and of files this step still has to save. */
  const room = { taken: 0 };
  let unsavedFiles = 0;
  const loaded = new Map<string, Promise<ChatDocument | null>>();
  const documentAccess: DocumentAccess | undefined = setup.files && {
    named: () => [...context.refs, ...session.turn.steers.flatMap(({ refs = [] }) => refs)],
    load: (id) => {
      const loading = loaded.get(id) ?? loadNamed(id);
      loaded.set(id, loading);
      return loading;
    },
    mayCreate: async () => {
      room.taken += 1;
      if ((await countShared(lease.threadId)) + room.taken <= SHARING.perThread) {
        unsavedFiles += 1;
        return null;
      }
      room.taken -= 1;
      return FULL;
    },
  };
  /** The text of a version its owner chose, once the turn depends on what it may quote. */
  const loadNamed = async (id: string): Promise<ChatDocument | null> => {
    adopt(await recordForTurn(lease));
    const [file] = await getChatDocumentsForUser(lease.userId, lease.threadId, [id]);
    if (!(await isLeaseCurrent(lease))) throw new TurnFencedError();
    return file && "text" in file && file.text.trim() ? file : null;
  };
  const downloads = downloadsOf(session, setup, {
    usage,
    isPrivate: () => workspacePrivate(input) || guard?.hasPrivate() === true,
    sources: () => sources,
    onContracts: (contracts) => {
      rememberContracts(session, contracts);
      protect(contracts);
    },
  });
  const extraTools = deferrableTools(workspace, sharingOf(input, setup, protect, room), downloads).map((item) => ({
    ...item,
    run: ((value, call) => track(session, item.run(value, call))) as typeof item.run,
  }));
  const seeds = setup.python ? await workspaceSeeds(lease.threadId) : null;
  /** Python calls that wait for their owner's word. */
  let askingPython: DeferredCall[] = [];
  let deferred: DeferredCall[] = [];
  let questions: { callId: string; question: AskedQuestion }[] = [];
  const longWork = { ...session.work.longWork };
  /** Kept outside the step as well: a step that is given up and runs again gets nothing back. */
  const spend = (change: Partial<Pick<TurnWork, "usage" | "longWork">>) => {
    session.work = { ...session.work, ...change };
  };
  const mayStart = setup.longWorkAsk
    ? () => {
        const refusal = countLongWork(longWork);
        spend({ longWork: { ...longWork } });
        return refusal;
      }
    : undefined;
  const { sending } = session;
  session.sending = [];
  session.heard = session.work.consumedInbox;
  const steerSteps = { ...session.work.steerSteps };
  let answering = false;
  let planSaved = false;
  let effort: TurnEffort = session.work.effort;
  /** The change the step in progress made. The next step is the first at that level. */
  let raised: { level: EffortLevel; reason: string } | null = null;

  const canAsk = setup.approvals && !final && Boolean(chatToolApprovalSecret());
  const refused = new Map<string, RefusedRequest>();
  const refusalOf = ({ tool, query }: TurnToolActivity) => {
    const reason = refused.get(requestKey(tool ?? "", query));
    return reason ? { refused: reason } : {};
  };

  const onDelta = (raw: string) => {
    // The engine writes a finished image into the text as megabytes of base64. Store it with the
    // step and carry its link into the answer that follows.
    const text = raw.replace(GENERATED_IMAGE, (_match, base64: string) => {
      const id = randomUUID();
      images.push({ id, base64 });
      imageLinks += `![Generated image](/api/chat/threads/${lease.threadId}/images/${id})\n\n`;
      return "";
    });
    // Blank lines the engine puts between two steps belong to neither.
    if (!text || (!stepHasText && !text.trim())) return;
    stepHasText = true;
    if (!answering && !sending.length) {
      answering = true;
      input.onSteerable(true);
    }
    emit({ type: "delta", step, text });
  };

  /** What the step asks its owner. Requests that cannot be put to them are answered here. */
  const ask = async (done: ChatStep) => {
    const { work } = session;
    const actions: NewAction[] = [];
    const calls: PendingCall[] = [];
    const answers = new Map<string, unknown>();
    const authority = session.heard;
    const batch = work.batch + 1;
    const run = lease;
    const add = (made: ReturnType<typeof newProposal>) => {
      if (!made) return false;
      actions.push(made.action);
      calls.push(made.pending);
      return true;
    };
    for (const { callId, question } of questions) {
      const id = randomUUID();
      const { blocking } = question;
      const { question: text, options = [] } = revealHidden(question);
      const input = { question: text, options, blocking };
      actions.push({
        id,
        authority,
        batch,
        ordinal: actions.length,
        callId,
        tool: "ask_owner",
        input,
        digest: actionDigest("ask_owner", input),
        effect: "read",
        state: blocking ? "proposed" : "succeeded",
        grant: null,
      });
      if (blocking) calls.push({ id, kind: "question", tool: "ask_owner", callId });
      emit({ type: "question", question: { id, text, options, blocking } });
    }
    const proposed = await proposeCalls(lease.userId, waitingCalls(done.messages), {
      hasPrivate:
        setup.privateThread ||
        done.state.hasPrivate === true ||
        done.state.contractEvidence.length > 0,
      wasDeclined: (tool, input) =>
        session.declined.has(actionDigest(tool, input)),
    });
    for (const item of proposed) {
      if (
        "proposal" in item &&
        add(newProposal(run, item.proposal, { authority, batch, ordinal: actions.length }))
      )
        continue;
      answers.set(
        item.call.callId,
        "refused" in item
          ? item.refused
          : { error: "The user cannot be asked for approval now, so this was not done." },
      );
      const shown = session.turn.toolActivity.find(({ id }) => id === item.call.callId);
      if (shown) emit({ type: "tool", activity: { ...shown, status: "error" } });
    }
    for (const call of askingPython) {
      const { code = "", description } = call.input as { code?: string; description?: string };
      if (
        !add(
          newProposal(
            run,
            pythonProposal(call.callId, call.input as Record<string, unknown>, code, description),
            { authority, batch, ordinal: actions.length },
          ),
        )
      )
        answers.set(call.callId, { error: CANNOT_ASK_ERROR });
    }
    const { plan } = session.turn;
    if (setup.longWorkAsk && shouldAskToStart(longWork, plan, planSaved))
      add(newProposal(run, planProposal(plan), { authority, batch, ordinal: actions.length }));
    if (calls.length) emit({ type: "approval", pending: calls.length });
    return {
      actions,
      messages: resolveCalls(done.messages, answers),
      batch: actions.length ? batch : work.batch,
      contracts: proposed.flatMap((item) =>
        "proposal" in item && item.proposal.target
          ? [item.proposal.target.contractId.toLowerCase()]
          : [],
      ),
      ...(calls.length ? { pending: { batch, calls } } : {}),
    };
  };

  const onStepEnd = async (done: ChatStep) => {
    const { work } = session;
    // From here on the step is being saved, so a new message waits for the next one.
    answering = false;
    input.onSteerable(false);
    // Claude's stream can break off and still finish, as "other". That text is not an answer.
    if (done.finishReason !== "stop" && done.finishReason !== "tool-calls")
      throw new Error(`Chat did not complete (${done.finishReason})`);
    const toolStep = done.toolCalls > 0;
    if (!toolStep) input.onTiming("generation_complete");
    // The step's last events and its checkpoint are saved together.
    input.writer.hold();
    const level = done.effort?.level ?? session.turn.level;
    const entry = session.turn.effortTrail.at(-1);
    if (done.model !== session.turn.model || level !== session.turn.level)
      emit({
        type: "effort",
        step,
        model: done.model,
        level,
        by: entry?.by ?? "thread",
        ...(entry?.step === step && entry.reason ? { reason: entry.reason } : {}),
      });
    emit({ type: "step", step, commentary: toolStep });
    if (raised) {
      const next = expectedLevel(setup, raised.level, done);
      // A provider without a stronger setting goes on as before, so there is nothing to announce.
      if (next !== level)
        emit({ type: "effort", step: step + 1, model: done.model, level: next, by: "model", reason: raised.reason });
    }
    for (const file of files)
      emit({
        type: "file",
        file: savedChatFile(setup.files ? { ...file, check: "draft" } : file, lease.threadId),
      });
    for (const { id, callId, title } of visuals)
      emit({ type: "visual", visual: { id, callId, title, url: `/api/chat/threads/${lease.threadId}/visuals/${id}` } });
    if (imageLinks) emit({ type: "delta", step: step + 1, text: imageLinks });
    // A model can end without a word after narrating its last tool call. A note without a call is an
    // answer that a message or a check replaced, and must not come back.
    const last = session.turn.commentary.at(-1);
    const narration =
      last && session.turn.toolActivity.some((item) => item.step === last.step)
        ? last.text
        : undefined;
    if (!toolStep && !session.turn.answerText.trim() && narration)
      emit({ type: "revision", text: narration });

    const asked = await ask(done);
    const sent = sending.splice(0).map(({ id, callId, tool }) => ({
      id,
      tool,
      ok: done.messages.some(
        (message) =>
          message.role === "tool" &&
          message.content.some(
            (part) =>
              part.type === "tool-result" &&
              part.toolCallId === callId &&
              part.output.type === "json" &&
              !(isRecord(part.output.value) && "error" in part.output.value),
          ),
      ),
    }));
    if (sent.length)
      emit({
        type: "approval",
        pending: 0,
        effects: sent.flatMap(
          ({ id, tool, ok }) =>
            effectOf({
              id,
              tool,
              state: ok ? "succeeded" : "failed",
              approved: true,
              summary: "",
            }) ?? [],
        ),
      });
    const { figureEvidence, shownUrls = [], ...state } = done.state;
    const body: StepBody = {
      messages: withoutPictures(asked.messages),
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
      ...(session.turn.visuals?.length ? [session.turn.visuals.map(({ id }) => id)] : []),
      ...(session.turn.cells?.length ? [cellsKey(session.turn)] : []),
    ]);
    const bodies = encodeStep(body);
    const next: TurnWork = {
      ...work,
      next: toolStep || !session.turn.answerText.trim() ? "segment" : "publish",
      setup,
      usage: { ...usage },
      effort,
      calls: { ...calls },
      longWork: { ...longWork },
      batch: asked.batch,
      consumedInbox: session.heard,
      steerSteps: { ...steerSteps },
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
          ...asked.contracts,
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
        ...(session.turn.visuals?.length ? { visuals: session.turn.visuals } : {}),
        ...cellState(session.turn),
        state,
        model: done.model,
        provider: done.provider,
        ...(deferred.length
          ? { deferred: inCallOrder(deferred, done.messages, extraTools) }
          : {}),
        ...(asked.pending ? { pending: asked.pending } : {}),
        // The statement that saves this sets the number its events reached.
        throughSeq: 0,
      },
    };
    const versions = await saveWork(input, next, bodies, {
      files,
      images,
      visuals,
      actions: asked.actions,
      sent,
    });
    // Only the save says which version each became.
    for (const file of versions) emit({ type: "file", file });
    session.work = next;
    session.inFlight = null;
    messages = mergeAgentMessages(messages, body.messages);
    session.saved = {
      messages,
      evidence: figureEvidence,
      shownUrls,
    };
    read = figureEvidence.length;
    shown = shownUrls.length;
    step += 1;
    files = [];
    room.taken -= unsavedFiles;
    unsavedFiles = 0;
    images = [];
    visuals = [];
    visualsTaken = 0;
    imageLinks = "";
    stepHasText = false;
    deferred = [];
    askingPython = [];
    claimed = new Set();
    questions = [];
    planSaved = false;
    raised = null;
  };

  /** What the prompt gains before a step: first the owner's words, then the application's notes. */
  const inject = async (): Promise<ModelMessage[]> => {
    const added =
      session.inbox > session.heard
        ? await readAdded(lease.id, session.heard)
        : [];
    for (const { seq, text, refs } of added) {
      session.heard = seq;
      steerSteps[seq] = step;
      emit({ type: "steer", id: String(seq), text, state: "applied", step, ...(refs.length ? { refs } : {}) });
    }
    if (added.some(({ refs }) => refs.length)) adopt(await recordForTurn(lease));
    const own = session.notes.splice(0);
    return [
      ...added.map((item) => addedMessage(item, { python: Boolean(setup.python) })),
      ...own.map((content): ModelMessage => ({ role: "user", content })),
      ...notes(),
    ];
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
    ? [
        {
          role: "assistant",
          content: "",
          agentMessages: messages,
          pausedForTime: true,
          ...(sending.length
            ? {
                approvalResponses: sending.map(({ approvalId }) => ({
                  approvalId,
                  approved: true,
                })),
              }
            : {}),
        },
      ]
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
      // Puts contract changes on the menu. They are only ever made from a saved approval.
      approvalSecret: setup.approvals ? chatToolApprovalSecret() : null,
      signal,
      onTiming: input.onTiming,
      // Two files a reply for create_file, whatever else was shared.
      previousDownloadCount: setup.files
        ? session.turn.toolActivity.filter(({ tool, status }) => tool === "create_file" && status === "complete").length
        : session.turn.files.length,
      ...(documentAccess ? { documentAccess } : {}),
      plan: {
        threadId: lease.threadId,
        plan: setup.plan,
        onPlan: (plan) => {
          planSaved = true;
          emit({ type: "plan", plan });
        },
      },
    }),
    {
      turn: { id: lease.id, segment: lease.segment },
      // The instructions hold the time, so it stays that of the start for the whole turn.
      now: () => new Date(session.turn.startedAt),
      deadlineAt: clock.hardAt,
      maxSteps: final ? 1 : TURN_LIMITS.steps - step,
      // Asked before every step, so a change counts from the next one. The prompt, the menu and the
      // messages before it stay as they are.
      reasoningEffort: () => effort.level,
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
        // Of this segment, less the downloads it has made meanwhile.
        get urlReads() {
          return pageReads - ((usage.downloads ?? 0) - downloadsBefore);
        },
        httpFetches: TURN_LIMITS.httpFetches - usage.httpFetches,
        images: TURN_LIMITS.images - usage.images,
        onUse: (call) => {
          const kind = (
            {
              search: "searches",
              url_read: "pageReads",
              http_fetch: "httpFetches",
              image: "images",
            } as const
          )[call];
          usage[kind] += 1;
          const used = session.work.usage;
          spend({ usage: { ...used, [kind]: used[kind] + 1 } });
        },
      },
      injectMessages: inject,
      pauseWhen: () =>
        final
          ? undefined
          : session.work.checkpoint?.pending
            ? "owner"
            : pauseReason(session.work, clock, Date.now(), input.detached),
      onStepEnd,
      outboundPolicy: turnOutboundPolicy({
        privateThread: setup.privateThread,
        mayDispatch: () => !signal.aborted,
        onRefused: ({ tool, text }, reason) =>
          refused.set(requestKey(tool, shownInput(tool, text)), reason),
        canAsk,
        redirected: session.redirected,
        approved: new Set(sending.map(({ key }) => key)),
        ...(mayStart ? { mayStart } : {}),
      }),
      guardExtension: guardTools({
        mayDispatch: input.mayDispatch,
        calls,
        ...(mayStart
          ? {
              mayStart: (name: string) => {
                // Handing over what was made is not more work.
                // The policy for outside requests counts a download itself.
                if (name === "share_files" || isOutboundTool(name)) return null;
                if (name !== "create_file" && !extraTools.some((item) => item.name === name))
                  return null;
                return mayStart();
              },
            }
          : {}),
      }),
      onFile: (file) => files.push(file),
      extensions: [
        withGuard(
          askOwnerExtension({
            onQuestion: (callId, question) => {
              questions.push({ callId, question });
            },
          }),
          (tools) => {
            guard = tools.egressGuard;
            ({ onContractEvidence, sources } = tools);
            protect([...session.protected.values()]);
          },
        ),
        effortExtension({
          effort: () => (raised ? null : effort),
          fixed: input.levelFixed,
          auto: setup.effortAuto !== false,
          onChange: (next, change) => {
            effort = next;
            raised = change;
          },
        }),
        ...(setup.visuals
          ? [
              visualExtension({
                // Counted before anything is awaited: a step can make several at once.
                mayAdd: () => {
                  visualsTaken += 1;
                  return visualMayAdd(lease, (session.turn.visuals?.length ?? 0) + visualsTaken, visualsTaken);
                },
                onVisual: (visual) => visuals.push(visual),
                read: async (ref) => {
                  // It may quote what the chat had read when it was made.
                  adopt(await recordForTurn(lease));
                  const page = await visualPage(lease, ref);
                  if (!(await isLeaseCurrent(lease))) throw new TurnFencedError();
                  if (page) for (const text of [page.title, page.description, page.html]) guard?.addContractText(text);
                  return page;
                },
              }),
            ]
          : []),
        ...(extraTools.length
          ? [
              deferrableExtension(
                extraTools,
                (call) => {
                  deferred.push(call);
                },
                canAsk
                  ? (call) => {
                      askingPython.push(call);
                    }
                  : undefined,
              ),
            ]
          : []),
        ...(setup.python
          ? [
              withGuard(
                workspaceExtension({
                  lease,
                  // Files and pictures may quote what the workspace has seen, as a cell may.
                  recordForTurn: async () => {
                    const contracts = await recordForTurn(lease);
                    rememberContracts(session, contracts);
                    protect(contracts);
                  },
                  images: takesPictures(setup.primaryModel, setup.imageInput),
                  takeView: () => {
                    const seen = usage.viewedImages ?? 0;
                    if (seen >= CELLS.viewedImages) return false;
                    usage.viewedImages = seen + 1;
                    spend({
                      usage: {
                        ...session.work.usage,
                        viewedImages: (session.work.usage.viewedImages ?? 0) + 1,
                      },
                    });
                    return true;
                  },
                }),
                (tools) => {
                  for (const text of seeds?.texts ?? []) tools.egressGuard.addContractText(text);
                  for (const phrase of seeds?.phrases ?? []) tools.egressGuard.addPrivatePhrase(phrase);
                },
              ),
            ]
          : []),
      ],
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
        // A tool may be at work now, and only a finished step keeps its result.
        answering = false;
        input.onSteerable(false);
        // The divider says it, with its reason. A wish that changed nothing is not news.
        if (chunk.activity.tool === "set_effort") break;
        emit({
          type: "tool",
          activity: {
            ...chunk.activity,
            step,
            ...(chunk.activity.status === "error" ? refusalOf(chunk.activity) : {}),
            query: clip(chunk.activity.query, MAX_ACTIVITY_QUERY),
            // It has not run yet, whatever its placeholder says.
            ...([...deferred, ...askingPython, ...questions.filter((item) => item.question.blocking)].some(
              ({ callId }) => callId === chunk.activity.id,
            )
              ? { status: "running" as const }
              : {}),
          },
        });
        break;
      case "step":
        break;
      case "approval":
        // onStepEnd reads the requests from the finished step, where they are signed.
        break;
      case "done":
        if (chunk.reply.pendingApprovals?.length)
          return { type: "paused", reason: "owner" };
        return chunk.reply.paused
          ? { type: "paused", reason: chunk.reply.pauseReason ?? "host_deadline" }
          : { type: "answer" };
      default:
        // Repairs and tool events are not part of a turn.
        throw new Error(`Unexpected ${chunk.type} in a unified turn`);
    }
  }
  throw new Error("The turn's model call ended without a result");
}
