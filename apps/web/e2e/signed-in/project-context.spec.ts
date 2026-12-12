import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { expectNoA11yViolations, startInTheme, waitForAnimations } from "../axe";
import { expectNoCspViolations, recordCspViolations } from "../csp";
import {
  STUB_CONTRACT_FIXTURE,
  STUB_PAYMENT_QUOTE,
  STUB_PROJECT_DIFFERENCE,
} from "../stub-model-server";
import { downloadBrief, openSection, sectionToggle } from "./contract-header";
import { SIGNED_IN_ORIGIN } from "./env";

// Its own project, after the workspace project, because it adds projects with context documents
// the empty-account checks there must not see. The upload tests add a context document through the
// project page's own form, so the form, the multipart upload into local storage, text extraction,
// the stored row and the page's list are checked together. The analysis test adds its documents
// through the same route directly and analyses a contract in the project against the local stub
// model (e2e/stub-model-server.ts), to check what the contract page and the brief say it read.

test.beforeEach(async ({ context }) => {
  await context.route(
    (url) => url.origin !== SIGNED_IN_ORIGIN,
    (route) => route.abort("blockedbyclient"),
  );
});

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

type ContextDocument = {
  id: string;
  title: string;
  documentType: string;
  originalFilename: string;
  fileSize: number;
  wordCount: number | null;
};

async function createProject(page: Page, title: string): Promise<string> {
  const created = await page.request.post("/api/projects", { data: { title } });
  expect(created.status()).toBe(201);
  return ((await created.json()) as { id: string }).id;
}

async function listContextDocuments(page: Page, projectId: string): Promise<ContextDocument[]> {
  const response = await page.request.get(`/api/projects/${projectId}/context`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { data: ContextDocument[] }).data;
}

// Opens a project page and waits until the project and the upload limit have loaded. The page
// renders a skeleton until its query resolves on the client, so the heading also means the form's
// handlers are attached, and the limit in the hint means the client-side size check is armed.
async function openProject(page: Page, id: string, title: string) {
  await page.goto(`/projects/${id}`);
  await expect(page.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible();
  await expect(page.getByText("PDF, DOC, DOCX, TXT, or Markdown up to 4 MB")).toBeVisible();
}

// Chooses a file through the context form's own picker button, as a user would.
async function chooseContextFile(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: /(Click to select|Change selected) context file/ }).click();
  await (await chooser).setFiles(file);
  await expect(
    page.getByRole("button", { name: `Change selected context file: ${file.name}` }),
  ).toBeVisible();
}

