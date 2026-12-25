import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountExportData } from "@/lib/server-db";
import { json, unzip } from "@/lib/test-unzip";

const {
  auth,
  getAccountExportForUser,
  getChatFileForUser,
  getChatImageForUser,
  getChatRunFileForUser,
  getChatRunScreenshotForUser,
  isVerifiedChatRunScreenshot,
  readObject,
} = vi.hoisted(() => ({
  auth: vi.fn(),
  getAccountExportForUser: vi.fn(),
  getChatFileForUser: vi.fn(),
  getChatImageForUser: vi.fn(),
  getChatRunFileForUser: vi.fn(),
  getChatRunScreenshotForUser: vi.fn(),
  isVerifiedChatRunScreenshot: vi.fn(),
  readObject: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/server-db", () => ({
  getAccountExportForUser,
  getChatFileForUser,
  getChatImageForUser,
  getChatRunFileForUser,
  getChatRunScreenshotForUser,
  isVerifiedChatRunScreenshot,
}));
vi.mock("@/lib/object-storage", () => ({ readObject }));

import { GET } from "@/app/api/account/export/route";

const request = () => new Request("http://localhost/api/account/export");
const at = "2026-10-01T09:00:00.000Z";

const empty: AccountExportData = {
  contracts: [],
  contractFiles: [],
  contractNotes: [],
  clarifyDecisions: [],
  analyses: [],
  projects: [],
  contextDocuments: [],
  chatThreads: [],
  chatMessages: [],
  chatFiles: [],
  chatImages: [],
  chatRuns: [],
  chatRunInstructions: [],
  chatRunProgress: [],
  chatRunActions: [],
  chatRunJobs: [],
  chatRunSources: [],
  chatRunFiles: [],
  settings: null,
};

const contractPdf = Uint8Array.from({ length: 50_000 }, (_, index) => (index * 7) % 256);
const contextDocx = Uint8Array.of(80, 75, 3, 4, 9, 9);
const chatText = Buffer.from("Chat notes");
const chatPng = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
const draftOne = Buffer.from("Draft table");
const draftTwo = Buffer.from("Checked table");
const sessionPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 4, 5, 6]);
const sessionPngDigest = createHash("sha256").update(sessionPng).digest("hex");
const sessionSteps = [
  { label: "Opened the page", url: "https://vendor.test/pricing" },
  { label: "Selected \u201cMonthly\u201d" },
];

const stored = new Map<string, Uint8Array<ArrayBuffer>>([
  ["https://store.private.blob.vercel-storage.com/contracts/c1/lease.pdf", contractPdf],
  ["https://store.private.blob.vercel-storage.com/contracts/c1/lease-2.pdf", Uint8Array.of(1)],
  ["context/p1/brief.docx", contextDocx],
]);

// A task's check history, blockers and optional ideas, as getAccountExportForUser names them.
const checkHistory = {
  records: [
    { requirementId: "price", subject: "row:Vendor", goalVersion: 2, check: "comparison", result: "passed", feedback: "Matches the page", note: null, evidence: ["s1"] },
    { requirementId: null, subject: "answer:citation", goalVersion: 2, check: "answer", result: "failed", feedback: "Cite the pricing page", note: "A citation didn't match its page.", evidence: [] },
  ],
  invalidations: [
    { requirementId: "price", subject: "row:Vendor", goalVersion: 1, reason: "affected_by_update", detail: "Affected by your update" },
  ],
  blockers: [
    { requirementId: "price", subject: "row:Other", goalVersion: 2, reason: "The pricing page could not be read.", unblock: "Paste the price into the chat." },
  ],
};

