import {
  getModelAvailabilitySnapshot,
  resolveAvailablePrimaryModel,
} from "@/lib/model-settings";
import {
  DEFAULT_PERSONALITY_MODE,
  isAllowedPersonalityMode,
} from "@/lib/personality-settings";
import { getUserSettingsByUserId, type UserSettingsRecord } from "@/lib/server-db";
import type { TurnSettings } from "./context";

export type ModelSnapshot = Awaited<
  ReturnType<typeof getModelAvailabilitySnapshot>
>;

export function turnSettings(
  settings: UserSettingsRecord | null,
  snapshot: ModelSnapshot,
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
    longWorkAsk: settings?.longWorkAsk === true,
    effortAuto: settings?.effortAuto !== false,
    codeExecution: settings?.codeExecution ?? "auto",
  };
}

/** `deferRefresh` lets a request answer from a slightly old model list and refresh it afterwards. */
export async function readTurnSettings(
  userId: string,
  deferRefresh?: (refresh: Promise<void>) => void,
): Promise<TurnSettings> {
  const [settings, snapshot] = await Promise.all([
    getUserSettingsByUserId(userId),
    getModelAvailabilitySnapshot(deferRefresh ? { deferRefresh } : undefined),
  ]);
  return turnSettings(settings, snapshot);
}
