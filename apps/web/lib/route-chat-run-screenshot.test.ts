import { createHash } from "node:crypto";
import { screenshotPng as png } from "./chat-runs/browser/fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";

const { auth, getChatRunScreenshotForUser } = vi.hoisted(() => ({
  auth: vi.fn(),
  getChatRunScreenshotForUser: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth }));
// The real digest and bounds check runs; only the owner-scoped read is stubbed.
vi.mock("@/lib/server-db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-db")>()),
  getChatRunScreenshotForUser,
}));
import { GET } from "@/app/api/chat/runs/[id]/sources/[sourceId]/screenshot/route";

const runId = "2F6C8A1E-5B3D-4C7E-9A2F-1D4B6E8C0A35";
const sourceId = "7B0D5C1E-2A43-4F6B-9A1C-3D8E5F6A7B8C";

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const stored = (data: Buffer, digest = sha(data)) => ({ data, digest });
const get = (id = runId, source = sourceId) =>
  GET(
    new Request(
      `http://localhost/api/chat/runs/${id}/sources/${source}/screenshot`,
    ),
    {
      params: Promise.resolve({ id, sourceId: source }),
    },
  );

afterEach(() => {
  vi.resetAllMocks();
});

describe("GET /api/chat/runs/[id]/sources/[sourceId]/screenshot", () => {
  it("requires a signed-in owner before reading anything", async () => {
    auth.mockResolvedValue({ userId: null });
    expect((await get()).status).toBe(401);
    expect(getChatRunScreenshotForUser).not.toHaveBeenCalled();
  });

  it.each([
    ["task", "not-a-task", sourceId],
    ["source", runId, "../screenshot"],
  ])(
    "answers a malformed %s id with 404 without a read",
    async (_, id, source) => {
      auth.mockResolvedValue({ userId: "owner" });
      const response = await get(id, source);
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-store, no-transform",
      );
      expect(getChatRunScreenshotForUser).not.toHaveBeenCalled();
    },
  );

  it("downloads the owner's PNG as a private, unsniffed attachment", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    const bytes = png(960, 640, "Annual billing");
    getChatRunScreenshotForUser.mockResolvedValue(stored(bytes));

    const response = await get();

    expect(response.status).toBe(200);
    expect(getChatRunScreenshotForUser).toHaveBeenCalledWith(
      "owner",
      runId.toLowerCase(),
      sourceId.toLowerCase(),
    );
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/png",
      "cache-control": "private, no-store, no-transform",
      "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename="screenshot-${sourceId.toLowerCase()}.png"`,
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
    });
  });

  it("answers 404 for another owner's, a passage-only or a missing source", async () => {
    auth.mockResolvedValue({ userId: "intruder" });
    getChatRunScreenshotForUser.mockResolvedValue(null);
    const response = await get();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Screenshot not found." });
    expect(getChatRunScreenshotForUser).toHaveBeenCalledWith(
      "intruder",
      runId.toLowerCase(),
      sourceId.toLowerCase(),
    );
  });

  it.each([
    [
      "bytes that no longer match their digest",
      () => stored(png(4, 4), sha(png(4, 5))),
    ],
    [
      "a malformed digest",
      () => stored(png(4, 4), sha(png(4, 4)).toUpperCase()),
    ],
    [
      "bytes that are not a PNG",
      () => stored(Buffer.from("<script>alert(1)</script>".repeat(4))),
    ],
    ["a PNG wider than 960 pixels", () => stored(png(961, 1))],
    ["a PNG taller than 640 pixels", () => stored(png(1, 641))],
    ["a PNG over 512 KiB", () => stored(png(1, 1, "x".repeat(512 * 1024)))],
    ["a truncated PNG", () => stored(png(4, 4).subarray(0, 24))],
  ])("refuses %s", async (_, row) => {
    auth.mockResolvedValue({ userId: "owner" });
    getChatRunScreenshotForUser.mockResolvedValue(row());
    const response = await get();
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).not.toBe("image/png");
  });

  it("reports a failed read without its detail", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    getChatRunScreenshotForUser.mockRejectedValue(
      new Error("connection to db-secret-host refused"),
    );
    const response = await get();
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain(
      "db-secret-host",
    );
  });
});
