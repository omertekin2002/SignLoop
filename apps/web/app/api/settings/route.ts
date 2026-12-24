import { NextResponse, after } from "next/server";
import { parseJsonBody, requireUserId } from "@/lib/api-auth";
import {
  getModelAvailabilitySnapshot,
  resolveAvailablePrimaryModel,
  SELECTABLE_FALLBACK_MODELS,
  type PrimaryModel,
} from "@/lib/model-settings";
import {
  DEFAULT_PERSONALITY_MODE,
  PERSONALITY_OPTIONS,
  type PersonalityMode,
  isAllowedPersonalityMode,
} from "@/lib/personality-settings";
import { turnPushEnabled, turnPythonEnabled, turnsEnabled } from "@/lib/chat-runs/policy";
import { configuredVapidKeys } from "@/lib/push";
import { getUserSettingsByUserId, upsertUserSettings } from "@/lib/server-db";

export async function GET(req: Request) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;

  // The DB read and the (cached) model-availability lookup are independent — run them concurrently.
  // An ordinary read may answer from the last successful model list while a refresh runs after the
  // response (after() keeps it alive); ?refreshModels=1 still waits for a fresh list.
  const forceRefresh = new URL(req.url).searchParams.get("refreshModels") === "1";
  const [settings, snapshot] = await Promise.all([
    getUserSettingsByUserId(userId),
    getModelAvailabilitySnapshot(
      forceRefresh
        ? { forceRefresh: true }
        : { forceRefresh: false, deferRefresh: (refresh) => after(refresh) },
    ),
  ]);
  const availablePrimaryModels = snapshot.availablePrimaryModels;

  // Only present the saved model as active when it is still available. Otherwise move the UI to
  // the provider's first current model; an empty list still resolves to the OpenRouter fallback.
  const resolvedPrimaryModel = resolveAvailablePrimaryModel(
    settings?.primaryModel,
    availablePrimaryModels,
  );

  return NextResponse.json({
    primaryModel: resolvedPrimaryModel,
    personality:
      settings?.personality && isAllowedPersonalityMode(settings.personality)
        ? settings.personality
        : DEFAULT_PERSONALITY_MODE,
    availablePrimaryModels,
    availableFallbackModels: SELECTABLE_FALLBACK_MODELS,
    availablePersonalities: PERSONALITY_OPTIONS,
    // Only unified turns read these, so nobody else is shown a setting without effect.
    ...(turnsEnabled(userId)
      ? {
          chat: {
            followUp: settings?.followUp ?? "steer",
            longWorkAsk: settings?.longWorkAsk ?? false,
            effortAuto: settings?.effortAuto ?? true,
            ...(turnPythonEnabled(userId)
              ? { codeExecution: settings?.codeExecution ?? "auto" }
              : {}),
            // A browser itself turns notifications on (app/api/chat/push). Not offered without a key.
            ...(turnPushEnabled(userId) && configuredVapidKeys()
              ? { notifyTitles: settings?.notifyTitles ?? false }
              : {}),
          },
        }
      : {}),
  });
}

export async function PUT(req: Request) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;

  const body = await parseJsonBody<{
    primaryModel?: string;
    personality?: string;
    followUp?: unknown;
    longWorkAsk?: unknown;
    effortAuto?: unknown;
    codeExecution?: unknown;
    notifyTitles?: unknown;
  }>(req);
  if (!body) {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const modelInput =
    typeof body.primaryModel === "string" ? body.primaryModel.trim() : "";
  const personalityInput =
    typeof body.personality === "string" ? body.personality.trim() : "";

  const { followUp, longWorkAsk, effortAuto, notifyTitles } = body;
  const codeExecution = (["auto", "ask", "off"] as const).find(
    (value) => value === body.codeExecution,
  );
  if (
    (followUp !== undefined && followUp !== "steer" && followUp !== "queue") ||
    (longWorkAsk !== undefined && typeof longWorkAsk !== "boolean") ||
    (effortAuto !== undefined && typeof effortAuto !== "boolean") ||
    (notifyTitles !== undefined && typeof notifyTitles !== "boolean") ||
    (body.codeExecution !== undefined && !codeExecution)
  )
    return NextResponse.json({ error: "Invalid chat setting" }, { status: 400 });

  if (
    !modelInput &&
    !personalityInput &&
    followUp === undefined &&
    longWorkAsk === undefined &&
    effortAuto === undefined &&
    notifyTitles === undefined &&
    codeExecution === undefined
  ) {
    return NextResponse.json({ error: "No setting provided" }, { status: 400 });
  }

  let model: PrimaryModel | null = null;
  if (SELECTABLE_FALLBACK_MODELS.includes(modelInput)) {
    // Pinning OpenRouter needs no primary availability check, so skip the upstream round-trip.
    model = modelInput;
  } else if (modelInput) {
    let { availablePrimaryModels } = await getModelAvailabilitySnapshot();
    if (!availablePrimaryModels.includes(modelInput)) {
      ({ availablePrimaryModels } = await getModelAvailabilitySnapshot({
        forceRefresh: true,
      }));
    }

    if (!availablePrimaryModels.includes(modelInput)) {
      return NextResponse.json(
        {
          error: "Selected primary model is not currently available",
          availablePrimaryModels,
          availableFallbackModels: SELECTABLE_FALLBACK_MODELS,
        },
        { status: 409 },
      );
    }

    model = modelInput;
  }

  let personality: PersonalityMode | null = null;
  if (personalityInput) {
    if (!isAllowedPersonalityMode(personalityInput)) {
      return NextResponse.json(
        {
          error: "Invalid personality",
          availablePersonalities: PERSONALITY_OPTIONS,
        },
        { status: 400 },
      );
    }
    personality = personalityInput;
  }

  const saved = await upsertUserSettings({
    userId,
    ...(model ? { primaryModel: model } : {}),
    ...(personality ? { personality } : {}),
    ...(followUp === undefined ? {} : { followUp }),
    ...(longWorkAsk === undefined ? {} : { longWorkAsk }),
    ...(effortAuto === undefined ? {} : { effortAuto }),
    ...(notifyTitles === undefined ? {} : { notifyTitles }),
    ...(codeExecution === undefined ? {} : { codeExecution }),
  });

  return NextResponse.json({
    primaryModel: saved.primaryModel,
    personality: saved.personality ?? DEFAULT_PERSONALITY_MODE,
    ...(followUp === undefined ? {} : { followUp: saved.followUp }),
    ...(longWorkAsk === undefined ? {} : { longWorkAsk: saved.longWorkAsk }),
    ...(effortAuto === undefined ? {} : { effortAuto: saved.effortAuto }),
    ...(notifyTitles === undefined ? {} : { notifyTitles: saved.notifyTitles }),
    ...(codeExecution === undefined ? {} : { codeExecution: saved.codeExecution }),
    updatedAt: saved.updatedAt,
  });
}
