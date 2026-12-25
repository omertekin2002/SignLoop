import { MockLanguageModelV4 } from "ai/test";
import { beforeAll, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ providers: vi.fn() }));
vi.mock("@/lib/chat-engine-config", () => ({
  chatProviderCandidates: mocks.providers,
  chatToolSelectionEnabled: () => true,
  webSearchConfig: () => ({}),
  urlReaderConfig: () => ({}),
  httpFetchConfig: () => ({ userAgent: "test" }),
  imageGenerationConfig: () => ({ baseURL: "https://images.test", model: "test" }),
}));
import { generateTurnSegmentStream } from "../chat";
import { chatSystemPrompt } from "../chat-context";
import { chatGenerationOptions } from "../chat-generation-options";
import { canonicalDigest } from "../chat-runs/store";
import type { ChatToolExtension } from "@repo/chat-engine/chat";
import { FAKE_IMAGE } from "../python-workspace/image";
import * as workspaceLimits from "../python-workspace/limits";
import { pythonNote } from "../python-workspace/note";
import { PYTHON_DENIED, PYTHON_OFF, pythonTool, workspaceExtension } from "../python-workspace/tools";
import { DOWNLOADS } from "../python-workspace/download-limits";
import { DOWNLOADS_OFF, downloadTool } from "../python-workspace/downloads";
import * as fileLimits from "../turn-files/limits";
import * as fileNotes from "../turn-files/note";
import { REVIEW_PROMPT } from "../turn-files/review";
import { shareTool } from "../turn-files/share";
import { deferrableExtension, TOO_LONG_ERROR } from "./deferred";
import { askOwnerExtension } from "../turn-tools/ask-owner";
import { EFFORT_NOTES, effortExtension } from "../turn-tools/effort-tool";
import { VISUAL_LIMITS } from "../chat-visuals";
import { PAGE_NOT_KEPT, VISUAL_ERRORS, visualExtension } from "../visuals/tool";
import { SEARCH_FIRST_ERROR } from "../turn-tools/egress";
import { PLAN_FIRST_ERROR } from "../turn-tools/long-work";
import { addedPrompt } from "./inbox";
import { checkNote } from "./verify";
import { LONG_WORK, TURN_LIMITS, TURN_REPLAY, WRAP_UP_AT } from "./limits";
import * as note from "./note";
import { TURN_POLICY_VERSION } from "./policy-version";

/** For TURN_POLICY_VERSION 10, in a turn without a Python workspace, where it is also what versions 4
 * to 7 told. After an intended change to these inputs, raise the version and update
 * this together. Saved tasks have their own pin (chat-runs/policy-version.test.ts). */
const PINNED_TURN_POLICY_DIGEST =
  "86eafd73e2f0eb9e2cc6a06bc0f15cd88308bd6d3b0c3d00ab95cd8881469dd6";
/** What a workspace adds: its three tools, their words and its limits, with the test image's packages. */
const PINNED_WORKSPACE_DIGEST =
  "41d264cdd4a1278106d269ed87f3a8532b5d897ed14442f985aeff47b5f3b16b";

/** What sharing files adds to that: one tool, a sentence of the workspace's note, and the check's words. */
const PINNED_FILES_DIGEST =
  "8ebdd74fb66afc970aae22e1cc25dfcae0515b2e3c113877d6db7ea0d47e7821";

/** What fetching files into the workspace adds: one tool, a sentence of the workspace's note, its limits. */
const PINNED_DOWNLOADS_DIGEST =
  "85a4ef9a497a3508f966034f87e7c2d415aafd0f907d0851ab3beaa2be8f2c5e";

/** The instructions and tools the model is sent, for a chat with a document and images on. */
async function sent(workspace: ChatToolExtension[] = []) {
  const model = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error("Only the request matters");
    },
  });
  mocks.providers.mockReturnValue([
    { kind: "language-model", provider: "test", model: "test", languageModel: model },
  ]);
  const run = async () => {
    for await (const chunk of generateTurnSegmentStream(
      [
        { role: "system", content: `${chatSystemPrompt("default")}\n\n${note.TURN_NOTE}` },
        { role: "user", content: "Question" },
      ],
      chatGenerationOptions({
        userId: "owner", temporary: false, focusContract: null, approvalSecret: "a-secret-of-at-least-32-characters!!",
        enableWebSearch: true, enableImageGeneration: true,
        documents: [{ id: "0f0e0d0c-0b0a-4908-8706-050403020100", name: "a.txt", mediaType: "text/plain", size: 1, text: "a" }] as never,
        plan: { threadId: "thread", plan: null },
      }),
      {
        now: () => new Date("2026-12-24T00:00:00.000Z"),
        guardExtension: (extension) => extension,
        extensions: [
          askOwnerExtension({ onQuestion: () => {} }),
          effortExtension({ effort: () => null, fixed: false, auto: true, onChange: () => {} }),
          ...workspace,
        ],
        onFile: () => {},
        savePlan: async () => ({ status: "not_found" }),
        privatePlan: false,
      },
    ))
      void chunk;
  };
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(run()).rejects.toThrow("Only the request matters");
  const { prompt, tools } = model.doStreamCalls[0]!;
  return { instructions: prompt[0]!.content, tools: tools! };
}

let plain: Awaited<ReturnType<typeof sent>>;
beforeAll(async () => {
  plain = await sent();
});