const workspace: AccountExportData = {
  contracts: [
    { id: "c1", projectId: "p1", title: "Lease", status: "ANALYZED", textContent: "Clause 1.", extractionWarning: null, confirmedJurisdiction: "Ontario", jurisdictionConfirmedAt: at, confirmedParty: "Example Studio Ltd", partyConfirmedAt: at, revisionOf: null, createdAt: at, updatedAt: at },
    { id: "c2", projectId: "p1", title: "Lease v2", status: "DRAFT", textContent: null, extractionWarning: null, confirmedJurisdiction: null, jurisdictionConfirmedAt: null, confirmedParty: null, partyConfirmedAt: null, revisionOf: "c1", createdAt: at, updatedAt: at },
  ],
  contractFiles: [
    { id: "f1", contractId: "c1", fileName: "lease.pdf", contentType: "application/pdf", sizeBytes: contractPdf.length, extractionMethod: "pdf_text", extractionConfidence: null, createdAt: at, storageKey: "https://store.private.blob.vercel-storage.com/contracts/c1/lease.pdf" },
    { id: "f2", contractId: "c1", fileName: "../lease.pdf", contentType: "application/pdf", sizeBytes: 1, extractionMethod: null, extractionConfidence: null, createdAt: at, storageKey: "https://store.private.blob.vercel-storage.com/contracts/c1/lease-2.pdf" },
    { id: "f3", contractId: null, fileName: "old.pdf", contentType: null, sizeBytes: null, extractionMethod: null, extractionConfidence: null, createdAt: at, storageKey: "legacy/old.pdf" },
  ],
  contractNotes: [
    { contractId: "c1", acceptanceReasons: "Rent is fixed for two years.", openQuestions: "Who repairs the boiler?", createdAt: at, updatedAt: at },
  ],
  clarifyDecisions: [
    { id: "cd1", contractId: "c1", analysisId: "a1", itemKey: "v1:unstated:term", sourceRevision: `sha256:${"a".repeat(64)}`, state: "accepted", reason: "Monthly is fine.", itemLabel: "Term: Not specified", createdAt: at, updatedAt: at },
    { id: "cd2", contractId: "c1", analysisId: null, itemKey: "v1:question:0123456789abcdef", sourceRevision: `sha256:${"b".repeat(64)}`, state: "open", reason: "", itemLabel: "Who pays for repairs?", createdAt: at, updatedAt: at },
  ],
  analyses: [
    { id: "a1", contractId: "c1", riskBadge: "LOW", resultJson: { summary: "Fine" }, llmProvider: "openrouter", llmModel: "model", llmPromptTokens: 10, llmCompletionTokens: 5, processingTimeMs: 100, createdAt: at },
  ],
  projects: [{ id: "p1", title: "Office", description: null, status: "active", createdAt: at, updatedAt: at }],
  contextDocuments: [
    { id: "d1", projectId: "p1", title: "Brief", documentType: "other", originalFilename: "brief.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", sizeBytes: contextDocx.length, wordCount: 1, extractedText: "Brief", extractionWarning: null, createdAt: at, updatedAt: at, storageKey: "context/p1/brief.docx" },
  ],
  chatThreads: [
    {
      id: "t1",
      title: "Questions",
      createdAt: at,
      updatedAt: at,
      plan: { items: [{ text: "Read the lease", status: "done" }], updatedAt: at },
    },
  ],
  chatMessages: [
    { id: "m1", threadId: "t1", role: "user", content: "Hi", position: 0, createdAt: at, model: null, provider: null },
    { id: "m2", threadId: "t1", role: "assistant", content: "![Generated image](/api/chat/threads/t1/images/i1)", position: 1, createdAt: at, model: "model", provider: "openrouter" },
  ],
  chatFiles: [{ id: "cf1", fileId: "cf1", revision: 1, digest: "c".repeat(64), threadId: "t1", filename: "notes.txt", mediaType: "text/plain", sizeBytes: chatText.length, warning: null, createdAt: at }],
  chatImages: [{ id: "i1", threadId: "t1", sizeBytes: chatPng.length, createdAt: at }],
  chatRuns: [
    {
      id: "r1", threadId: "t1", status: "completed", statusMessage: "Verified 8 of 8 prices", budgetMinutes: 30, goalVersion: 2,
      requestText: "Compare eight products", requestFiles: [{ id: "cf1", name: "notes.txt", mediaType: "text/plain", size: chatText.length }],
      requirements: [{ id: "price", instruction: 0, criterion: "Monthly price per vendor", evidence: "Vendor pricing page", dependsOn: [], exception: null }],
      checks: [{ requirementId: "price", goalVersion: 2, status: "passed", feedback: "Matches the page", sourceIds: ["s1"] }],
      ...checkHistory,
      assumptions: ["Prices in USD"],
      improvements: ["Add annual prices"],
      userMessageId: "m1", assistantMessageId: "m2", createdAt: at, startedAt: at, deadlineAt: at, completedAt: at,
    },
    {
      id: "r2", threadId: "t1", status: "queued", statusMessage: "Starting your task", budgetMinutes: 60, goalVersion: 1,
      requestText: "Then draft an email", requestFiles: [], requirements: [], checks: [],
      records: [], invalidations: [], blockers: [], assumptions: [], improvements: [],
      userMessageId: null, assistantMessageId: null, createdAt: at, startedAt: null, deadlineAt: null, completedAt: null,
    },
  ],
  chatRunInstructions: [
    { runId: "r1", kind: "steer", text: "Use monthly prices", createdAt: at },
    { runId: "r1", kind: "approval", text: null, createdAt: at },
  ],
  chatRunProgress: [
    { runId: "r1", status: "working", message: "Read 3 sources", createdAt: at },
    { runId: "r1", status: "completed", message: "Verified 8 of 8 prices", createdAt: at },
  ],
  chatRunJobs: [],
  chatRunActions: [
    { runId: "r1", id: "act1", tool: "save_note", effect: "local", state: "succeeded", receiptSummary: "Saved a note", proposal: null, approved: null, decidedAt: null, createdAt: at, updatedAt: at },
  ],
  chatRunSources: [
    { runId: "r1", id: "s1", url: "https://vendor.test/pricing", title: "Pricing", httpStatus: 200, passage: "$9 per user", digest: "d".repeat(64), capturedAt: at },
    {
      runId: "r1", id: "s2", url: "https://vendor.test/pricing", title: "Pricing", httpStatus: 200,
      passage: "$9 monthly", digest: "e".repeat(64), capturedAt: at,
      browserState: "Monthly billing selected",
      screenshot: { sizeBytes: sessionPng.length, digest: sessionPngDigest },
      browserSession: "sess1",
      browserLocation: "https://vendor.test/pricing?billing=monthly",
      browserSteps: sessionSteps,
    },
  ],
  chatRunFiles: [
    { runId: "r1", id: "v1", fileId: "file1", revision: 1, filename: "table.txt", mediaType: "text/plain", sizeBytes: draftOne.length, digest: "1".repeat(64), published: false, createdAt: at },
    { runId: "r1", id: "v2", fileId: "file1", revision: 2, filename: "table.txt", mediaType: "text/plain", sizeBytes: draftTwo.length, digest: "2".repeat(64), published: true, createdAt: at },
  ],
  settings: { primaryModel: null, personality: "bare-llm", followUp: "steer", longWorkAsk: false, effortAuto: true, codeExecution: "auto", notify: false, notifyTitles: false, updatedAt: at },
};

