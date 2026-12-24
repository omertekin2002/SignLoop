import { after } from "next/server";
import type { output } from "zod";
import { toPublicChatMessage } from "@/lib/chat-public-message";
import { privateHeaders } from "@/lib/chat-runs/http";
import { generateChatTitle } from "@/lib/chat-title";
import type { GenerationTimings } from "@/lib/generation-timings";
import {
  getModelAvailabilitySnapshot,
  resolveAvailablePrimaryModel,
} from "@/lib/model-settings";
import {
  DEFAULT_PERSONALITY_MODE,
  isAllowedPersonalityMode,
} from "@/lib/personality-settings";
import {
  getUserSettingsByUserId,
  updateChatThreadTitleForUser,
  type UserSettingsRecord,
} from "@/lib/server-db";
import { acceptTurn, type AcceptedTurn, type TurnSubmission } from "./accept";
import { loadSteps } from "./bodies";
import {
  continueTurn,
  keepWorking,
  stopTurn,
  type turnCommandSchema,
} from "./commands";
import { loadTurnContext, type TurnSettings } from "./context";
import { turnFromCheckpoint } from "./fold";
import { runInlineTurn } from "./host-inline";
import {
  endedTurnResponse,
  liveTurnResponse,
  streamTurn,
  turnFailure,
} from "./http";
import { pruneTurnEvents } from "./settle";
import { loadEnd, loadLiveTurn } from "./store";
import { TurnError, newTurnWork, type TurnOwner } from "./types";

// The requests that work on a turn: a new message, "Continue" and "Keep working" run it in their
// own response; Stop only ends it.

type Snapshot = Awaited<ReturnType<typeof getModelAvailabilitySnapshot>>;

function turnSettings(
  settings: UserSettingsRecord | null,
  snapshot: Snapshot,
): TurnSettings {
  const primaryModel =
    resolveAvailablePrimaryModel(
      settings?.primaryModel,
      snapshot.availablePrimaryModels,
    ) ?? null;
  return {
    personality:
      settings?.personality && isAllowedPersonalityMode(settings.personality)
        ? settings.personality
        : DEFAULT_PERSONALITY_MODE,
    primaryModel,
    imageInput: Boolean(
      primaryModel && snapshot.availableImageInputModels?.includes(primaryModel),
    ),
    images: snapshot.imageGenerationAvailable,
  };
}

async function readSettings(userId: string): Promise<TurnSettings> {
  const [settings, snapshot] = await Promise.all([
    getUserSettingsByUserId(userId),
    getModelAvailabilitySnapshot({ deferRefresh: (refresh) => after(refresh) }),
  ]);
  return turnSettings(settings, snapshot);
}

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
    async (send) => {
      const { timings } = scope;
      try {
        const outcome = await runInlineTurn({
          session: {
            lease,
            work: {
              ...newTurnWork(),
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
          },
          request: input,
          loadContext: async () =>
            loadTurnContext(
              owner,
              { userMessageId: userMessage.id, input },
              { settings: await settings },
            ),
          send,
          startedAt: scope.startedAt,
          onTiming: timings?.mark ?? (() => {}),
        });
        if (timings) timings.outcome = outcome === "lost" ? "error" : "success";
      } finally {
        timings?.finish(false);
      }
      await prune(lease.userId);
    },
  );
  // The function must outlive a reader who leaves, until the turn has ended or is parked.
  after(() => Promise.all([settled, naming]));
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
    snapshot: Promise<Snapshot>;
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

async function resume(
  userId: string,
  id: string,
  commandId: string,
  scope: RequestScope,
): Promise<Response> {
  const claimed = await continueTurn(userId, id, commandId);
  if (claimed.kind === "running") {
    const end = await loadEnd(userId, id);
    const live = end ? null : await loadLiveTurn(userId, id);
    if (!end && !live) throw new TurnError("gone");
    return Response.json(
      { ok: true, seq: end?.seq ?? live!.lastSeq, status: end?.status ?? live!.status },
      { headers: privateHeaders },
    );
  }
  const { lease, row, work } = claimed;
  const owner = { userId, threadId: lease.threadId };
  // Claiming wrote a rewind, a host and a status event.
  const turn = {
    ...turnFromCheckpoint({
      ...row,
      status: "working",
      leaseLive: true,
      segment: lease.segment,
      checkpoint: work.checkpoint,
    }),
    lastSeq: row.lastSeq + 3,
  };
  const { response, settled } = streamTurn(
    {
      type: "turn",
      run: { id, threadId: lease.threadId, turnId: lease.turnId },
      seq: turn.lastSeq,
      liveTurn: turn,
    },
    undefined,
    async (send) => {
      await runInlineTurn({
        session: {
          lease,
          work,
          turn,
          saved: await loadSteps(id, work.checkpoint?.steps ?? []),
        },
        request: row.input,
        loadContext: async () =>
          loadTurnContext(
            owner,
            row,
            work.setup
              ? { setup: work.setup }
              : { settings: await readSettings(userId) },
          ),
        send,
        startedAt: scope.startedAt,
        onTiming: () => {},
      });
      await prune(userId);
    },
  );
  after(() => settled);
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
        return Response.json({ ok: true, ...receipt }, { headers: privateHeaders });
      }
      case "continue_inline":
        return await resume(userId, id, commandId, scope);
      case "keep_working": {
        const accepted = await keepWorking(userId, id, commandId);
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
