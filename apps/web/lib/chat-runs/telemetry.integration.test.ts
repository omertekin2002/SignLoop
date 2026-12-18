import { database, setupTaskDatabase } from "./test-database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import comparisonCase from "@/evals/agent/cases/vendor-comparison-04.json";
import {
  loadFrozenSourceSet,
  SCHEDULING_LINKS_CASES,
} from "@/evals/agent/sources";
import { recordTelemetry } from "../test-telemetry";
import { frozenWeb, task } from "./test-worker";

// The real worker, request builders and engine with a global AI SDK integration registered, as
// instrumentation.ts registers Langfuse's when its keys are set, and content recording opted in
// for saved chats. A task's decisions, independent review and researchers still give it nothing.

const FROZEN = loadFrozenSourceSet("scheduling-vendors");
const LINKS = loadFrozenSourceSet("scheduling-vendors-links");
const urlOf = (set: typeof FROZEN, id: string) =>
  set.pages.find((page) => page.id === id)!.url;
/** The frozen comparison with its vendors listed at the C5 pages, which need follow-ups. */
function linksRequest() {
  let text = comparisonCase.turns[0]!.user;
  const listed = [
    "slotwise",
    "cadence-hub",
    "bookwell",
    "meetfold",
    "tandem-slots",
    "calendrome",
    "quorum-book",
    "pinpoint-rooms",
  ];
  SCHEDULING_LINKS_CASES.C5.forEach((page, i) => {
    text = text.replace(urlOf(FROZEN, listed[i]!), urlOf(LINKS, page));
  });
  return `${text} Only recommend products with a confirmed free trial.`;
}
const read = (id: string) => ({
  name: "read_url",
  input: { url: urlOf(LINKS, id) },
});

let probe: ReturnType<typeof recordTelemetry>;

database("durable task telemetry", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("JINA_API_KEY", "");
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
    vi.stubEnv("CHAT_TASK_SPECIALISTS", "0");
    vi.stubEnv("LANGFUSE_RECORD_CONTENT", "true");
    probe = recordTelemetry();
  });
  afterEach(() => {
    probe.restore();
    vi.unstubAllGlobals();
  });

  it("gives no decision or independent review of a private document to telemetry", async () => {
    const document =
      "The Bluefin delivery is confidential: it is due on Friday at noon.";
    const request =
      "Quote the Bluefin delivery deadline from my attached notes.";
    const answer = `“${document}”`;
    const t = await task(
      request,
      (i, run) =>
        i
          ? answer
          : [{ name: "read_file", input: { fileId: run.input.files[0]!.id } }],
      { document },
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(t.calls.map((call) => call.role)).toEqual([
      "parent",
      "parent",
      "reviewer",
    ]);
    // The model saw the request, the document as read_file's result and the answer under review.
    expect(t.prompts[0]).toContain(request);
    expect(t.prompts[1]).toContain(document);
    expect(t.reviews[0]).toContain(answer);
    expect(probe.leaked([request, document, answer])).toEqual([]);
    expect(probe.hooks()).toEqual([]);
  });

  it("gives no researcher decision to telemetry", async () => {
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "1");
    vi.stubEnv("CHAT_TASK_SPECIALISTS", "1");
    const web = frozenWeb({ sets: [LINKS] });
    vi.stubGlobal("fetch", web.fetch);
    const t = await task(
      linksRequest(),
      (i) =>
        i
          ? "Unexpected extra step"
          : [{ name: "delegate_research", input: {} }],
      {
        children: {
          1: [[read("slotwise-trial"), read("meetfold-monthly")]],
          2: [[read("tandem-slots-trial"), read("quorum-book-monthly")]],
        },
      },
    );
    // Plan, delegate, read the listed pages, each researcher decides, read their follow-ups and
    // report, then the parent decides again.
    await t.advanceMany(7);
    expect(t.calls.map((call) => call.role)).toEqual([
      "parent",
      "child1",
      "child2",
      "parent",
    ]);
    expect(web.unexpected).toEqual([]);
    // The owner's request, each researcher's instructions and a page the researchers had read.
    const seen = [
      "Check the monthly prices against the vendors' websites.",
      "You are Researcher 1 of 2",
      "You are Researcher 2 of 2",
      "Try the Team plan free for 14 days",
    ];
    const prompts = t.calls.map((call) => call.prompt);
    expect(prompts[0]).toContain(seen[0]);
    expect(prompts[1]).toContain(seen[1]);
    expect(prompts[2]).toContain(seen[2]);
    expect(prompts[3]).toContain(seen[3]);
    expect(probe.leaked(seen)).toEqual([]);
    expect(probe.hooks()).toEqual([]);
  }, 30_000);
});
