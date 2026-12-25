"use client";

import { PageNav } from "@/components/page-nav";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import {
  Boxes,
  Gauge,
  Loader2,
  LogOut,
  MessageSquareText,
  Monitor,
  Moon,
  Palette,
  Sun,
} from "lucide-react";
import { apiClient, getApiErrorMessage } from "@/lib/api-client";
import {
  fetchSettings,
  getModelSelection,
  getSettingsErrorMessage,
} from "@/lib/settings";
import { DEFAULT_PERSONALITY_MODE } from "@/lib/personality-settings";
import { describeUsage, usageMeterTone, useUsage } from "@/lib/usage-client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useTheme } from "next-themes";
import { toast } from "sonner";
import { useIsClient } from "@/components/theme-toggle";
import { DeleteAccountCard } from "@/components/delete-account-card";
import { ChatPreferencesCard } from "@/components/chat-preferences-card";
import { useSignOut } from "@/components/use-sign-out";
import { ExportDataCard } from "@/components/export-data-card";
import { CalendarConnectionCard } from "@/components/calendar-connection";

const PERSONALITY_LABELS: Record<string, string> = {
  "bare-llm": "Bare LLM",
  "signloop-assistant": "SignLoop Assistant",
};

// The meter changes tone at 20% remaining and again at zero.
const USAGE_METER_FILL = {
  normal: "bg-foreground/60",
  low: "bg-highlight",
  empty: "bg-destructive",
} as const;

const SERVICE_NOTES = {
  busy: "SignLoop is busy right now, so new requests may need to wait a moment.",
  exhausted:
    "SignLoop has reached its daily request limit. Requests resume after midnight UTC.",
} as const;

