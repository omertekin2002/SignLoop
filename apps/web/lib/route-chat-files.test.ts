import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  auth,
  isChatThreadOwnedByUser,
  saveChatFileForUser,
  getChatFileForUser,
} = vi.hoisted(() => ({
  auth: vi.fn(),
  isChatThreadOwnedByUser: vi.fn(),
  saveChatFileForUser: vi.fn(),
  getChatFileForUser: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/server-db", () => ({
  isChatThreadOwnedByUser,
  saveChatFileForUser,
  getChatFileForUser,
}));
import { POST } from "@/app/api/chat/files/route";
import { POST as parse } from "@/app/api/internal/parse/route";
import { GET } from "@/app/api/chat/threads/[id]/files/[fileId]/route";
import { generateChatFile } from "./chat-file-generation";
import { savedChatFile } from "./chat-files-shared";
import * as shared from "./chat-files-shared";
import * as browser from "./chat-files-constants";
import { CSV, workbookBytes } from "./chat-runs/compute/test-workbook";
import { chatImageFormats } from "./fixtures/chat-image";

const threadId = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const fileId = "7b0d5c1e-2a43-4f6b-9a1c-3d8e5f6a7b8c";
function request(
  file = new File(["Payment is due in thirty days."], "terms.txt", {
    type: "text/plain",
  }),
  saved = false,
) {
  const form = new FormData();
  form.set("file", file);
  return new Request(
    `http://localhost/api/chat/files${saved ? `?threadId=${threadId}` : ""}`,
    { method: "POST", body: form },
  );
}
// The parse call reaches the parse-only function's real handler in-process, as `next start` would.
const parseCall = vi.fn((url: string | URL, init?: RequestInit) =>
  parse(new Request(url, init)),
);
beforeEach(() => {
  vi.stubEnv("WORKOS_COOKIE_PASSWORD", "a-test-cookie-password-of-32-chars!!");
  vi.stubEnv("VERCEL_URL", "");
  vi.stubGlobal("fetch", parseCall);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("chat file upload", () => {
  it.each(chatImageFormats.flatMap((image) => [false, true].map((saved) => ({ image, saved }))))("accepts $image.mediaType without OCR (saved=$saved)", async ({ image, saved }) => {
    auth.mockResolvedValue({ userId: "owner" });
    isChatThreadOwnedByUser.mockResolvedValue(true);
    saveChatFileForUser.mockImplementation(async ({ file }) => savedChatFile(file, threadId));
    const bytes = Buffer.from(image.data, "base64");
    const response = await POST(request(new File([bytes], image.name, { type: image.mediaType }), saved));
    expect(response.status).toBe(200);
    const { file } = await response.json();
    expect(file).toMatchObject({ name: image.name, mediaType: image.mediaType, size: bytes.length });
    expect(file).not.toHaveProperty("text");
    expect(parseCall).not.toHaveBeenCalled();
    if (saved) {
      expect(file).not.toHaveProperty("data");
      expect(saveChatFileForUser).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner", threadId, data: bytes }));
    } else {
      expect(file.data).toBe(image.data);
      expect(saveChatFileForUser).not.toHaveBeenCalled();
    }
  });

  it.each([
    new File(["not an image"], "fake.png", { type: "image/png" }),
    new File([Buffer.concat([Buffer.from(chatImageFormats[0]!.data, "base64"), Buffer.alloc(384 * 1024)])], "large.png", { type: "image/png" }),
    new File(["<svg/>"], "image.svg", { type: "image/svg+xml" }),
  ])("rejects invalid, oversized, or unsupported images ($name)", async (file) => {
    auth.mockResolvedValue({ userId: "owner" });
    expect((await POST(request(file))).status).toBeGreaterThanOrEqual(400);
    expect(parseCall).not.toHaveBeenCalled();
    expect(saveChatFileForUser).not.toHaveBeenCalled();
  });

  it("requires authentication before extraction or storage", async () => {
    auth.mockResolvedValue({ userId: null });
    expect((await POST(request())).status).toBe(401);
    expect(saveChatFileForUser).not.toHaveBeenCalled();
    expect(parseCall).not.toHaveBeenCalled();
  });
  it("rejects a foreign thread before reading the upload", async () => {
    auth.mockResolvedValue({ userId: "intruder" });
    isChatThreadOwnedByUser.mockResolvedValue(false);
    expect((await POST(request(undefined, true))).status).toBe(404);
    expect(saveChatFileForUser).not.toHaveBeenCalled();
    expect(parseCall).not.toHaveBeenCalled();
  });
  it("extracts temporary text without storing the file", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect((await response.json()).file).toMatchObject({
      name: "terms.txt",
      text: "Payment is due in thirty days.",
      mediaType: "text/plain",
    });
    expect(saveChatFileForUser).not.toHaveBeenCalled();
    expect(String(parseCall.mock.calls[0]![0])).toBe(
      "http://localhost/api/internal/parse",
    );
  });
  it.each(["text/markdown", ""])(
    "accepts a Markdown file declared as %j and reads it as text",
    async (type) => {
      auth.mockResolvedValue({ userId: "owner" });
      const response = await POST(
        request(new File(["# Terms\n\nPayment is due in thirty days."], "terms.md", { type })),
      );
      expect(response.status).toBe(200);
      expect((await response.json()).file).toMatchObject({
        name: "terms.md",
        text: "# Terms\n\nPayment is due in thirty days.",
        mediaType: "text/plain",
      });
    },
  );
  it.each(["pdf", "docx"] as const)(
    "accepts a real %s and saves the original bytes under the owner",
    async (format) => {
      auth.mockResolvedValue({ userId: "owner" });
      isChatThreadOwnedByUser.mockResolvedValue(true);
      saveChatFileForUser.mockImplementation(async ({ file }) =>
        savedChatFile(file, threadId),
      );
      const document = await generateChatFile({
        name: "terms",
        format,
        content:
          "Payment is due in thirty days. All obligations remain in effect until written notice is received.",
      });
      const bytes = Buffer.from(document.data, "base64");
      const response = await POST(
        request(
          new File([bytes], document.name, { type: document.mediaType }),
          true,
        ),
      );
      expect(response.status).toBe(200);
      const result = (await response.json()).file;
      expect(result.url).toContain(`/api/chat/threads/${threadId}/files/`);
      expect(result).not.toHaveProperty("text");
      expect(saveChatFileForUser).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "owner",
          threadId,
          data: bytes,
          file: expect.objectContaining({
            text: expect.stringContaining("Payment is due in thirty days."),
          }),
        }),
      );
    },
  );
  it.each([
    new File(["not PDF"], "fake.pdf", { type: "application/pdf" }),
    new File(["bad"], "script.html", { type: "text/html" }),
    new File([new Uint8Array(4 * 1024 * 1024 + 1)], "large.txt", {
      type: "text/plain",
    }),
    new File(["x".repeat(200_001)], "long.txt", { type: "text/plain" }),
  ])("rejects invalid or oversized content ($name)", async (file) => {
    auth.mockResolvedValue({ userId: "owner" });
    expect((await POST(request(file))).status).toBeGreaterThanOrEqual(400);
    expect(saveChatFileForUser).not.toHaveBeenCalled();
  });
});