// One theme is enough for this flow: a11y.spec.ts and the scan-only tests cover both themes, and
// the flows alternate between them so each theme still sees a share of the states.
for (const theme of ["light"] as const) {
  test(`a context document uploads through the project page, lists after a reload, and deletes (${theme} theme)`, async ({
    page,
  }) => {
    const pageErrors = collectPageErrors(page);
    const violations = await recordCspViolations(page);
    await startInTheme(page, theme);
    const stamp = `${theme} ${Date.now()}`;
    const projectTitle = `E2E context project ${stamp}`;
    const projectId = await createProject(page, projectTitle);

    await openProject(page, projectId, projectTitle);
    await expect(page.getByRole("button", { name: /^Delete E2E prior agreement/ })).toHaveCount(0);

    const docTitle = `E2E prior agreement ${stamp}`;
    const fileName = "e2e-prior-agreement.txt";
    const text = `The prior agreement for ${stamp} set the monthly fee at forty pounds.\n\nEither party could end it with thirty days written notice.`;
    const words = text.split(/\s+/).filter(Boolean).length;
    await chooseContextFile(page, {
      name: fileName,
      mimeType: "text/plain",
      buffer: Buffer.from(text),
    });
    // Choosing a file names the document after it; the user then gives it a title and a type.
    const titleField = page.getByLabel("Title", { exact: true });
    await expect(titleField).toHaveValue("e2e-prior-agreement");
    await titleField.fill(docTitle);
    const typeField = page.getByRole("combobox", { name: "Type", exact: true });
    await typeField.click();
    await page.getByRole("option", { name: "Prior Contract", exact: true }).click();
    await expect(typeField).toHaveText("Prior Contract");

    // The page asks for upload progress, so the route answers 200 with an NDJSON stream and puts
    // the upload's own status in its final event. Chromium cannot hand a test the body of a stream
    // the page has read, so the toast stands for that status: the page shows this one only for a
    // successful result with extracted text and no warning.
    const uploaded = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/api/projects/${projectId}/context`,
    );
    await page.getByRole("button", { name: "Add Context Document" }).click();
    expect((await uploaded).status()).toBe(200);
    await expect(page.getByText("Context document uploaded", { exact: true })).toBeVisible();
    // The form clears for the next document.
    await expect(titleField).toHaveValue("");
    await expect(page.getByRole("button", { name: /Click to select context file/ })).toBeVisible();

    // A fresh load proves the document came from the database, with its type and extracted text.
    await openProject(page, projectId, projectTitle);
    await expect(page.getByText(docTitle, { exact: true })).toBeVisible();
    await expect(page.getByText(`prior contract • ${words} words`, { exact: true })).toBeVisible();
    const deleteButton = page.getByRole("button", { name: `Delete ${docTitle}`, exact: true });
    await expect(deleteButton).toBeVisible();
    expect(await listContextDocuments(page, projectId)).toEqual([
      expect.objectContaining({
        title: docTitle,
        documentType: "prior_contract",
        originalFilename: fileName,
        fileSize: Buffer.byteLength(text),
        wordCount: words,
      }),
    ]);
    await expectNoA11yViolations(page, { theme });

    // Deleting asks first.
    await deleteButton.click();
    const confirm = page.getByRole("alertdialog", { name: "Delete document?" });
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText("This will permanently delete this context document.");
    await waitForAnimations(page);
    await expectNoA11yViolations(page, { theme });

    const deleted = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname.startsWith(`/api/projects/${projectId}/context/`),
    );
    await confirm.getByRole("button", { name: "Delete", exact: true }).click();
    expect((await deleted).ok()).toBe(true);
    await expect(page.getByText("Context document deleted", { exact: true })).toBeVisible();
    await expect(confirm).toBeHidden();
    await expect(deleteButton).toHaveCount(0);

    await openProject(page, projectId, projectTitle);
    await expect(page.getByText(docTitle, { exact: true })).toHaveCount(0);
    await expect(deleteButton).toHaveCount(0);
    expect(await listContextDocuments(page, projectId)).toEqual([]);

    expectNoCspViolations(violations, "a project page with a context document");
    expect(pageErrors).toEqual([]);
  });
}

test("the project page refuses a context document over the 4 MB limit without sending it", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  const projectTitle = `E2E context limit ${Date.now()}`;
  const projectId = await createProject(page, projectTitle);
  await openProject(page, projectId, projectTitle);

  const uploads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (
      request.method() === "POST" &&
      (pathname === `/api/projects/${projectId}/context` || pathname === "/api/uploads")
    ) {
      uploads.push(`${request.method()} ${pathname}`);
    }
  });

  await chooseContextFile(page, {
    name: "e2e-oversize-context.txt",
    mimeType: "text/plain",
    buffer: Buffer.alloc(4 * 1024 * 1024 + 1, "a"),
  });
  const addButton = page.getByRole("button", { name: "Add Context Document" });
  await expect(addButton).toBeEnabled();
  await addButton.click();
  await expect(page.getByText("File too large. Maximum size is 4 MB.", { exact: true })).toBeVisible();
  // The check runs before any request, and the selection stays so the user can see what failed.
  await expect(addButton).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Change selected context file: e2e-oversize-context.txt" }),
  ).toBeVisible();
  expect(uploads).toEqual([]);
  expect(await listContextDocuments(page, projectId)).toEqual([]);
  expect(pageErrors).toEqual([]);
});

// getProjectContextForAnalysis's marker: a document over 3,000 characters reaches the prompt as its
// head and tail around it, 3,000 characters in all.
const STORED_CONTEXT_MARKER = "\n\n[Context excerpt omitted from the middle]\n\n";
const PROJECT_CONTEXT_NOTE =
  "Used as background for the analysis. SignLoop doesn't quote project documents as contract evidence.";
const PROJECT_DIFFERENCES_NOTE =
  "SignLoop compared the contract with the parts of your project documents it read (see Project context used). It lists differences it could quote on both sides; it doesn't say which version is right, and it can't show what either document leaves out.";

async function addContextDocument(
  page: Page,
  projectId: string,
  document: { title: string; documentType: string; name: string; text: string },
): Promise<void> {
  const response = await page.request.post(`/api/projects/${projectId}/context`, {
    multipart: {
      title: document.title,
      documentType: document.documentType,
      file: { name: document.name, mimeType: "text/plain", buffer: Buffer.from(document.text) },
    },
  });
  expect(response.ok()).toBe(true);
}

type StoredProjectContext = {
  documents: {
    id: string | null;
    title: string;
    documentType: string;
    charactersRead: number;
    charactersTotal: number;
    truncated: boolean;
  }[];
  notRead: number;
};

test("a contract analysed in a project shows which context documents it read, and how much of each, in the card, the nav and the brief, and cautions once they change", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const pageErrors = collectPageErrors(page);
  const violations = await recordCspViolations(page);
  await startInTheme(page, "light");
  const stamp = Date.now();
  const projectTitle = `E2E analysed context project ${stamp}`;
  const projectId = await createProject(page, projectTitle);

  // A short brief the prompt holds whole, then a long prior agreement it holds only part of. The
  // later one is listed first: analysis reads the most recent documents first.
  const briefTitle = `E2E client brief ${stamp}`;
  const briefText = `The client for ${stamp} wants a fixed monthly fee and thirty days notice to end it.`;
  await addContextDocument(page, projectId, {
    title: briefTitle,
    documentType: "other",
    name: "e2e-client-brief.txt",
    text: briefText,
  });
  const priorTitle = `E2E prior agreement ${stamp}`;
  const priorText = Array.from(
    { length: 400 },
    (_, index) => `Prior clause ${index + 1} for ${stamp} kept the fee fixed.`,
  ).join(" ");
  expect(priorText.length).toBeGreaterThan(3_000);
  await addContextDocument(page, projectId, {
    title: priorTitle,
    documentType: "prior_contract",
    name: "e2e-prior-agreement.txt",
    text: priorText,
  });
  const documents = await listContextDocuments(page, projectId);
  const idOf = (title: string) => documents.find((document) => document.title === title)?.id;

  // A contract in the project, with the fixture's text so the stub's quotations verify.
  const contractTitle = `E2E contract with project context ${stamp}`;
  const created = await page.request.post("/api/contracts", {
    data: { title: contractTitle, projectId },
  });
  expect(created.status()).toBe(201);
  const { id: contractId } = (await created.json()) as { id: string };
  const upload = await page.request.post(`/api/contracts/${contractId}/upload`, {
    multipart: {
      file: {
        name: "e2e-services-agreement.txt",
        mimeType: "text/plain",
        buffer: Buffer.from(readFileSync(STUB_CONTRACT_FIXTURE, "utf8")),
      },
    },
  });
  expect(upload.status()).toBe(200);

  await page.goto(`/contracts/${contractId}`);
  await expect(page.getByRole("heading", { level: 1, name: contractTitle, exact: true })).toBeVisible();
  // No analysis yet: nothing says what context was used.
  await expect(page.getByText(PROJECT_CONTEXT_NOTE, { exact: true })).toHaveCount(0);
  const analysed = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/contracts/${contractId}/analyze`,
  );
  await page.getByRole("button", { name: "Start Analysis" }).click();
  expect((await analysed).status()).toBe(200);
  await expect(page.getByText("Analysis complete", { exact: true })).toBeVisible({ timeout: 30_000 });

  // The stored record names both documents by id and says how much of each the prompt held.
  const stored = (await (await page.request.get(`/api/contracts/${contractId}`)).json()) as {
    analyses: {
      resultJson: {
        project_context?: StoredProjectContext;
        project_differences?: unknown[];
        project_differences_unverified?: number;
      };
    }[];
  };
  const priorRead = 3_000 - STORED_CONTEXT_MARKER.length;
  expect(stored.analyses[0]!.resultJson.project_context).toEqual({
    documents: [
      {
        id: idOf(priorTitle),
        title: priorTitle,
        documentType: "prior_contract",
        charactersRead: priorRead,
        charactersTotal: priorText.length,
        truncated: true,
      },
      {
        id: idOf(briefTitle),
        title: briefTitle,
        documentType: "other",
        charactersRead: briefText.length,
        charactersTotal: briefText.length,
        truncated: false,
      },
    ],
    notRead: 0,
  });
  expect(JSON.stringify(stored.analyses[0]!.resultJson.project_context)).not.toContain(
    "Prior clause",
  );
  // The stub's one difference (stubProjectDifference) is stored with both quotations verified: the
  // fixture's payment clause, and the first sentence of the prior agreement, which the prompt held.
  expect(stored.analyses[0]!.resultJson.project_differences).toEqual([
    {
      ...STUB_PROJECT_DIFFERENCE,
      contract_citation: expect.objectContaining({
        status: "verified",
        contract_id: contractId,
        quote: STUB_PAYMENT_QUOTE,
      }),
      project_citation: {
        document_id: idOf(priorTitle),
        title: priorTitle,
        quote: `Prior clause 1 for ${stamp} kept the fee fixed.`,
      },
    },
  ]);
  expect(stored.analyses[0]!.resultJson.project_differences_unverified).toBe(0);

  // After a reload, the card loads collapsed behind its count, with the background-only note.
  await page.goto(`/contracts/${contractId}`);
  const usedCard = page.getByRole("region", { name: "Project context used" });
  await expect(usedCard).toBeVisible();
  await expect(usedCard.getByText(PROJECT_CONTEXT_NOTE, { exact: true })).toBeVisible();
  const toggle = sectionToggle(page, "project-context");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toHaveAccessibleName("Project context used: 2 documents");

  // The nav lists Against your project after Findings, and Project context used last of the detail
  // groups, after it; the link opens the card.
  const nav = page.getByRole("navigation", { name: "Contract sections" });
  const navLinks = await nav.getByRole("link").allTextContents();
  expect(navLinks.indexOf("Against your project")).toBe(
    navLinks.indexOf("Findings and draft emails") + 1,
  );
  expect(navLinks.indexOf("Project context used")).toBe(
    navLinks.indexOf("Against your project") + 1,
  );
  await nav.getByRole("link", { name: "Project context used", exact: true }).click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(usedCard).toBeFocused();
  const fmt = (count: number) => count.toLocaleString("en-US");
  await expect(usedCard.getByRole("list", { name: "Project documents read" }).getByRole("listitem")).toHaveText([
    `${priorTitle} (prior contract) · read ${fmt(priorRead)} of ${fmt(priorText.length)} characters`,
    `${briefTitle} (other) · whole document, ${fmt(briefText.length)} characters`,
  ]);
  await expect(usedCard.getByText(/more documents? weren?'?t read/)).toHaveCount(0);

  // Against your project loads collapsed behind its count, and lists the stub's one difference with
  // both quotations once opened: the contract's, which opens the source text, and the prior
  // agreement's, labelled with its title.
  const againstCard = page.getByRole("region", { name: "Against your project" });
  const againstToggle = sectionToggle(page, "project-differences");
  await expect(againstToggle).toHaveAttribute("aria-expanded", "false");
  await expect(againstToggle).toHaveAccessibleName("Against your project: 1 difference");
  await nav.getByRole("link", { name: "Against your project", exact: true }).click();
  await expect(againstToggle).toHaveAttribute("aria-expanded", "true");
  await expect(againstCard).toBeFocused();
  await expect(againstCard.getByText(PROJECT_DIFFERENCES_NOTE, { exact: true })).toBeVisible();
  const difference = againstCard
    .getByRole("list", { name: "Differences from your project" })
    .getByRole("listitem");
  await expect(difference).toHaveCount(1);
  await expect(
    difference.getByRole("heading", { level: 3, name: STUB_PROJECT_DIFFERENCE.topic }),
  ).toBeVisible();
  await expect(difference.getByText(STUB_PROJECT_DIFFERENCE.contract_says, { exact: true })).toBeVisible();
  await expect(difference.getByText(STUB_PROJECT_DIFFERENCE.project_says, { exact: true })).toBeVisible();
  await expect(difference.locator("blockquote").first()).toHaveText(`“${STUB_PAYMENT_QUOTE}”`);
  const projectQuote = difference.getByRole("figure", { name: `From your project: ${priorTitle}` });
  await expect(projectQuote.locator("blockquote")).toHaveText(
    `“Prior clause 1 for ${stamp} kept the fee fixed.”`,
  );
  await expect(projectQuote.getByRole("button")).toHaveCount(0);
  await expect(againstCard.getByText(/more possible differences? (wasn|weren)'t shown/)).toHaveCount(0);
  await difference.getByRole("button", { name: /^View in contract/ }).click();
  const source = page.getByRole("dialog", { name: "Extracted contract text" });
  await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
  await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(
    STUB_PAYMENT_QUOTE,
  );
  await page.keyboard.press("Escape");
  await expect(source).toBeHidden();

  // Both cards pass axe open in the light theme.
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme: "light" });

  // The brief lists the same documents after Coverage.
  const downloading = page.waitForEvent("download");
  await downloadBrief(page);
  const download = await downloading;
  expect(await download.failure()).toBeNull();
  const brief = await readFile((await download.path())!, "utf8");
  expect(brief).toContain(
    [
      "## Project context used",
      "",
      PROJECT_CONTEXT_NOTE,
      "",
      `- **${priorTitle}** (prior contract): read ${fmt(priorRead)} of ${fmt(priorText.length)} characters`,
      `- **${briefTitle}** (other): whole document, ${fmt(briefText.length)} characters`,
      "",
      "## Jurisdiction",
    ].join("\n"),
  );
  // It lists the stub's difference after Findings and draft emails, before the disclaimer: the
  // contract quotation as a verified quotation, the project quotation under its document's title.
  const againstSection = [
    "## Against your project",
    "",
    PROJECT_DIFFERENCES_NOTE,
    "",
    `### ${STUB_PROJECT_DIFFERENCE.topic}`,
    "",
    `**The contract says:** ${STUB_PROJECT_DIFFERENCE.contract_says}`,
    "",
    "**Verified quotation** (matched in the extracted contract text; this confirms the wording, not the interpretation):",
    "",
    `> ${STUB_PAYMENT_QUOTE}`,
    "",
    `**Your project says:** ${STUB_PROJECT_DIFFERENCE.project_says}`,
    "",
    `**From your project: ${priorTitle}**`,
    "",
    `> Prior clause 1 for ${stamp} kept the fee fixed.`,
    "",
    "---",
  ].join("\n");
  expect(brief).toContain(againstSection);
  expect(brief.indexOf("## Against your project")).toBeGreaterThan(
    brief.indexOf("## Findings and draft emails"),
  );
  expect(brief.match(/From your project/g)).toHaveLength(1);

  // The cards pass axe in the dark theme too, open; a fragment on load opens Against your project.
  // The nav click already left this fragment in the address, so a goto to it stays on the same
  // document, with its cards as they were; the reload makes it a real load.
  await startInTheme(page, "dark");
  await page.goto(`/contracts/${contractId}#project-differences`);
  await page.reload();
  await expect(againstToggle).toHaveAttribute("aria-expanded", "true");
  await expect(againstCard.getByRole("list", { name: "Differences from your project" })).toBeVisible();
  await expect(againstCard).toBeFocused();
  await expect(sectionToggle(page, "project-context")).toHaveAttribute("aria-expanded", "false");
  await openSection(page, "project-context");
  await expect(usedCard.getByRole("list", { name: "Project documents read" })).toBeVisible();
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme: "dark" });

  // The project changes after the analysis: the short brief it read is deleted, a new document added.
  const deleted = await page.request.delete(
    `/api/projects/${projectId}/context/${idOf(briefTitle)}`,
  );
  expect(deleted.ok()).toBe(true);
  const scopeTitle = `E2E scope note ${stamp}`;
  const scopeText = `The scope for ${stamp} now covers two sites.`;
  await addContextDocument(page, projectId, {
    title: scopeTitle,
    documentType: "other",
    name: "e2e-scope-note.txt",
    text: scopeText,
  });
  const changeCaution =
    "Your project's documents changed after this analysis: 1 document added, 1 document it read was deleted. The analysis used the documents listed under Project context used.";

  // Reloaded, the page cautions outside every card, with the card collapsed, and offers a re-run.
  await startInTheme(page, "light");
  await page.goto(`/contracts/${contractId}`);
  const caution = page.locator("[data-project-context-change]");
  await expect(caution).toBeVisible();
  await expect(caution).toContainText(`${changeCaution} Re-run it to read the project as it is now.`);
  await expect(sectionToggle(page, "project-context")).toHaveAttribute("aria-expanded", "false");
  expect(await usedCard.locator("[data-project-context-change]").count()).toBe(0);
  await sectionToggle(page, "project-context").click();
  await expect(usedCard.getByRole("list", { name: "Project documents read" }).getByRole("listitem")).toHaveText([
    `${priorTitle} (prior contract) · read ${fmt(priorRead)} of ${fmt(priorText.length)} characters`,
    `${briefTitle} (other) · whole document, ${fmt(briefText.length)} characters (deleted from the project since)`,
  ]);
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme: "light" });

  // The brief carries the caution, without the re-run, and marks the deleted document.
  const changedDownloading = page.waitForEvent("download");
  await downloadBrief(page);
  const changedDownload = await changedDownloading;
  expect(await changedDownload.failure()).toBeNull();
  const changedBrief = await readFile((await changedDownload.path())!, "utf8");
  expect(changedBrief).toContain(
    [
      "## Project context used",
      "",
      PROJECT_CONTEXT_NOTE,
      "",
      changeCaution,
      "",
      `- **${priorTitle}** (prior contract): read ${fmt(priorRead)} of ${fmt(priorText.length)} characters`,
      `- **${briefTitle}** (other): whole document, ${fmt(briefText.length)} characters (deleted from the project since)`,
      "",
      "## Jurisdiction",
    ].join("\n"),
  );
  expect(changedBrief).not.toContain("Re-run it");
  // The difference quotes the prior agreement, which is still in the project, so it carries no marker.
  expect(changedBrief).toContain(againstSection);

  await startInTheme(page, "dark");
  await page.goto(`/contracts/${contractId}`);
  await expect(caution).toBeVisible();
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme: "dark" });

  // Re-running from the caution reads the project as it is now: the caution goes, and the card
  // lists the current documents.
  const rerun = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/contracts/${contractId}/analyze`,
  );
  await caution.getByRole("button", { name: "Re-run analysis" }).click();
  expect((await rerun).status()).toBe(200);
  await expect(page.getByText("Analysis complete", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(caution).toHaveCount(0, { timeout: 15_000 });
  const rerunToggle = sectionToggle(page, "project-context");
  if ((await rerunToggle.getAttribute("aria-expanded")) === "false") await rerunToggle.click();
  await expect(usedCard.getByRole("list", { name: "Project documents read" }).getByRole("listitem")).toHaveText([
    `${scopeTitle} (other) · whole document, ${fmt(scopeText.length)} characters`,
    `${priorTitle} (prior contract) · read ${fmt(priorRead)} of ${fmt(priorText.length)} characters`,
  ]);
  const rerunDetail = (await (await page.request.get(`/api/contracts/${contractId}`)).json()) as {
    projectContextChange: unknown;
  };
  expect(rerunDetail.projectContextChange).toBeNull();

  expectNoCspViolations(violations, "a contract page showing the project context it used");
  expect(pageErrors).toEqual([]);
});
