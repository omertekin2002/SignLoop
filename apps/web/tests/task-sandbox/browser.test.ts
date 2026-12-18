// Explicit opt-in only. All HTTP responses and model decisions are synthetic.
// Both the disposable Chromium processes and the database are real.
import { database, db, setupTaskDatabase } from "@/lib/chat-runs/test-database";
import { expect, it, vi } from "vitest";
import { task } from "@/lib/chat-runs/test-worker";
import { readSources } from "@/lib/chat-runs/artifacts";
import {
  getChatRunScreenshotForUser,
  isVerifiedChatRunScreenshot,
} from "@/lib/server-db";
import {
  PUBLIC_PAGE as url,
  PUBLIC_SCRIPT,
  PUBLIC_HTML,
  PUBLIC_JS,
} from "@/lib/chat-runs/browser/fixtures";
import type { visitPage } from "@/lib/chat-runs/browser/sandbox";

const live = vi.hoisted(() => ({
  removed: 0,
  names: new Set<string>(),
  get: vi.fn(),
}));
vi.mock("@repo/chat-engine/public-http-request", async (original) => ({
  ...(await original<typeof import("@repo/chat-engine/public-http-request")>()),
  requestPublicHttp: live.get,
}));
vi.mock("@/lib/chat-runs/browser/sandbox", async (original) => {
  const adapter =
    await original<typeof import("@/lib/chat-runs/browser/sandbox")>();
  const visit: typeof visitPage = async (name, input, signal) => {
    if (
      live.names.size >= 2 ||
      live.removed !== live.names.size ||
      live.names.has(name)
    )
      throw Error("Browser trial launch limit reached");
    live.names.add(name);
    const result = await adapter.visitPage(name, input, signal);
    if (result.removed) live.removed++;
    return result;
  };
  return { ...adapter, visitPage: visit };
});

database("disposable browser trial", () => {
  setupTaskDatabase();
  it("recreates Chromium for the second observation without reusing selection or state", async () => {
    for (const key of [
      "PRIMARY_LLM_BASE_URL",
      "OPENROUTER_API_KEY",
      "GEMINI_API_KEY",
      "BRAVE_SEARCH_API_KEY",
      "JINA_API_KEY",
      "FIRECRAWL_API_KEY",
      "LANGFUSE_SECRET_KEY",
      "LANGFUSE_PUBLIC_KEY",
    ])
      vi.stubEnv(key, "");
    vi.stubEnv("CHAT_TASK_BROWSER", "1");
    vi.stubEnv(
      "CHAT_TASK_BROWSER_PAGES",
      JSON.stringify({ [url]: [PUBLIC_SCRIPT] }),
    );
    live.get.mockImplementation(async (address: URL) => {
      if (address.href === url)
        return new Response(PUBLIC_HTML, {
          headers: { "content-type": "text/html" },
        });
      if (address.href === PUBLIC_SCRIPT)
        return new Response(PUBLIC_JS, {
          headers: { "content-type": "text/javascript" },
        });
      throw Error("Only the synthetic fixture is available.");
    });
    const t = await task(
      "In the browser compare monthly and annual billing on " +
        url +
        ". Take screenshots.",
      (i) =>
        i < 2
          ? [
              {
                name: "browse_page",
                input: { url, view: i === 0 ? "monthly" : "observe" },
              },
            ]
          : "The monthly option is USD 9 per user [1]. The annual option shows USD 7 per user [2].",
    );
    await t.advanceMany(3);
    expect(live.removed).toBe(1);
    await t.restart();
    await t.drain();
    expect(live.removed).toBe(2);
    expect(live.names.size).toBe(2);
    expect(
      (
        await db().query(
          "SELECT name FROM chat_sandbox_cleanup WHERE run_id=$1",
          [t.id],
        )
      ).rowCount,
    ).toBe(0);
    expect((await t.snapshot())!.status).toBe("completed");
    expect(live.get.mock.calls.map(([u]) => u.href)).toEqual([
      url,
      PUBLIC_SCRIPT,
      url,
      PUBLIC_SCRIPT,
    ]);
    const captures = await readSources(t);
    expect(captures).toMatchObject([
      {
        url,
        browserState: "Monthly billing selected",
        passage: expect.stringContaining("USD 9 per user"),
      },
      {
        url,
        browserState: "Annual billing selected",
        passage: expect.stringContaining("USD 7 per user"),
      },
    ]);
    for (const source of captures) {
      const screenshot = await getChatRunScreenshotForUser(
        t.userId,
        t.id,
        source.id,
      );
      expect(
        isVerifiedChatRunScreenshot(screenshot!.data, source.screenshotDigest!),
      ).toBe(true);
    }
    expect(captures[0]!.screenshotDigest).not.toBe(
      captures[1]!.screenshotDigest,
    );
  });
});