function signedIn(data: AccountExportData) {
  auth.mockResolvedValue({ userId: "owner" });
  getAccountExportForUser.mockResolvedValue(data);
  readObject.mockImplementation(async (key: string) =>
    stored.has(key) ? new Response(stored.get(key)).body : null,
  );
  getChatFileForUser.mockImplementation(async (userId: string, threadId: string, fileId: string) =>
    userId === "owner" && threadId === "t1" && fileId === "cf1"
      ? { name: "notes.txt", mediaType: "text/plain", data: chatText }
      : null,
  );
  getChatImageForUser.mockImplementation(async (userId: string, threadId: string, imageId: string) =>
    userId === "owner" && threadId === "t1" && imageId === "i1" ? chatPng : null,
  );
  getChatRunFileForUser.mockImplementation(async (userId: string, threadId: string, runId: string, versionId: string) =>
    userId === "owner" && threadId === "t1" && runId === "r1"
      ? ({ v1: draftOne, v2: draftTwo } as Record<string, Buffer>)[versionId] ?? null
      : null,
  );
  getChatRunScreenshotForUser.mockImplementation(async (userId: string, runId: string, sourceId: string, threadId?: string) =>
    userId === "owner" && runId === "r1" && sourceId === "s2" && threadId === "t1"
      ? { data: sessionPng, digest: sessionPngDigest }
      : null,
  );
  isVerifiedChatRunScreenshot.mockImplementation((data: Buffer, digest: string) =>
    data.equals(sessionPng) && digest === sessionPngDigest,
  );
}

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe("GET /api/account/export", () => {
  it("returns JSON 401 without a session and reads nothing", async () => {
    auth.mockResolvedValue({ userId: null });

    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
    expect(getAccountExportForUser).not.toHaveBeenCalled();
  });

  it("returns a private ZIP download named for the export date", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-26T23:30:00Z"));
    signedIn(empty);

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/zip");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="signloop-export-2026-10-26.zip"');
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(getAccountExportForUser).toHaveBeenCalledExactlyOnceWith("owner");
    const entries = await unzip(response);
    expect(entries.get("signloop-export/README.txt")!.toString()).toContain("Exported: 2026-10-26T23:30:00.000Z");
  });

  it("exports an empty workspace as empty JSON arrays", async () => {
    signedIn(empty);

    const entries = await unzip(await GET(request()));

    expect([...entries.keys()].sort()).toEqual([
      "signloop-export/README.txt",
      "signloop-export/analyses.json",
      "signloop-export/chats.json",
      "signloop-export/contracts.json",
      "signloop-export/projects.json",
      "signloop-export/settings.json",
    ]);
    for (const name of ["analyses", "chats", "contracts", "projects"]) {
      expect(json(entries, `signloop-export/${name}.json`)).toEqual([]);
    }
    expect(json(entries, "signloop-export/settings.json")).toBeNull();
  });

  it("writes the owner's records and every stored file byte-identically", async () => {
    signedIn(workspace);

    const entries = await unzip(await GET(request()));
    const root = "signloop-export";

    expect(json(entries, `${root}/contracts.json`)).toEqual([
      {
        id: "c1", projectId: "p1", title: "Lease", status: "ANALYZED", text: "Clause 1.", extractionWarning: null, confirmedJurisdiction: "Ontario", jurisdictionConfirmedAt: at, confirmedParty: "Example Studio Ltd", partyConfirmedAt: at, revisionOf: null, createdAt: at, updatedAt: at,
        files: [
          { id: "f1", fileName: "lease.pdf", contentType: "application/pdf", sizeBytes: contractPdf.length, extractionMethod: "pdf_text", extractionConfidence: null, uploadedAt: at, path: "files/contracts/c1/lease.pdf" },
          { id: "f2", fileName: "../lease.pdf", contentType: "application/pdf", sizeBytes: 1, extractionMethod: null, extractionConfidence: null, uploadedAt: at, path: "files/contracts/c1/_lease.pdf" },
        ],
        notes: { acceptanceReasons: "Rent is fixed for two years.", openQuestions: "Who repairs the boiler?", createdAt: at, updatedAt: at },
        decisions: [
          { id: "cd1", analysisId: "a1", itemKey: "v1:unstated:term", sourceRevision: `sha256:${"a".repeat(64)}`, state: "accepted", reason: "Monthly is fine.", itemLabel: "Term: Not specified", createdAt: at, updatedAt: at },
          { id: "cd2", analysisId: null, itemKey: "v1:question:0123456789abcdef", sourceRevision: `sha256:${"b".repeat(64)}`, state: "open", reason: "", itemLabel: "Who pays for repairs?", createdAt: at, updatedAt: at },
        ],
      },
      {
        id: "c2", projectId: "p1", title: "Lease v2", status: "DRAFT", text: null, extractionWarning: null, confirmedJurisdiction: null, jurisdictionConfirmedAt: null, confirmedParty: null, partyConfirmedAt: null, revisionOf: "c1", createdAt: at, updatedAt: at,
        files: [],
        notes: null,
        decisions: [],
      },
    ]);
    expect(json(entries, `${root}/analyses.json`)).toEqual(workspace.analyses);
    expect(json(entries, `${root}/projects.json`)).toEqual([
      {
        id: "p1", title: "Office", description: null, status: "active", createdAt: at, updatedAt: at,
        contextDocuments: [
          { id: "d1", title: "Brief", documentType: "other", originalFilename: "brief.docx", contentType: workspace.contextDocuments[0]!.contentType, sizeBytes: contextDocx.length, wordCount: 1, extractedText: "Brief", extractionWarning: null, createdAt: at, updatedAt: at, path: "files/projects/p1/brief.docx" },
        ],
      },
    ]);
    expect(json(entries, `${root}/chats.json`)).toEqual([
      {
        id: "t1", title: "Questions", createdAt: at, updatedAt: at,
        plan: { items: [{ text: "Read the lease", status: "done" }], updatedAt: at },
        messages: [
          { id: "m1", role: "user", content: "Hi", position: 0, createdAt: at, model: null, provider: null },
          { id: "m2", role: "assistant", content: "![Generated image](/api/chat/threads/t1/images/i1)", position: 1, createdAt: at, model: "model", provider: "openrouter" },
        ],
        files: [{ id: "cf1", fileId: "cf1", revision: 1, digest: "c".repeat(64), filename: "notes.txt", mediaType: "text/plain", sizeBytes: chatText.length, warning: null, createdAt: at, path: "files/chats/t1/notes.txt" }],
        images: [{ id: "i1", sizeBytes: chatPng.length, createdAt: at, path: "files/chats/t1/i1.png" }],
        tasks: [
          {
            id: "r1", status: "completed", statusMessage: "Verified 8 of 8 prices", budgetMinutes: 30, goalVersion: 2,
            requirements: [{ id: "price", instruction: 0, criterion: "Monthly price per vendor", evidence: "Vendor pricing page", dependsOn: [], exception: null }],
            checks: [{ requirementId: "price", goalVersion: 2, status: "passed", feedback: "Matches the page", sourceIds: ["s1"] }],
            ...checkHistory,
            assumptions: ["Prices in USD"],
            improvements: ["Add annual prices"],
            userMessageId: "m1", assistantMessageId: "m2", createdAt: at, startedAt: at, deadlineAt: at, completedAt: at,
            request: { text: "Compare eight products", files: [{ id: "cf1", name: "notes.txt", mediaType: "text/plain", size: chatText.length }] },
            instructions: [
              { kind: "steer", text: "Use monthly prices", createdAt: at },
              { kind: "approval", text: null, createdAt: at },
            ],
            progress: [
              { status: "working", message: "Read 3 sources", createdAt: at },
              { status: "completed", message: "Verified 8 of 8 prices", createdAt: at },
            ],
            actions: [{ id: "act1", tool: "save_note", effect: "local", state: "succeeded", receiptSummary: "Saved a note", proposal: null, approved: null, decidedAt: null, createdAt: at, updatedAt: at }],
            sources: [
              { id: "s1", url: "https://vendor.test/pricing", title: "Pricing", httpStatus: 200, passage: "$9 per user", digest: "d".repeat(64), capturedAt: at },
              {
                id: "s2", url: "https://vendor.test/pricing", title: "Pricing", httpStatus: 200,
                passage: "$9 monthly", digest: "e".repeat(64), capturedAt: at,
                browserState: "Monthly billing selected",
                screenshot: { sizeBytes: sessionPng.length, digest: sessionPngDigest, path: "files/chats/t1/tasks/r1/screenshots/s2.png" },
                browserSession: "sess1",
                browserLocation: "https://vendor.test/pricing?billing=monthly",
                browserSteps: sessionSteps,
              },
            ],
            files: [
              { id: "v1", fileId: "file1", revision: 1, filename: "table.txt", mediaType: "text/plain", sizeBytes: draftOne.length, digest: "1".repeat(64), published: false, createdAt: at, path: "files/chats/t1/tasks/r1/table.txt" },
              { id: "v2", fileId: "file1", revision: 2, filename: "table.txt", mediaType: "text/plain", sizeBytes: draftTwo.length, digest: "2".repeat(64), published: true, createdAt: at, path: "files/chats/t1/tasks/r1/table (2).txt" },
            ],
          },
          {
            id: "r2", status: "queued", statusMessage: "Starting your task", budgetMinutes: 60, goalVersion: 1,
            requirements: [], checks: [], records: [], invalidations: [], blockers: [], assumptions: [], improvements: [],
            userMessageId: null, assistantMessageId: null,
            createdAt: at, startedAt: null, deadlineAt: null, completedAt: null,
            request: { text: "Then draft an email", files: [] },
            instructions: [], progress: [], actions: [], sources: [], files: [],
          },
        ],
      },
    ]);
    expect(json(entries, `${root}/settings.json`)).toEqual({
      primaryModel: null, personality: "bare-llm", followUp: "steer", longWorkAsk: false, effortAuto: true, codeExecution: "auto", notify: false, notifyTitles: false, updatedAt: at,
    });

    expect(entries.get(`${root}/files/contracts/c1/lease.pdf`)!.equals(Buffer.from(contractPdf))).toBe(true);
    expect([...entries.get(`${root}/files/contracts/c1/_lease.pdf`)!]).toEqual([1]);
    expect(entries.get(`${root}/files/projects/p1/brief.docx`)!.equals(Buffer.from(contextDocx))).toBe(true);
    expect(entries.get(`${root}/files/chats/t1/notes.txt`)!.equals(chatText)).toBe(true);
    expect(entries.get(`${root}/files/chats/t1/i1.png`)!.equals(chatPng)).toBe(true);
    // Every draft version of a task's file is its own file, read through the owner-scoped lookup.
    expect(entries.get(`${root}/files/chats/t1/tasks/r1/table.txt`)!.equals(draftOne)).toBe(true);
    expect(entries.get(`${root}/files/chats/t1/tasks/r1/table (2).txt`)!.equals(draftTwo)).toBe(true);
    expect(entries.get(`${root}/files/chats/t1/tasks/r1/screenshots/s2.png`)!.equals(sessionPng)).toBe(true);

    // The legacy file without a contract was gone from storage: listed, not invented.
    const readme = entries.get(`${root}/README.txt`)!.toString();
    expect(readme).toContain('"revisionOf" is the id of the earlier draft');
    expect(readme).toContain('"confirmedParty" is the');
    expect(readme).toContain('"plan" is the');
    expect(readme).toContain('"tasks" are the background tasks');
    // The note names what a task exports, and each check-history field by its JSON name.
    const prose = readme.replace(/\s+/g, " ");
    expect(prose).toContain("its requirements, checks, check history, blockers, assumptions and optional ideas,");
    // "published" describes file versions, so it follows them before the check-history fields.
    expect(prose).toContain(
      'every version of its files. "published" is true for a version it delivered to the chat. The others are provisional drafts. "records"',
    );
    expect(prose).toContain('"records" holds the latest result of each check');
    expect(prose).toContain('"invalidations" when and why an earlier result stopped counting.');
    expect(prose).toContain('"blockers" says what kept a requirement from being met and how to unblock it.');
    expect(prose).toContain('"improvements" are optional ideas it suggested and did not do.');
    expect(prose).toContain(
      'and "screenshot", a PNG whose "digest" is its SHA-256. A browser session\'s capture also has "browserSteps", the steps that led to it, and "browserLocation", the address the page showed.',
    );
    expect(readme).toContain("files/chats/<chat id>/tasks/<task id>/");
    expect(readme).toContain("These files were deleted or could not be found");
    expect(readme).toContain("  files/contracts/unlinked/old.pdf");
    expect(entries.has(`${root}/files/contracts/unlinked/old.pdf`)).toBe(false);

    // Chat bytes are read through the owner-scoped lookups.
    expect(getChatFileForUser).toHaveBeenCalledWith("owner", "t1", "cf1");
    expect(getChatImageForUser).toHaveBeenCalledWith("owner", "t1", "i1");
    expect(getChatRunFileForUser).toHaveBeenCalledWith("owner", "t1", "r1", "v1");
    expect(getChatRunFileForUser).toHaveBeenCalledWith("owner", "t1", "r1", "v2");
    expect(getChatRunScreenshotForUser).toHaveBeenCalledWith("owner", "r1", "s2", "t1");
    expect(readObject).toHaveBeenCalledWith("context/p1/brief.docx", expect.any(AbortSignal));

    // Internal storage locations and the owner ID never reach the archive.
    const text = [...entries.values()].map((entry) => entry.toString("latin1")).join("\n");
    expect(text).not.toContain("storageKey");
    expect(text).not.toContain("blob.vercel-storage.com");
    expect(text).not.toContain("context/p1/brief.docx");
    expect(text).not.toContain('"owner"');
    expect(text).not.toContain("userId");
    expect(text).not.toContain('"runId"');
    expect(text).not.toContain('"requestText"');
  });

  it("returns JSON 500 when the export cannot be read", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    getAccountExportForUser.mockRejectedValue(new Error("database unavailable"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await GET(request());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to export your data" });
    vi.restoreAllMocks();
  });
});