it("pins what a unified turn tells the model, its menu and its limits", async () => {
  expect(TURN_POLICY_VERSION).toBe(10);
  const { instructions, tools } = plain;
  // Contract changes are always offered, and only ever proposed. Nothing finds more tools.
  expect(tools.map(({ name }) => name)).toEqual([
    "search_web", "read_url", "http_get", "list_contracts", "read_contract", "get_analysis",
    "list_decisions", "get_notes", "compare_drafts", "record_decision", "save_notes", "set_party",
    "set_jurisdiction", "read_file", "create_file", "update_plan", "ask_owner", "set_effort", "generate_image",
  ]);
  expect(
    canonicalDigest({
      instructions, tools, notes: { ...note, claimNote: note.claimNote(["gap"]), recap: note.recap("done") },
      added: addedPrompt("words"), planFirst: PLAN_FIRST_ERROR, searchFirst: SEARCH_FIRST_ERROR, effort: EFFORT_NOTES, longWork: LONG_WORK,
      limits: TURN_LIMITS, replay: TURN_REPLAY, wrapUp: WRAP_UP_AT,
    }),
  ).toBe(PINNED_TURN_POLICY_DIGEST);
});

it("pins what a Python workspace adds, and that it changes nothing else", async () => {
  const lease = { threadId: "thread" } as never;
  const tools = (saved: boolean) => [
    deferrableExtension([pythonTool({ lease, note: pythonNote(FAKE_IMAGE, saved) } as never)], () => {}),
    workspaceExtension({ lease, recordForTurn: async () => {}, images: true, takeView: () => true }),
  ];
  const [workspace, unsaved] = [await sent(tools(true)), await sent(tools(false))];
  const added = (menu: typeof plain) =>
    menu.tools.filter(({ name }) => !plain.tools.some((item) => item.name === name));
  expect(added(workspace).map(({ name }) => name)).toEqual(["python", "workspace_files", "view_image"]);
  expect(workspace.instructions).toBe(plain.instructions);
  expect(workspace.tools.filter((item) => !added(workspace).includes(item))).toEqual(plain.tools);
  expect(
    canonicalDigest({ added: added(workspace), unsaved: added(unsaved), errors: [PYTHON_DENIED, PYTHON_OFF, TOO_LONG_ERROR], limits: { ...workspaceLimits } }),
  ).toBe(PINNED_WORKSPACE_DIGEST);
});

it("pins what sharing files adds, and that it changes nothing else", async () => {
  const lease = { threadId: "thread" } as never;
  const tools = (files: boolean) => [
    deferrableExtension(
      [
        pythonTool({ lease, note: pythonNote(FAKE_IMAGE, true, files ? fileNotes.OUTPUTS_NOTE : undefined) } as never),
        ...(files ? [shareTool({ lease } as never)] : []),
      ],
      () => {},
    ),
    workspaceExtension({ lease, recordForTurn: async () => {}, images: true, takeView: () => true }),
  ];
  const [without, withFiles] = [await sent(tools(false)), await sent(tools(true))];
  expect(withFiles.instructions).toBe(without.instructions);
  const changed = withFiles.tools.filter((item) => !without.tools.some((other) => canonicalDigest(other) === canonicalDigest(item)));
  expect(changed.map(({ name }) => name)).toEqual(["python", "share_files"]);
  const ref = { id: "0f0e0d0c-0b0a-4908-8706-050403020100", name: "a.xlsx", mediaType: "x", size: 1, version: 2 };
  expect(
    canonicalDigest({
      changed, note: fileNotes.refNote([ref], { python: true }), withoutPython: fileNotes.refNote([ref], { python: false }), interim: fileNotes.interimNote(["gap"]),
      details: checkNote(note.claimNote, ["claim"], [{ model: "Fixed words.", details: { file: "a.xlsx" }, owner: "" }]), review: REVIEW_PROMPT, limits: { ...fileLimits },
    }),
  ).toBe(PINNED_FILES_DIGEST);
});

it("pins what fetching files adds, and that it changes nothing else", async () => {
  const lease = { threadId: "thread" } as never;
  const tools = (downloads: boolean) => [
    deferrableExtension(
      [
        pythonTool({ lease, note: pythonNote(FAKE_IMAGE, true, undefined, downloads) } as never),
        ...(downloads ? [downloadTool({ lease } as never)] : []),
      ],
      () => {},
    ),
    workspaceExtension({ lease, recordForTurn: async () => {}, images: true, takeView: () => true }),
  ];
  const [without, withDownloads] = [await sent(tools(false)), await sent(tools(true))];
  expect(withDownloads.instructions).toBe(without.instructions);
  const changed = withDownloads.tools.filter((item) => !without.tools.some((other) => canonicalDigest(other) === canonicalDigest(item)));
  expect(changed.map(({ name }) => name)).toEqual(["python", "download_to_workspace"]);
  expect(canonicalDigest({ changed, off: DOWNLOADS_OFF, limits: DOWNLOADS })).toBe(PINNED_DOWNLOADS_DIGEST);
});

it("pins what visuals add, and that they change no other tool", async () => {
  const visuals = await sent([visualExtension({ mayAdd: async () => null, onVisual: () => {}, read: async () => null })]);
  const added = visuals.tools.filter(({ name }) => !plain.tools.some((item) => item.name === name));
  expect(added.map(({ name }) => name)).toEqual(["show_visual", "read_visual"]);
  expect(visuals.tools.filter((item) => !added.includes(item))).toEqual(plain.tools);
  expect(
    canonicalDigest({ added, instructions: visuals.instructions, errors: VISUAL_ERRORS, kept: PAGE_NOT_KEPT, limits: VISUAL_LIMITS }),
  ).toBe("04ea1a8fe4461caf241203f46172a14b3e05fe14172d46d4a5564f613d155c74");
});