export default function SettingsPage() {
  const { user, loading } = useAuth();
  const signOut = useSignOut();
  const isLoaded = !loading;
  const isSignedIn = !!user;
  const queryClient = useQueryClient();
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [selectedPersonality, setSelectedPersonality] = useState<string>("");
  const [modelSelectOpen, setModelSelectOpen] = useState(false);
  const { theme, setTheme } = useTheme();
  const isClient = useIsClient();

  const { data, isLoading, isFetching, isLoadingError, error, refetch } =
    useQuery({
      queryKey: ["settings"],
      queryFn: ({ signal }) => fetchSettings({ signal }),
      enabled: isLoaded && isSignedIn,
      staleTime: 60_000,
    });
  const usageQuery = useUsage(isLoaded && isSignedIn);
  const usage = usageQuery.data?.account;
  const usedRequests = usage ? Math.min(usage.used, usage.limit) : 0;
  const service = usageQuery.data?.service;
  const serviceNote =
    service && service !== "ok" ? SERVICE_NOTES[service] : null;

  const handleModelSelectOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setModelSelectOpen(false);
      return;
    }
    if (isFetching) return;

    void refetch().then((result) => {
      if (result.isSuccess) {
        setModelSelectOpen(true);
        return;
      }

      toast.error(getApiErrorMessage(result.error, "Failed to refresh models"));
    });
  };

  const fallbackModels = useMemo(
    () => data?.availableFallbackModels ?? [],
    [data?.availableFallbackModels],
  );
  const availableModels = useMemo(
    () => [...(data?.availablePrimaryModels ?? []), ...fallbackModels],
    [data?.availablePrimaryModels, fallbackModels],
  );
  const availablePersonalities = useMemo(
    () => data?.availablePersonalities ?? [],
    [data?.availablePersonalities],
  );
  const { model: effectiveModel, hasChanges: hasModelChanges } =
    getModelSelection(selectedModel, data?.primaryModel, availableModels);
  const effectivePersonality = useMemo(() => {
    if (selectedPersonality) return selectedPersonality;
    if (data?.personality) return data.personality;
    return DEFAULT_PERSONALITY_MODE;
  }, [data?.personality, selectedPersonality]);

  // No state-sync effects here: selectedModel/selectedPersonality stay "" until the user picks,
  // and the effective* memos above fall back to the fetched values — pre-seeding the state with
  // the same fallback was redundant and pinned the display to a stale value across refetches.
  const saveModelMutation = useMutation({
    mutationFn: async (primaryModel: string) => {
      const response = await apiClient.put<{
        primaryModel: string;
        updatedAt: string;
      }>("/settings", {
        primaryModel,
      });
      return response.data;
    },
    onSuccess: (payload) => {
      toast.success(`Primary model saved: ${payload.primaryModel}`);
      queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (error: unknown) => {
      toast.error(getSettingsErrorMessage(error));
    },
  });

  const savePersonalityMutation = useMutation({
    mutationFn: async (personality: string) => {
      const response = await apiClient.put<{
        personality: string;
        updatedAt: string;
      }>("/settings", {
        personality,
      });
      return response.data;
    },
    onSuccess: (payload) => {
      toast.success(`Personality saved: ${payload.personality}`);
      queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (error: unknown) => {
      toast.error(getSettingsErrorMessage(error));
    },
  });

  const initialPersonality = data?.personality ?? DEFAULT_PERSONALITY_MODE;
  const hasPersonalityChanges = Boolean(
    effectivePersonality && effectivePersonality !== initialPersonality,
  );

  return (
    <div className="app-page">
      <header className="app-header">
        <div className="mx-auto max-w-5xl px-4 sm:px-6 lg:px-8">
          <PageNav />
        </div>
        <div className="mx-auto flex max-w-5xl items-end justify-between gap-4 px-4 pb-6 sm:px-6 lg:px-8">
          <div className="space-y-3">
            <p className="app-eyebrow">Workspace</p>
            <h1 className="app-title">Settings</h1>
          </div>
          <div className="flex items-center gap-4">
            <span className="hidden text-sm text-muted-foreground sm:block">
              {user?.firstName?.trim()}
            </span>
            <Button
              variant="outline"
              onClick={() => void signOut()}
            >
              <LogOut aria-hidden /> Sign out
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-6 px-4 pb-16 pt-2 sm:px-6 lg:px-8">
        <div className="settings-group">
          {isLoadingError ? (
            <Card role="alert" className="settings-row">
              <CardHeader>
                <CardTitle as="h2">Unable to load settings</CardTitle>
                <CardDescription>
                  {getApiErrorMessage(
                    error,
                    "Check your connection and try again.",
                  )}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Button
                  variant="outline"
                  disabled={isFetching}
                  onClick={() => void refetch()}
                >
                  {isFetching ? "Loading…" : "Try again"}
                </Button>
              </CardContent>
            </Card>
          ) : (
            <>
              <Card className="settings-row">
                <CardHeader>
                  <CardTitle as="h2">
                    <Boxes aria-hidden /> Analysis model
                  </CardTitle>
                  <CardDescription>
                    Used for reviews and chat. If the chosen model fails,
                    SignLoop tries its other configured providers, ending with
                    OpenRouter. You can also choose an OpenRouter model
                    directly.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  {isLoading ? (
                    <div className="text-sm text-muted-foreground">
                      Loading settings...
                    </div>
                  ) : availableModels.length === 0 ? (
                    <div className="grid min-w-0 gap-2">
                      <label className="sr-only" htmlFor="primary-model">
                        Primary model
                      </label>
                      <Select value="openrouter" disabled>
                        <SelectTrigger id="primary-model">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="openrouter">OpenRouter</SelectItem>
                        </SelectContent>
                      </Select>
                      <Button
                        variant="outline"
                        disabled={isFetching}
                        onClick={() => void refetch()}
                      >
                        {isFetching ? "Loading…" : "Reload model options"}
                      </Button>
                    </div>
                  ) : (
                    <>
                      <div className="grid min-w-0 gap-2">
                        <label className="sr-only" htmlFor="primary-model">
                          Primary model
                        </label>
                        <Select
                          value={effectiveModel}
                          open={modelSelectOpen}
                          onOpenChange={handleModelSelectOpenChange}
                          onValueChange={setSelectedModel}
                          disabled={isFetching || saveModelMutation.isPending}
                        >
                          <SelectTrigger id="primary-model">
                            <SelectValue placeholder="Automatic fallback" />
                          </SelectTrigger>
                          <SelectContent>
                            {availableModels.map((model) => (
                              <SelectItem key={model} value={model}>
                                {fallbackModels.includes(model)
                                  ? `${model} (OpenRouter)`
                                  : model}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {isFetching ? (
                          <p
                            className="text-xs text-muted-foreground"
                            aria-live="polite"
                          >
                            Refreshing available models...
                          </p>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          disabled={
                            !hasModelChanges || saveModelMutation.isPending
                          }
                          onClick={() => {
                            if (!effectiveModel) return;
                            saveModelMutation.mutate(effectiveModel);
                          }}
                        >
                          {saveModelMutation.isPending ? (
                            <>
                              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                              Saving...
                            </>
                          ) : (
                            "Save model"
                          )}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={
                            !hasModelChanges || saveModelMutation.isPending
                          }
                          onClick={() => setSelectedModel("")}
                        >
                          Reset
                        </Button>
                      </div>
                    </>
                  )}
                </CardContent>
              </Card>

              <Card className="settings-row">
                <CardHeader>
                  <CardTitle as="h2">
                    <Gauge aria-hidden />
                    Usage
                  </CardTitle>
                  <CardDescription>
                    Reviews and chat share your hourly allowance.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {usage ? (
                    <>
                      <p className="text-sm text-foreground">
                        {describeUsage(usage)}
                      </p>
                      <div
                        role="meter"
                        aria-label="Requests used this hour"
                        aria-valuemin={0}
                        aria-valuemax={usage.limit}
                        aria-valuenow={usedRequests}
                        aria-valuetext={`${usedRequests} of ${usage.limit} requests used`}
                        className="h-1.5 w-full overflow-hidden rounded-sm bg-secondary"
                      >
                        <div
                          className={cn(
                            "h-full rounded-sm",
                            USAGE_METER_FILL[usageMeterTone(usage)],
                          )}
                          style={{
                            width: `${(usedRequests / usage.limit) * 100}%`,
                          }}
                        />
                      </div>
                      {serviceNote ? (
                        <p className="text-caption text-muted-foreground">
                          {serviceNote}
                        </p>
                      ) : null}
                    </>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      {usageQuery.isError
                        ? "Usage is unavailable right now."
                        : "Loading usage..."}
                    </p>
                  )}
                </CardContent>
              </Card>

              <Card className="settings-row">
                <CardHeader>
                  <CardTitle as="h2">
                    <MessageSquareText aria-hidden />
                    Personality
                  </CardTitle>
                  <CardDescription>
                    Use SignLoop’s legal assistant or chat directly with the
                    model.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  {isLoading ? (
                    <div className="text-sm text-muted-foreground">
                      Loading settings...
                    </div>
                  ) : availablePersonalities.length === 0 ? (
                    <div className="text-sm text-destructive">
                      No personality options are available.
                    </div>
                  ) : (
                    <>
                      <div className="grid min-w-0 gap-2">
                        <label className="sr-only" htmlFor="personality">
                          Chat personality
                        </label>
                        <Select
                          value={effectivePersonality}
                          onValueChange={setSelectedPersonality}
                        >
                          <SelectTrigger id="personality">
                            <SelectValue placeholder="Select personality" />
                          </SelectTrigger>
                          <SelectContent>
                            {availablePersonalities.map((personalityOption) => (
                              <SelectItem
                                key={personalityOption}
                                value={personalityOption}
                              >
                                {PERSONALITY_LABELS[personalityOption] ??
                                  personalityOption}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          disabled={
                            !hasPersonalityChanges ||
                            savePersonalityMutation.isPending
                          }
                          onClick={() => {
                            if (!effectivePersonality) return;
                            savePersonalityMutation.mutate(
                              effectivePersonality,
                            );
                          }}
                        >
                          {savePersonalityMutation.isPending ? (
                            <>
                              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                              Saving...
                            </>
                          ) : (
                            "Save personality"
                          )}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={
                            !hasPersonalityChanges ||
                            savePersonalityMutation.isPending
                          }
                          onClick={() =>
                            setSelectedPersonality(initialPersonality)
                          }
                        >
                          Reset
                        </Button>
                      </div>
                    </>
                  )}
                </CardContent>
              </Card>

              {data?.chat ? <ChatPreferencesCard chat={data.chat} /> : null}
            </>
          )}

          <Card className="settings-row">
            <CardHeader>
              <CardTitle as="h2">
                <Palette aria-hidden />
                Appearance
              </CardTitle>
              <CardDescription>
                Set a theme or match your device.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid min-w-0 gap-2">
                <label className="sr-only" htmlFor="theme">
                  Theme
                </label>
                <Select
                  value={isClient ? theme : undefined}
                  onValueChange={setTheme}
                  disabled={!isClient}
                >
                  <SelectTrigger id="theme">
                    <SelectValue placeholder="Loading theme..." />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="dark">
                      <span className="flex items-center gap-2">
                        <Moon className="size-4" aria-hidden /> Dark
                      </span>
                    </SelectItem>
                    <SelectItem value="light">
                      <span className="flex items-center gap-2">
                        <Sun className="size-4" aria-hidden /> Light
                      </span>
                    </SelectItem>
                    <SelectItem value="system">
                      <span className="flex items-center gap-2">
                        <Monitor className="size-4" aria-hidden /> System
                      </span>
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </CardContent>
          </Card>
        </div>
        <CalendarConnectionCard enabled={isLoaded && isSignedIn} />
        <div className="settings-group">
          <ExportDataCard />
          <DeleteAccountCard />
        </div>
      </main>
    </div>
  );
}
