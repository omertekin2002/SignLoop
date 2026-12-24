import { apiClient, getApiErrorMessage } from "@/lib/api-client";

// Shared shapes + error helper for the /api/settings endpoint, used by both the settings page
// and the dashboard (previously duplicated verbatim in each).

export type SettingsResponse = {
  primaryModel: string | null;
  personality: string;
  availablePrimaryModels: string[];
  /** OpenRouter models the user may pin even while primary models are available. */
  availableFallbackModels?: string[];
  availablePersonalities: string[];
  /** Present for accounts whose saved chats run as unified turns. */
  chat?: { followUp: "steer" | "queue"; longWorkAsk: boolean; effortAuto: boolean;
    /** Present where replies can run Python. */
    codeExecution?: "auto" | "ask" | "off";
    /** Present where SignLoop can send notifications: whether they may name the chat. */
    notifyTitles?: boolean };
};

export function getModelSelection(
  selectedModel: string,
  savedModel: string | null | undefined,
  availableModels: readonly string[],
): { model: string; hasChanges: boolean } {
  const model = availableModels.includes(selectedModel)
    ? selectedModel
    : savedModel && availableModels.includes(savedModel)
      ? savedModel
      : "";
  return { model, hasChanges: Boolean(model && model !== savedModel) };
}

export async function fetchSettings(options?: {
  refreshModels?: boolean;
  signal?: AbortSignal;
}): Promise<SettingsResponse> {
  const suffix = options?.refreshModels ? "?refreshModels=1" : "";
  const response = await apiClient.get<SettingsResponse>(`/settings${suffix}`, {
    signal: options?.signal,
  });
  return response.data;
}

export function getSettingsErrorMessage(error: unknown): string {
  return getApiErrorMessage(error, "Failed to save settings");
}
