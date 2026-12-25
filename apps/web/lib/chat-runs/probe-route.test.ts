import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/internal/chat-run-probe/route";

const api = vi.hoisted(() => ({
  start: vi.fn(),
  getHookByToken: vi.fn(),
  getRun: vi.fn(),
  resumeHook: vi.fn(),
}));
vi.mock("workflow/api", () => api);

const credential = randomBytes(32).toString("hex");
const digest = createHash("sha256").update(credential).digest("hex");
function request(mode = "quick", bearer = credential) {
  return new Request(
    "https://example.org/api/internal/chat-run-probe?mode=" + mode,
    {
      headers: { Authorization: "Bearer " + bearer },
    },
  );
}

describe("synthetic workflow route", () => {
  beforeEach(() => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("CHAT_WORKFLOW_PROBE_DIGEST", digest);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });
  it.each([GET, POST])(
    "hides the probe without both protections",
    async (handle) => {
      expect((await handle(request("none"))).status).toBe(404);
      expect((await handle(request("quick", "invalid"))).status).toBe(404);
      expect((await handle(request("quick", "a".repeat(64)))).status).toBe(404);
      vi.stubEnv("VERCEL_ENV", "production");
      expect((await handle(request())).status).toBe(404);
      vi.stubEnv("VERCEL_ENV", "preview");
      vi.stubEnv("CHAT_WORKFLOW_PROBE_DIGEST", "");
      expect((await handle(request())).status).toBe(404);
      expect(api.start).not.toHaveBeenCalled();
      expect(api.getHookByToken).not.toHaveBeenCalled();
    },
  );
  it("offers the short restart trial only to a local server", async () => {
    expect((await POST(request("restart-local"))).status).toBe(404);
    expect((await GET(request("restart-local"))).status).toBe(404);
    vi.stubEnv("VERCEL_ENV", "");
    expect((await POST(request("restart-local"))).status).toBe(404);
    expect(api.start).not.toHaveBeenCalled();
    api.start.mockResolvedValue({ runId: "synthetic" });
    const local = new Request(
      "http://127.0.0.1/api/internal/chat-run-probe?mode=restart-local",
      { headers: { Authorization: "Bearer " + credential } },
    );
    expect((await POST(local)).status).toBe(202);
    expect(api.start.mock.calls[0]![1][1]).toBe("restart-local");
  });
  it("starts only the selected fixed trial and looks up its owner on status reads", async () => {
    api.start.mockResolvedValue({ runId: "synthetic" });
    const start = await POST(request("quick&runId=other&prompt=private-data"));
    expect(start.status).toBe(202);
    expect(await start.json()).toEqual({
      runId: "synthetic",
      duplicate: false,
    });
    const token = api.start.mock.calls[0]![2].hook.token;
    expect(api.start.mock.calls[0]![1]).toEqual([token, "quick"]);
    for (const sensitive of ["other", "private-data", credential, digest])
      expect(JSON.stringify(api.start.mock.calls)).not.toContain(sensitive);
    api.getHookByToken.mockResolvedValue({ runId: "synthetic" });
    api.getRun.mockReturnValue({ status: "running", returnValue: "private" });
    const state = await GET(request("quick&runId=other"));
    expect(api.getHookByToken).toHaveBeenCalledWith(token);
    expect(api.getRun).toHaveBeenCalledWith("synthetic");
    expect(await state.json()).toEqual({
      runId: "synthetic",
      status: "running",
    });
    expect(state.headers.get("Cache-Control")).toBe("no-store");
  });
  it("keeps error details private after an uncertain start", async () => {
    api.start.mockRejectedValue(new Error("private-provider-error"));
    api.getHookByToken.mockRejectedValue(new Error("private-token-error"));
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Probe unavailable." });
  });
});
