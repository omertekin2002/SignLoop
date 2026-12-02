import { afterEach, describe, expect, it, vi } from "vitest";

const { auth, createContractForUser, listContractsByUserId } = vi.hoisted(
  () => ({
    auth: vi.fn(),
    createContractForUser: vi.fn(),
    listContractsByUserId: vi.fn(),
  }),
);

vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/server-db", () => ({
  createContractForUser,
  listContractsByUserId,
}));

import { GET, POST } from "@/app/api/contracts/route";
import { EarlierDraftNotFoundError, ProjectNotFoundError } from "@/lib/errors";

const contractsUrl = "http://localhost/api/contracts";
const projectId = "5b7d7f63-8f61-4a52-9d6f-3a0c1b2e4d10";

const contractSummary = {
  id: "11e3e947-f71f-4ecd-a901-adbf24edbb8a",
  userId: "owner",
  projectId: null,
  title: "Untitled Contract",
  status: "DRAFT",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};

const emptyPage = { data: [], total: 0, limit: 20, offset: 0 };
const noFilters = { status: null, added: null, decisions: null };

const postRequest = (body?: string) =>
  new Request(contractsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });

const postJson = (body: unknown) => postRequest(JSON.stringify(body));

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("GET /api/contracts", () => {
  it("returns 401 without touching the database when unauthenticated", async () => {
    auth.mockResolvedValue({ userId: null });

    const response = await GET(new Request(contractsUrl));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
    expect(listContractsByUserId).not.toHaveBeenCalled();
  });

  it("lists contracts for the owner with default pagination and no standalone filter", async () => {
    const page = { ...emptyPage, data: [contractSummary], total: 1 };
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(page);

    const response = await GET(new Request(contractsUrl));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(page);
    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      { limit: undefined, offset: undefined },
      false,
      null,
      noFilters,
    );
  });

  it("returns decision and notes matches as the list gives them, with no new parameters", async () => {
    const page = {
      ...emptyPage,
      data: [
        { ...contractSummary, match: { in: "decision", snippet: "Accepted the late fee", state: "accepted" } },
        { ...contractSummary, id: "c2", match: { in: "notes", snippet: "late fee?", field: "open_questions" } },
      ],
      total: 2,
    };
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(page);

    const response = await GET(new Request(`${contractsUrl}?q=late%20fee&standalone=true`));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(page);
    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      { limit: undefined, offset: undefined },
      true,
      "late fee",
      noFilters,
    );
  });

  it("forwards limit and offset query params as numbers", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue({
      ...emptyPage,
      limit: 5,
      offset: 10,
    });

    const response = await GET(
      new Request(`${contractsUrl}?limit=5&offset=10`),
    );

    expect(response.status).toBe(200);
    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      { limit: 5, offset: 10 },
      false,
      null,
      noFilters,
    );
  });

  it("passes standalone=true through as a boolean filter", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(emptyPage);

    const response = await GET(new Request(`${contractsUrl}?standalone=true`));

    expect(response.status).toBe(200);
    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      { limit: undefined, offset: undefined },
      true,
      null,
      noFilters,
    );
  });

  it.each(["false", "1", "TRUE", ""])(
    "treats standalone=%j as not standalone",
    async (value) => {
      auth.mockResolvedValue({ userId: "owner" });
      listContractsByUserId.mockResolvedValue(emptyPage);

      await GET(new Request(`${contractsUrl}?standalone=${value}`));

      expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
        "owner",
        expect.any(Object),
        false,
        null,
        noFilters,
      );
    },
  );

  it("scopes the listing to the caller rather than any query-supplied user", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(emptyPage);

    await GET(new Request(`${contractsUrl}?userId=someone-else`));

    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      expect.any(Object),
      false,
      null,
      noFilters,
    );
  });

  it("returns where each searched contract matched, and writes the search to no log", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    const page = {
      ...emptyPage,
      data: [
        { ...contractSummary, projectTitle: null, match: { in: "text", snippet: "…a 60-day notice period…" } },
        { ...contractSummary, id: "b", projectTitle: null, match: { in: "title" } },
      ],
      total: 2,
    };
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(page);

    const response = await GET(new Request(`${contractsUrl}?standalone=true&q=${encodeURIComponent(" 60-day notice ")}`));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(page);
    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      expect.any(Object),
      true,
      "60-day notice",
      noFilters,
    );
    for (const log of logs) {
      expect(JSON.stringify(log.mock.calls)).not.toContain("60-day");
    }
  });

  it("passes a trimmed title search through with the standalone flag and paging", async () => {
    const page = {
      ...emptyPage,
      data: [{ ...contractSummary, title: "Office Lease", projectTitle: "HQ" }],
      total: 1,
    };
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(page);

    const response = await GET(
      new Request(
        `${contractsUrl}?standalone=true&q=%20%20Lease%20&limit=50&offset=50`,
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(page);
    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      { limit: 50, offset: 50 },
      true,
      "Lease",
      noFilters,
    );
  });

  it("passes LIKE wildcards and backslashes through unchanged for the data layer to escape", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(emptyPage);

    await GET(
      new Request(`${contractsUrl}?q=${encodeURIComponent("50%_off\\v2")}`),
    );

    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      expect.any(Object),
      false,
      "50%_off\\v2",
      noFilters,
    );
  });

  it.each(["", "   ", "%20%09%0A"])(
    "treats q=%j as no search",
    async (value) => {
      auth.mockResolvedValue({ userId: "owner" });
      listContractsByUserId.mockResolvedValue(emptyPage);

      const response = await GET(
        new Request(`${contractsUrl}?standalone=true&q=${value}`),
      );

      expect(response.status).toBe(200);
      expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
        "owner",
        expect.any(Object),
        true,
        null,
        noFilters,
      );
    },
  );

  it("accepts a 200-character search and measures it after trimming", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(emptyPage);
    const term = "a".repeat(200);

    const response = await GET(
      new Request(`${contractsUrl}?q=${encodeURIComponent(`  ${term}  `)}`),
    );

    expect(response.status).toBe(200);
    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      expect.any(Object),
      false,
      term,
      noFilters,
    );
  });

  it("counts characters rather than UTF-16 code units", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(emptyPage);
    const term = "📄".repeat(200);

    const response = await GET(
      new Request(`${contractsUrl}?q=${encodeURIComponent(term)}`),
    );

    expect(response.status).toBe(200);
    expect(listContractsByUserId).toHaveBeenCalledOnce();
  });

  it("returns 400 without touching the database for a 201-character search", async () => {
    auth.mockResolvedValue({ userId: "owner" });

    const response = await GET(
      new Request(`${contractsUrl}?q=${"a".repeat(201)}`),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Search must be at most 200 characters",
    });
    expect(listContractsByUserId).not.toHaveBeenCalled();
  });

  it.each([
    ["analyzed", { status: "analyzed", added: null, decisions: null }],
    ["draft", { status: "draft", added: null, decisions: null }],
  ])("passes status=%s through as a filter", async (value, filters) => {
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(emptyPage);

    const response = await GET(
      new Request(`${contractsUrl}?standalone=true&status=${value}`),
    );

    expect(response.status).toBe(200);
    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      expect.any(Object),
      true,
      null,
      filters,
    );
  });

  it.each(["7d", "30d", "365d"])(
    "passes added=%s through as a filter",
    async (value) => {
      auth.mockResolvedValue({ userId: "owner" });
      listContractsByUserId.mockResolvedValue(emptyPage);

      const response = await GET(new Request(`${contractsUrl}?added=${value}`));

      expect(response.status).toBe(200);
      expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
        "owner",
        expect.any(Object),
        false,
        null,
        { status: null, added: value, decisions: null },
      );
    },
  );

  it("passes decisions=open through as a filter", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(emptyPage);

    const response = await GET(
      new Request(`${contractsUrl}?standalone=true&decisions=open`),
    );

    expect(response.status).toBe(200);
    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      expect.any(Object),
      true,
      null,
      { status: null, added: null, decisions: "open" },
    );
  });

  it("combines status, added, decisions, the title search and paging", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockResolvedValue(emptyPage);

    const response = await GET(
      new Request(
        `${contractsUrl}?standalone=true&q=lease&status=draft&added=30d&decisions=open&limit=50&offset=50`,
      ),
    );

    expect(response.status).toBe(200);
    expect(listContractsByUserId).toHaveBeenCalledExactlyOnceWith(
      "owner",
      { limit: 50, offset: 50 },
      true,
      "lease",
      { status: "draft", added: "30d", decisions: "open" },
    );
  });

  it.each(["", "OPEN", "Open", "resolved", "accepted", "open ", "toString", "open' or '1'='1"])(
    "returns 400 without touching the database for decisions=%j",
    async (value) => {
      auth.mockResolvedValue({ userId: "owner" });

      const response = await GET(
        new Request(`${contractsUrl}?decisions=${encodeURIComponent(value)}`),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "Decisions must be one of: open",
      });
      expect(listContractsByUserId).not.toHaveBeenCalled();
    },
  );

  it.each(["", "ANALYZED", "Draft", "pending", "analyzed ", "analyzed' or '1'='1"])(
    "returns 400 without touching the database for status=%j",
    async (value) => {
      auth.mockResolvedValue({ userId: "owner" });

      const response = await GET(
        new Request(`${contractsUrl}?status=${encodeURIComponent(value)}`),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "Status must be one of: analyzed, draft",
      });
      expect(listContractsByUserId).not.toHaveBeenCalled();
    },
  );

  it.each(["", "1d", "30", "30D", "-30d", "toString", "30d; drop table contracts"])(
    "returns 400 without touching the database for added=%j",
    async (value) => {
      auth.mockResolvedValue({ userId: "owner" });

      const response = await GET(
        new Request(`${contractsUrl}?added=${encodeURIComponent(value)}`),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "Added must be one of: 7d, 30d, 365d",
      });
      expect(listContractsByUserId).not.toHaveBeenCalled();
    },
  );

  it("does not swallow a data-layer failure", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    listContractsByUserId.mockRejectedValue(new Error("connection refused"));

    await expect(GET(new Request(contractsUrl))).rejects.toThrow(
      "connection refused",
    );
  });
});