describe("saved computation inputs", () => {
  beforeEach(() => {
    auth.mockResolvedValue({ userId: "owner" });
    isChatThreadOwnedByUser.mockResolvedValue(true);
    saveChatFileForUser.mockImplementation(async ({ file }) => savedChatFile(file, threadId));
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("CHAT_TASK_OWNER_IDS", "owner");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_FILES", "1");
    vi.stubEnv("CHAT_TASK_COMPUTE", "1");
  });

  it.each([
    ["csv", CSV, "text/csv", "Board,2,3"],
    ["xlsx", workbookBytes(), "application/octet-stream", "Board,2,3,6"],
    ["py", Buffer.from("print(4)"), "text/plain", "print(4)"],
    ["js", Buffer.from("console.log(4)"), "application/javascript", "console.log(4)"],
  ] as const)(
    "allows %s only in saved chats and returns a private descriptor",
    async (format, data, type, expected) => {
      const name = "Test." + format;
      const file = new File([new Uint8Array(data)], name, { type });
      expect((await POST(request(file))).status).toBe(400);
      expect(saveChatFileForUser).not.toHaveBeenCalled();
      const response = await POST(request(file, true));
      expect(response.status).toBe(200);
      const descriptor = (await response.json()).file;
      expect(descriptor).toMatchObject({
        name,
        mediaType: browser.COMPUTE_FILE_TYPES[format],
        size: data.length,
      });
      expect(descriptor).not.toHaveProperty("text");
      expect(saveChatFileForUser).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "owner",
          threadId,
          data,
          file: expect.objectContaining({ text: expect.stringContaining(expected) }),
        }),
      );
      expect(parseCall).not.toHaveBeenCalled();
      for (const parser of [shared, browser]) {
        expect(parser.parseChatDownloads([descriptor])).toEqual([descriptor]);
        expect(
          parser.parseChatDownloads([{ ...descriptor, data: data.toString("base64") }]),
        ).toEqual([]);
        expect(parser.parseChatDownloads([{ ...descriptor, url: undefined }])).toEqual([]);
        expect(parser.parseChatDocuments([{ ...descriptor, text: expected }])).toEqual([]);
        expect(parser.parseChatFileInfos([descriptor])).toEqual([descriptor]);
      }
      expect(browser.parseChatUpload({ ...descriptor, text: expected })).toBeNull();
      expect(shared.chatUploadSchema.safeParse({ ...descriptor, text: expected }).success).toBe(
        false,
      );
      expect(shared.savedDocumentSchema.safeParse({ ...descriptor, text: expected }).success).toBe(
        true,
      );
    },
  );

  it.each([
    "CHAT_TASK_STARTS",
    "CHAT_TASK_WORKERS",
    "CHAT_TASK_FILES",
    "CHAT_TASK_COMPUTE",
    "CHAT_TASK_OWNER_IDS",
  ])("checks %s before accepting extra formats", async (key) => {
    vi.stubEnv(key, "0");
    const response = await POST(request(new File([CSV], "data.csv", { type: "text/csv" }), true));
    expect(response.status).toBe(400);
    expect(saveChatFileForUser).not.toHaveBeenCalled();
    expect(parseCall).not.toHaveBeenCalled();
  });

  it.each([
    new File([new Uint8Array([0xff])], "code.js"),
    new File(["a\u0000b"], "code.py"),
    new File(["a".repeat(200_001)], "long.py"),
    new File(["a,b\n1,2"], "wrong.xlsx"),
    new File([new Uint8Array(workbookBytes())], "wrong.csv"),
    new File(
      [
        new Uint8Array(
          workbookBytes((files) => {
            files["xl/vbaProject.bin"] = "invalid";
          }),
        ),
      ],
      "macro.xlsx",
    ),
    new File(["%PDF-1.4"], "wrong.py"),
    new File(["x"], "wrong.py", { type: "application/javascript" }),
    new File(["quantity\n=2+2"], "formula.csv"),
    new File([new Uint8Array(1_048_577)], "big.xlsx"),
  ])("rejects invalid or over-limit $name before saving", async (file) => {
    const response = await POST(request(file, true));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(saveChatFileForUser).not.toHaveBeenCalled();
    expect(parseCall).not.toHaveBeenCalled();
  });
});

