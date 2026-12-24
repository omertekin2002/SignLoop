// Import first in a suite that runs turns through the routes: it replaces sign-in, after() and the
// provider chain, and nothing else. Tests only.
import { vi } from "vitest";
import { candidate, scriptedModel, type Script } from "./test-host";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  after: vi.fn(),
  providers: vi.fn(),
  title: vi.fn(),
}));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: mocks.after,
}));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/chat-engine-config", async (original) => ({
  ...(await original<typeof import("../chat-engine-config")>()),
  chatProviderCandidates: mocks.providers,
}));
vi.mock("@/lib/chat-title", () => ({ generateChatTitle: mocks.title }));
vi.mock("@/lib/model-settings", async (original) => ({
  ...(await original<typeof import("../model-settings")>()),
  getModelAvailabilitySnapshot: vi.fn(async () => ({
    availablePrimaryModels: [],
    availableImageInputModels: [],
    imageGenerationAvailable: false,
  })),
}));

export const routeMocks = mocks;
export const signIn = (userId: string | null) => mocks.auth.mockResolvedValue({ userId });
export function useModel(script: Script) {
  const model = scriptedModel(script);
  mocks.providers.mockReturnValue([candidate(model)]);
  return model;
}
/** Run what the routes handed to after(), as the runtime does before it ends the function. */
export async function afterwards() {
  const tasks = mocks.after.mock.calls.splice(0);
  await Promise.all(
    tasks.map(([task]) => (typeof task === "function" ? (task as () => unknown)() : task)),
  );
}
export function resetRoute() {
  mocks.after.mockReset();
  mocks.providers.mockReset();
  mocks.title.mockReset().mockResolvedValue("A better title");
}