describe("POST /api/contracts", () => {
  it("returns 401 without creating a contract when unauthenticated", async () => {
    auth.mockResolvedValue({ userId: null });

    const response = await POST(postJson({ title: "Lease" }));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
    expect(createContractForUser).not.toHaveBeenCalled();
  });

  it("creates a standalone contract for the owner and returns it with 201", async () => {
    const created = { ...contractSummary, title: "Lease" };
    auth.mockResolvedValue({ userId: "owner" });
    createContractForUser.mockResolvedValue(created);

    const response = await POST(postJson({ title: "Lease" }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(created);
    expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
      userId: "owner",
      title: "Lease",
      projectId: null,
    });
  });

  it("creates a contract inside a project and passes the validated project id", async () => {
    const created = { ...contractSummary, projectId };
    auth.mockResolvedValue({ userId: "owner" });
    createContractForUser.mockResolvedValue(created);

    const response = await POST(postJson({ title: "Lease", projectId }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(created);
    expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
      userId: "owner",
      title: "Lease",
      projectId,
    });
  });

  it("accepts an upper-case UUID project id unchanged", async () => {
    const upper = projectId.toUpperCase();
    auth.mockResolvedValue({ userId: "owner" });
    createContractForUser.mockResolvedValue(contractSummary);

    const response = await POST(postJson({ projectId: upper }));

    expect(response.status).toBe(201);
    expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
      userId: "owner",
      title: "Untitled Contract",
      projectId: upper,
    });
  });

  it("trims surrounding whitespace from the title", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    createContractForUser.mockResolvedValue(contractSummary);

    await POST(postJson({ title: "  Master Services Agreement \n" }));

    expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
      userId: "owner",
      title: "Master Services Agreement",
      projectId: null,
    });
  });

  it.each([
    ["missing", {}],
    ["an empty string", { title: "" }],
    ["whitespace only", { title: "   \t\n" }],
    ["a number", { title: 42 }],
    ["null", { title: null }],
    ["an object", { title: { nested: "x" } }],
    ["an array", { title: ["x"] }],
  ])(
    "falls back to the default title when the title is %s",
    async (_label, body) => {
      auth.mockResolvedValue({ userId: "owner" });
      createContractForUser.mockResolvedValue(contractSummary);

      const response = await POST(postJson(body));

      expect(response.status).toBe(201);
      expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
        userId: "owner",
        title: "Untitled Contract",
        projectId: null,
      });
    },
  );

  it("treats an explicit null project id as a standalone contract", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    createContractForUser.mockResolvedValue(contractSummary);

    const response = await POST(postJson({ title: "Lease", projectId: null }));

    expect(response.status).toBe(201);
    expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
      userId: "owner",
      title: "Lease",
      projectId: null,
    });
  });

  it("does not let the body override the owner", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    createContractForUser.mockResolvedValue(contractSummary);

    await POST(postJson({ title: "Mine", userId: "someone-else" }));

    expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
      userId: "owner",
      title: "Mine",
      projectId: null,
    });
  });

  it.each([
    ["an empty body", ""],
    ["malformed JSON", "{not json"],
    ["a JSON null", "null"],
  ])("returns 400 without creating a contract for %s", async (_label, body) => {
    auth.mockResolvedValue({ userId: "owner" });

    const response = await POST(postRequest(body));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON body" });
    expect(createContractForUser).not.toHaveBeenCalled();
  });

  it.each([
    ["a non-UUID string", "not-a-uuid"],
    ["an empty string", ""],
    ["a UUID with trailing text", `${projectId}-extra`],
    ["a number", 42],
    ["a boolean", false],
    ["an object", { id: projectId }],
    ["an array", [projectId]],
  ])(
    "returns 400 without creating a contract when the project id is %s",
    async (_label, badProjectId) => {
      auth.mockResolvedValue({ userId: "owner" });

      const response = await POST(
        postJson({ title: "Lease", projectId: badProjectId }),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid project id" });
      expect(createContractForUser).not.toHaveBeenCalled();
    },
  );

  it("returns 404 when the project is not owned by the caller", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    createContractForUser.mockRejectedValue(new ProjectNotFoundError());

    const response = await POST(postJson({ title: "Lease", projectId }));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Project not found" });
    expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
      userId: "owner",
      title: "Lease",
      projectId,
    });
  });

  describe("revisionOf", () => {
    const earlierId = "6d0f1a52-3b8e-4c1d-9f2a-7e5b4c3d2a10";

    it("creates a revised draft linked to the owner's earlier draft", async () => {
      const created = {
        ...contractSummary,
        title: "Lease v2",
        revisionOf: { id: earlierId, title: "Lease" },
      };
      auth.mockResolvedValue({ userId: "owner" });
      createContractForUser.mockResolvedValue(created);

      const response = await POST(postJson({ title: "Lease v2", revisionOf: earlierId }));

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual(created);
      expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
        userId: "owner",
        title: "Lease v2",
        projectId: null,
        revisionOf: earlierId,
      });
    });

    it("passes the caller's project id rather than inferring one from the earlier draft", async () => {
      auth.mockResolvedValue({ userId: "owner" });
      createContractForUser.mockResolvedValue(contractSummary);

      await POST(postJson({ title: "Lease v2", projectId, revisionOf: earlierId }));

      expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
        userId: "owner",
        title: "Lease v2",
        projectId,
        revisionOf: earlierId,
      });
    });

    it("treats an explicit null as no earlier draft", async () => {
      auth.mockResolvedValue({ userId: "owner" });
      createContractForUser.mockResolvedValue(contractSummary);

      const response = await POST(postJson({ title: "Lease", revisionOf: null }));

      expect(response.status).toBe(201);
      expect(createContractForUser).toHaveBeenCalledExactlyOnceWith({
        userId: "owner",
        title: "Lease",
        projectId: null,
      });
    });

    it.each([
      ["a non-UUID string", "not-a-uuid"],
      ["an empty string", ""],
      ["a UUID with trailing text", `${earlierId}-extra`],
      ["a number", 42],
      ["a boolean", false],
      ["an object", { id: earlierId }],
      ["an array", [earlierId]],
    ])(
      "returns 400 without creating a contract when the earlier draft id is %s",
      async (_label, badId) => {
        auth.mockResolvedValue({ userId: "owner" });

        const response = await POST(postJson({ title: "Lease v2", revisionOf: badId }));

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "Invalid earlier draft id" });
        expect(createContractForUser).not.toHaveBeenCalled();
      },
    );

    it("returns 404 when the earlier draft is missing or another user's", async () => {
      auth.mockResolvedValue({ userId: "owner" });
      createContractForUser.mockRejectedValue(new EarlierDraftNotFoundError());

      const response = await POST(postJson({ title: "Lease v2", revisionOf: earlierId }));

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Earlier draft not found" });
    });

    it("rethrows an unexpected failure with the same message instead of mapping it to 404", async () => {
      auth.mockResolvedValue({ userId: "owner" });
      createContractForUser.mockRejectedValue(new Error("Earlier draft not found"));

      await expect(
        POST(postJson({ title: "Lease v2", revisionOf: earlierId })),
      ).rejects.toThrow("Earlier draft not found");
    });
  });

  it("rethrows unexpected failures instead of mapping them to 404", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    createContractForUser.mockRejectedValue(new Error("Project not found"));

    await expect(POST(postJson({ title: "Lease", projectId }))).rejects.toThrow(
      "Project not found",
    );
  });

  it("rethrows a database failure", async () => {
    auth.mockResolvedValue({ userId: "owner" });
    createContractForUser.mockRejectedValue(new Error("insert failed"));

    await expect(POST(postJson({ title: "Lease" }))).rejects.toThrow(
      "insert failed",
    );
  });
});