describe("chat file extraction in the parse function", () => {
  it("keeps the no-readable-text message for a file without text", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    const response = await POST(
      request(new File([" \n\t "], "blank.txt", { type: "text/plain" })),
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error:
        "No readable text was found. For scanned PDFs, attach a version with a text layer.",
    });
    expect(parseCall).toHaveBeenCalledOnce();
  });
  it("answers 503 without saving when the parse function is unreachable", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    isChatThreadOwnedByUser.mockResolvedValue(true);
    vi.spyOn(console, "error").mockImplementation(() => {});
    parseCall.mockRejectedValueOnce(new TypeError("fetch failed"));
    const response = await POST(request(undefined, true));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error:
        "Text extraction is unavailable right now. Please try again shortly.",
    });
    expect(saveChatFileForUser).not.toHaveBeenCalled();
  });
});

describe("private chat downloads", () => {
  const call = () =>
    GET(new Request("http://localhost"), {
      params: Promise.resolve({ id: threadId, fileId }),
    });
  it.each(["py", "js"] as const)(
    "forces an opaque %s download even with computation turned off",
    async (format) => {
      vi.stubEnv("CHAT_TASK_COMPUTE", "0");
      auth.mockResolvedValue({ userId: "owner" });
      getChatFileForUser.mockResolvedValue({
        name: "script." + format,
        mediaType: browser.COMPUTE_FILE_TYPES[format],
        data: Buffer.from("script"),
      });
      const response = await call();
      expect(await response.text()).toBe("script");
      expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(response.headers.get("Content-Disposition")).toContain("attachment");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("Content-Security-Policy")).toContain("sandbox");
      expect(response.headers.get("Cache-Control")).toContain("no-store");
    },
  );
  it("returns bytes with a safe Unicode download name and private headers", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    getChatFileForUser.mockResolvedValue({
      name: "İstanbul notes.txt",
      mediaType: "text/plain",
      data: Buffer.from("Private notes"),
    });
    const response = await call();
    expect(await response.text()).toBe("Private notes");
    expect(response.headers.get("Content-Disposition")).toContain(
      "filename*=UTF-8''%C4%B0stanbul%20notes.txt",
    );
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(getChatFileForUser).toHaveBeenCalledWith("owner", threadId, fileId);
  });
  it("returns 404 for a missing/foreign file and requires auth", async () => {
    auth.mockResolvedValue({ userId: "other" });
    getChatFileForUser.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
    auth.mockResolvedValue({ userId: null });
    expect((await call()).status).toBe(401);
  });
});
