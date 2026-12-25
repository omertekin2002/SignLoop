import { SEARCH_RESULTS_DROPPED } from "./saved-agent-messages";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { STALE_CONTRACT_REPLY, type ContractEvidence } from "./contract-evidence";
import { countAppliedMigrations, listMigrationFiles, runMigrations } from "../db/migrations.js";
import { isTestDatabasePremigrated, resolveTestDatabaseUrl } from "./test-database-url";
import { chatImage } from "./fixtures/chat-image";

// Opt in only against the disposable database created by db/test-integration.sh.
const connectionString = process.env.SIGNLOOP_TEST_DATABASE_URL;
const { pool } = vi.hoisted(() => ({ pool: { current: null as Pool | null } }));
vi.mock("@vercel/postgres", () => {
  const sql = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) =>
      pool.current!.query(
        strings.reduce(
          (query, part, index) => query + (index ? `$${index}` : "") + part,
          "",
        ),
        values,
      ),
    {
      query: (text: string, values?: unknown[]) =>
        pool.current!.query(text, values),
      connect: () => pool.current!.connect(),
    },
  );
  return { sql };
});

import {
  admissionRejection,
  claimChatAdmission,
  getContractWithLatestAnalysisResultForUser,
  getInferenceQuota,
  updateChatThreadTitleForUser,
  claimStorageDeletions,
  deferStorageDeletion,
  completeStorageDeletion,
  createUploadCleanupIntent,
  createDirectUploadIntent,
  findDirectUploadIntent,
  getContractWindowForUser,
  getContractSourceForUser,
  saveContractNotesForUser,
  getContractNotesForUser,
  getAnalysisForUser,
  upsertUserSettings,
  getUserSettingsByUserId,
  appendChatMessagesToThread,
  claimGenerationOperation,
  createAnalysisForContract,
  createChatThreadForUser,
  deleteChatThreadForUser,
  createContractForUser,
  createProjectForUser,
  deleteAccountForUser,
  getAccountExportForUser,
  deleteAnalysisForContract,
  deleteContractForUser,
  deleteProjectForUser,
  getChatImageForUser,
  getChatRunFileForUser,
  getChatRunScreenshotForUser,
  isVerifiedChatRunScreenshot,
  saveChatFileForUser,
  getChatFileForUser,
  getChatDocumentsForUser,
  getChatFocusContractForUser,
  getChatThreadByIdForUser,
  getChatThreadFocusForUser,
  getChatThreadPlanForUser,
  saveChatThreadPlanForUser,
  getChatTurnByTurnId,
  getContractAnalysisGateForUser,
  getContractByIdForUser,
  getContractMetaForUser,
  getContractTextForUser,
  getContractWithLatestAnalysisForUser,
  listClarifyDecisionsForUser,
  getProjectByIdForUser,
  getProjectContextForAnalysis,
  getProjectContextChange,
  listProjectContextDocumentsForUser,
  getRecentChatMessagesForThreadForUser,
  listChatThreadsByUserId,
  listContractsByUserId,
  listContractsForChat,
  listProjectsByUserId,
  saveContractUploadForUser,
  setContractJurisdictionForUser,
  setContractPartyForUser,
  addContextDocumentToProject,
  recordChatApprovalDecisionForUser,
  updateChatAssistantMessageForUser,
} from "./server-db";
import { resolveWorkOSUserId } from "./auth-identity";
import { attachAnalysisSources, contractSourceRevision } from "./analysis-sources";
import {
  citationForReport,
  CONTRACT_ANALYSIS_LIMIT,
  contractAnalysisSegments,
  MAX_ANALYSED_SECTIONS,
} from "./source-citations";
import { buildAnalysisPrompt } from "./analysis";
import { CONTRACT_SEARCH_EXCERPT_LENGTH, MAX_CONTRACT_SEARCH_LENGTH } from "./contract-search";
import { clarifyBeforeSigning } from "./analysis-clarify";
import {
  analysisSourceRevision,
  clarifyChecklistKeys,
  matchClarifyDecisions,
  questionDecisionKey,
} from "./clarify-keys";
import { boundCanonicalChatHistory } from "./chat-history-bounds";
import { admissionLimits, type AdmissionResult } from "./inference-policy";
import { createAccountExport } from "./account-export";
import { json, unzip } from "./test-unzip";
import { createHash, randomBytes } from "node:crypto";
import { screenshotPng } from "./chat-runs/browser/fixtures";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { countTurnData, seedTurnData } from "./chat-turns/test-turns";

// db/test-integration.sh sets this and runs vitest directly, outside turbo's env filtering.
// eslint-disable-next-line turbo/no-undeclared-env-vars
if (process.env.REQUIRE_DB_TESTS === "1" && !connectionString)
  throw new Error(
    "REQUIRE_DB_TESTS=1 but SIGNLOOP_TEST_DATABASE_URL is unset; refusing to skip the database suite",
  );

const TEST_OWNERS = [
  "analysis-search-intruder", "analysis-search-owner", "approval-intruder", "approval-owner", "analysis-search-paging-owner",
  "plan-intruder", "plan-owner", "object-owner-a", "object-owner-b", "job-owner-a", "job-owner-b",
  "analysis-search-scale-owner", "another-user", "bounded-followup-owner", "chat-owner", "chat-pagination-owner",
  "chat-message-search-intruder", "chat-message-search-owner", "chat-message-search-scale-owner",
  "chat-search-intruder", "chat-search-owner", "chat-search-paging-owner",
  "content-receipt-owner", "contract-chats-intruder", "contract-chats-owner", "coverage-store-owner",
  "contract-chats-scale-owner", "empty-lookup-intruder", "empty-lookup-owner", "file-owner",
  "filter-intruder", "filter-owner", "filter-paging-owner", "focus-column-owner", "focus-intruder", "focus-owner",
  "interrupted-turn-owner", "intruder", "own-words-intruder", "own-words-owner", "own-words-paging-owner", "open-decisions-intruder", "open-decisions-matcher-owner", "open-decisions-owner",
  "open-decisions-paging-owner", "open-decisions-scale-owner", "late-reply-owner", "legacy-receipt-owner", "other", "owner", "OWNER",
  "latest-result-owner", "paging-total-owner", "project-analysis-owner", "project-search-intruder", "project-search-owner",
  "project-search-paging-owner", "quota-owner", "replay-failure-owner", "replay-intruder",
  "replay-owner", "replay-project-owner", "revision-chat-owner", "revision-store-owner", "scope-user",
  "scoped-scrub-owner", "search-intruder",
  "search-owner", "search-paging-owner", "settings-owner", "text-search-intruder",
  "text-search-owner", "text-search-paging-owner", "title-owner", "title-update-owner", "turn-intruder", "turn-owner",
];

/**
 * Seed every migration-030 table for one chat: a finished task with commands, events, read and
 * decided actions, an attempt, a passage source, a browser capture with its screenshot
 * (migration 033), a research delegation with its stage attempt and a page its researchers read,
 * a browser session capture with its address and steps (migration 043), two draft versions (the
 * second published as the chat download with its id), and a leased task still working with a
 * frozen browser page copy in chat_browser_copies. Every value an export must leave out contains
 * "-secret-".
 */
async function seedChatRuns(threadId: string, tag: string, messageIds?: { user: string; assistant: string }) {
  const db = pool.current!;
  const secret = (name: string) => `${name}-secret-${tag}`;
  const requestFile = { id: crypto.randomUUID(), name: "brief.txt", mediaType: "text/plain", size: 5, text: secret("file-text") };
  const requirement = {
    id: "price", instruction: 0, criterion: `Monthly price ${tag}`, evidence: "The vendor's pricing page",
    dependsOn: [], note: secret("requirement"),
  };
  const check = {
    requirementId: "price", goalVersion: 2, verifier: secret("verifier"), candidateDigest: secret("candidate-digest"),
    status: "passed", feedback: `Matches ${tag}`, sourceIds: ["source-1"],
  };
  const assumptions = [`Prices in USD ${tag}`];
  // Check history (WP2): each record, invalidation and blocker keeps digests, input sets, its
  // verifier, failure kind, verified row and sequence beside the named fields, and the checkpoint
  // keeps coverage, review points, strikes, focus and a working summary. All of it stays private.
  const records = [
    {
      requirementId: "price", subject: `row:Vendor ${tag}`, family: "comparison", goalVersion: 2,
      inputDigest: secret("record-input"), outputs: [`table.txt@${secret("record-output")}`],
      outputDigest: secret("record-output-digest"), verifier: secret("record-verifier"), result: "passed",
      evidence: ["source-1"], feedback: `Row matches ${tag}`, kind: secret("record-kind"),
      row: { product: secret("row-product"), plan: null, total: 9, currency: "USD", basis: secret("row-basis"),
        url: `https://vendor.test/${secret("row-url")}`, sourceId: "source-1", seats: null, stage: "table" },
      seq: 3, secret: secret("record-key"),
    },
    {
      requirementId: null, subject: "answer:citation", family: "answer", goalVersion: 2,
      inputDigest: secret("answer-input"), outputs: [], outputDigest: secret("answer-output"),
      verifier: secret("answer-verifier"), result: "failed", evidence: [], feedback: `Cite the page ${tag}`,
      note: `A citation didn't match ${tag}`, seq: 3,
    },
    // Without the fields the export names, an entry is left out whole.
    { family: "files", result: "failed", feedback: secret("record-without-subject") },
  ];
  const invalidations = [
    {
      seq: 2, goalVersion: 1, requirementId: "price", subject: `row:Vendor ${tag}`, verifier: secret("invalidation-verifier"),
      reason: "affected_by_update", detail: `Affected by your update ${tag}`, secret: secret("invalidation-key"),
    },
    { seq: 2, goalVersion: 1, subject: "table", detail: secret("invalidation-without-reason") },
  ];
  const blockers = [
    {
      requirementId: "price", subject: `row:Other ${tag}`, goalVersion: 2, seq: 3, kind: "source_unreadable",
      reason: `The page could not be read ${tag}`, unblock: `Paste the price ${tag}`, secret: secret("blocker-key"),
    },
    { requirementId: null, subject: "answer:citation", goalVersion: 2, reason: secret("blocker-without-requirement") },
  ];
  const improvements = [`Add annual prices ${tag}`, { text: secret("improvement-object") }];
  // What the export keeps of them: named fields only.
  const requirements = [{ id: "price", instruction: 0, criterion: requirement.criterion, evidence: requirement.evidence, dependsOn: [], exception: null }];
  const checks = [{ requirementId: "price", goalVersion: 2, status: "passed", feedback: check.feedback, sourceIds: ["source-1"] }];
  const checkHistory = {
    records: [
      {
        requirementId: "price", subject: `row:Vendor ${tag}`, goalVersion: 2, check: "comparison", result: "passed",
        feedback: `Row matches ${tag}`, note: null, evidence: ["source-1"],
      },
      {
        requirementId: null, subject: "answer:citation", goalVersion: 2, check: "answer", result: "failed",
        feedback: `Cite the page ${tag}`, note: `A citation didn't match ${tag}`, evidence: [],
      },
    ],
    invalidations: [
      { requirementId: "price", subject: `row:Vendor ${tag}`, goalVersion: 1, reason: "affected_by_update", detail: `Affected by your update ${tag}` },
    ],
    blockers: [
      { requirementId: "price", subject: `row:Other ${tag}`, goalVersion: 2, reason: `The page could not be read ${tag}`, unblock: `Paste the price ${tag}` },
    ],
    improvements: [`Add annual prices ${tag}`],
  };
  const completedRunId = (await db.query<{ id: string }>(
    `INSERT INTO chat_runs(thread_id, turn_id, input_json, input_digest, budget_minutes, status, goal_version,
       state_version, work_json, previous_work, usage_json, event_seq, command_seq, last_message, workflow_id,
       started_at, deadline_at, completed_at, user_message_id, assistant_message_id)
     VALUES ($1, gen_random_uuid(), $2, $3, 30, 'completed', 2, 4, $4, $5, $6, 2, 3, $7, $8,
       now() - interval '20 minutes', now() + interval '10 minutes', now(), $9, $10)
     RETURNING id`,
    [
      threadId,
      { text: `Compare ${tag}`, files: [requestFile], replay: secret("input") },
      "c".repeat(64),
      {
        amendments: [`Amend ${tag}`], requirements: [requirement], checks: [check], assumptions,
        records, invalidations, blockers, improvements,
        inputSets: { [secret("input-set-digest")]: [secret("input-set-id")] },
        coverage: [{ key: "seats:12", kind: "seats", words: secret("coverage-words"), check: secret("coverage-check"), requirementId: "price", by: "check" }],
        reviewPoints: [secret("review-point")],
        summary: { earlier: [secret("summary-line")], status: secret("summary-status") },
        strikes: { [secret("strike-item")]: { kind: secret("strike-kind"), count: 2, inputDigest: secret("strike-input") } },
        focus: { requirementId: "price", subject: secret("focus-subject") },
        gaps: [{ requirementId: "price", subject: secret("gap-subject"), goalVersion: 2, seq: 3, kind: "generic", reason: secret("gap-reason"), unblock: secret("gap-unblock") }],
        ending: { status: "partial", reason: secret("ending-reason"), kind: "partial" },
        policy: 2, verifiedSeq: 2, checkSeq: 3, best: 4,
        history: [{ role: "assistant", content: secret("history") }], candidate: { text: secret("candidate") },
        next: "finish",
      },
      { candidate: secret("previous") },
      { modelCalls: 3, note: secret("usage") },
      `Verified ${tag}`,
      secret("workflow"),
      messageIds?.user ?? crypto.randomUUID(),
      messageIds?.assistant ?? crypto.randomUUID(),
    ],
  )).rows[0]!.id;
  const actions = (await db.query<{ id: string; effect: string }>(
    `INSERT INTO chat_run_actions(run_id, goal_version, batch, ordinal, call_id, tool, input_json, digest, effect,
       state, result_json, receipt_json)
     VALUES ($1, 1, 1, 1, 'call-read', 'read_page', $2, 'digest-read', 'read', 'succeeded', $3, NULL),
       ($1, 2, 2, 1, 'call-save', 'save_notes', $2, 'digest-save', 'local', 'succeeded', $3, $4),
       ($1, 2, 2, 2, 'call-send', 'send_email', $2, 'digest-send', 'external', 'denied', NULL, NULL)
     RETURNING id, effect`,
    [
      completedRunId,
      { arguments: secret("action-input") },
      { output: secret("action-result") },
      { summary: `Saved note ${tag}`, signature: secret("receipt"), revision: 3 },
    ],
  )).rows;
  const actionId = (effect: string) => actions.find((action) => action.effect === effect)!.id;
  await db.query(
    `UPDATE chat_run_actions SET approval_json=$3, approved=true, decided_at=now()
     WHERE run_id=$1 AND id=$2`,
    [completedRunId,actionId("local"),{
      approvalId: secret("sdk-id"), binding: secret("binding"), signature:secret("sdk-signature"),
      preview: {operationId:actionId("local"),goalVersion:2,kind:"contract",cost:0,
        tool:"save_notes",contractTitle:"Agreement "+tag,expiresAt:"2027-01-01T00:00:00Z",
        input:{contractId:crypto.randomUUID(),acceptanceReasons:"Reviewed "+tag,openQuestions:"",expectedUpdatedAt:null}},
    }],
  );
  await db.query(
    `INSERT INTO chat_run_commands(run_id, command_id, seq, digest, body, applied_version)
     SELECT $1, gen_random_uuid(), seq, 'digest-command', body, seq + 1
     FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(body, seq)`,
    [completedRunId, JSON.stringify([
      { type: "steer", text: `Amend ${tag}`, signature: secret("command") },
      { type: "approval", actionId: actionId("local"), decision: "approve", token: secret("approval") },
      { type: "internal_wake", text: secret("internal") },
    ])],
  );
  await db.query(
    `INSERT INTO chat_run_events(run_id, seq, state_version, status, message)
     VALUES ($1, 1, 2, 'working', $2), ($1, 2, 4, 'completed', $3)`,
    [completedRunId, `Reading ${tag}`, `Verified ${tag}`],
  );
  await db.query(
    `INSERT INTO chat_run_attempts(run_id, generation, action_id, operation, reservation, charged, outcome, finished_at)
     VALUES ($1, 1, $2, 'read_page', $3, $3, 'saved', now())`,
    [completedRunId, actionId("read"), { pageReads: 1, slot: secret("reservation") }],
  );
  const passage = `Costs $9 a month ${tag}`;
  const sourceId = (await db.query<{ id: string }>(
    `INSERT INTO chat_run_sources(run_id, action_id, source_url, title, passage, status, digest)
     VALUES ($1, $2, $3, $4, $5, 200, encode(sha256(convert_to($5, 'UTF8')), 'hex'))
     RETURNING id`,
    [completedRunId, actionId("read"), `https://vendor.test/${tag}`, `Pricing ${tag}`, passage],
  )).rows[0]!.id;
  const capture = {
    passage: `Annual plan $90 ${tag}`,
    browserState: `Annual billing selected ${tag}`,
    screenshot: screenshotPng(4, 3, tag),
  };
  const captureId = (await db.query<{ id: string }>(
    `INSERT INTO chat_run_sources(run_id, action_id, source_url, title, passage, status, digest, browser_state, screenshot)
     VALUES ($1, $2, $3, $4, $5, 200, encode(sha256(convert_to($5, 'UTF8')), 'hex'), $6, $7)
     RETURNING id`,
    [
      completedRunId, actionId("read"), `https://vendor.test/${tag}/annual`, `Annual pricing ${tag}`,
      capture.passage, capture.browserState, capture.screenshot,
    ],
  )).rows[0]!.id;
  // A research delegation keeps its researchers' records in its receipt and its report in its
  // result. Only the owner projection is ever shown, and only the pages they read are exported.
  const childIds = [crypto.randomUUID(), crypto.randomUUID()];
  const delegationId = (await db.query<{ id: string }>(
    `INSERT INTO chat_run_actions(run_id, goal_version, batch, ordinal, call_id, tool, input_json, digest, effect,
       state, result_json, receipt_json)
     VALUES ($1, 2, 3, 1, 'call-delegate', 'delegate_research', '{}', 'digest-delegate', 'read', 'succeeded', $2, $3)
     RETURNING id`,
    [
      completedRunId,
      { researchers: [{ label: "Researcher 1", products: [{ name: secret("report"), status: "found", sources: [3] }] }] },
      {
        kind: "research-v1", goalVersion: 2, requirementIds: [secret("requirement-id")],
        facets: { price: true, trial: false, seats: 5, billing: "monthly", unknownAllowed: false },
        floorMs: 120_000, stopAtRemainingMs: 480_000, savedGeneration: 3,
        retryAt: { [`https://research.test/${secret("retry")}`]: "2026-12-15T10:00:00.000Z" },
        children: childIds.map((id, index) => ({
          id, ordinal: index + 1, sites: [secret(`site-${index + 1}`)],
          items: [{ name: secret(`product-${index + 1}`), url: `https://research.test/${secret(`listed-${index + 1}`)}` }],
          share: { modelCalls: 2, pageReads: 6 }, spent: { modelCalls: 1, pageReads: 1 }, rounds: 1,
          pending: [`https://research.test/${secret(`follow-up-${index + 1}`)}`],
        })),
        owner: [
          { label: "Researcher 1", status: "reported", products: 1, pagesRead: 1, unreadable: [] },
          { label: "Researcher 2", status: "reported", products: 1, pagesRead: 0, unreadable: ["research.test"] },
        ],
      },
    ],
  )).rows[0]!.id;
  await db.query(
    `INSERT INTO chat_run_attempts(run_id, generation, action_id, operation, reservation, charged, outcome, finished_at)
     VALUES ($1, 3, $2, 'read', $3, $3, 'saved', now())`,
    [completedRunId, delegationId, { pageReads: 2, attempts: 2, slot: secret("stage-reservation") }],
  );
  const researchPassage = `Team plan $12 a month ${tag}`;
  const researchSourceId = (await db.query<{ id: string }>(
    `INSERT INTO chat_run_sources(run_id, action_id, source_url, title, passage, status, digest)
     VALUES ($1, $2, $3, $4, $5, 200, encode(sha256(convert_to($5, 'UTF8')), 'hex'))
     RETURNING id`,
    [completedRunId, delegationId, `https://research.test/${tag}/pricing`, `Research pricing ${tag}`, researchPassage],
  )).rows[0]!.id;
  // A browser session capture (migration 043) records the browser_open action as its session,
  // the observed address and the confirmed steps alongside browser_state and screenshot.
  const sessionActionId = (await db.query<{ id: string }>(
    `INSERT INTO chat_run_actions(run_id, goal_version, batch, ordinal, call_id, tool, input_json, digest, effect,
       state, result_json, receipt_json)
     VALUES ($1, 2, 4, 1, 'call-session', 'browser_open', $2, 'digest-session', 'read', 'succeeded', $3, $4)
     RETURNING id`,
    [
      completedRunId,
      { url: `https://vendor.test/${tag}/session`, note: secret("session-input") },
      { output: secret("session-result") },
      { kind: "browser-v2", summary: secret("session-receipt") },
    ],
  )).rows[0]!.id;
  const sessionCapture = {
    url: `https://vendor.test/${tag}/session`,
    title: `Session pricing ${tag}`,
    passage: `Monthly session plan $15 ${tag}`,
    browserState: `Monthly billing selected ${tag}`,
    browserLocation: `https://vendor.test/${tag}/session?billing=monthly`,
    browserSteps: [
      { label: "Opened the page", url: `https://vendor.test/${tag}/session` },
      { label: "Selected \u201cMonthly\u201d" },
    ],
    screenshot: screenshotPng(5, 4, `session-${tag}`),
  };
  const sessionCaptureId = (await db.query<{ id: string }>(
    `INSERT INTO chat_run_sources(run_id, action_id, source_url, title, passage, status, digest, browser_state,
       screenshot, browser_session, browser_location, browser_steps)
     VALUES ($1, $2, $3, $4, $5, 200, encode(sha256(convert_to($5, 'UTF8')), 'hex'), $6, $7, $8, $9, $10::jsonb)
     RETURNING id`,
    [
      completedRunId, sessionActionId, sessionCapture.url, sessionCapture.title, sessionCapture.passage,
      sessionCapture.browserState, sessionCapture.screenshot, sessionActionId, sessionCapture.browserLocation,
      JSON.stringify(sessionCapture.browserSteps),
    ],
  )).rows[0]!.id;
  const drafts = [Buffer.from(`Draft ${tag}`), Buffer.from(`Checked ${tag}`)];
  const fileId = crypto.randomUUID();
  const versionIds = (await db.query<{ id: string }>(
    `INSERT INTO chat_run_files(run_id, file_id, revision, filename, media_type, file_data, text_content)
     VALUES ($1, $2, 1, 'draft.txt', 'text/plain', $3, 'Draft'), ($1, $2, 2, 'draft.txt', 'text/plain', $4, 'Checked')
     RETURNING id`,
    [completedRunId, fileId, drafts[0], drafts[1]],
  )).rows.map((row) => row.id);
  // Publishing delivers the checked version as the chat download with the same id.
  await db.query(
    `INSERT INTO chat_files(id, thread_id, filename, media_type, file_data, text_content)
     SELECT id, $2, filename, media_type, file_data, text_content FROM chat_run_files WHERE id = $1`,
    [versionIds[1], threadId],
  );
  const activeRunId = (await db.query<{ id: string }>(
    `INSERT INTO chat_runs(thread_id, turn_id, input_json, input_digest, budget_minutes, status, last_message,
       work_json, started_at, deadline_at, lease_generation, lease_until, slot_token, workflow_id)
     VALUES ($1, gen_random_uuid(), $2, $3, 60, 'working', $4, $5, now(), now() + interval '60 minutes', 1,
       now() + interval '1 minute', gen_random_uuid(), $6)
     RETURNING id`,
    [
      threadId,
      { text: `Follow up ${tag}` },
      "e".repeat(64),
      `Working ${tag}`,
      { candidate: secret("active-candidate") },
      secret("active-workflow"),
    ],
  )).rows[0]!.id;
  await db.query(
    "INSERT INTO chat_run_events(run_id, seq, state_version, status, message) VALUES ($1, 1, 1, 'working', $2)",
    [activeRunId, `Working ${tag}`],
  );
  await db.query(
    "INSERT INTO chat_run_attempts(run_id, generation, operation, reservation) VALUES ($1, 1, 'model', $2)",
    [activeRunId, { modelCalls: 1, slot: secret("active-reservation") }],
  );
  // Frozen page copies live on non-terminal runs only (migration 043's trigger clears them when a
  // run finishes); they cascade with the run/thread/account and are never exported.
  const frozenMarker = secret("frozen");
  await db.query(
    `INSERT INTO chat_browser_copies(run_id, url, kind, media_type, body, resources)
     VALUES ($1, $2, 'document', 'text/html', $3, ARRAY[]::text[])`,
    [
      activeRunId,
      `https://vendor.test/${secret("frozen-url")}`,
      Buffer.from(`<!doctype html><title>${frozenMarker}</title>`),
    ],
  );
  return {
    completedRunId, activeRunId, runIds: [completedRunId, activeRunId], requestFile, requirements, checks, assumptions,
    checkHistory, localActionId: actionId("local"), deniedActionId: actionId("external"), sourceId, passage, fileId,
    versionIds, drafts, captureId, capture, sessionActionId, sessionCaptureId, sessionCapture, frozenMarker,
    research: { delegationId, childIds, sourceId: researchSourceId, passage: researchPassage },
  };
}

/**
 * A Google Calendar connection and a pending consent (migration 035), with placeholder
 * ciphertexts and digests. Without a usable encryption key, removing them asks Google nothing.
 * Every text value an export must leave out contains "-secret-".
 */
async function seedCalendar(userId: string, tag: string) {
  const db = pool.current!;
  const email = `calendar-${tag}@example.test`;
  const { rows: [connection] } = await db.query<{ id: string }>(
    `INSERT INTO calendar_connections(user_id, id, email, can_send, subject_digest, scope, refresh_token,
       access_token, access_expires_at)
     VALUES ($1, gen_random_uuid(), $2, true, $3, $4, $5, $6, now() + interval '1 hour') RETURNING id`,
    [userId, email, randomBytes(32), `scope-secret-${tag}`, randomBytes(64), randomBytes(64)],
  );
  await db.query(
    `INSERT INTO calendar_oauth_states(user_id, state_digest, nonce_digest, verifier, can_send, expires_at)
     VALUES ($1, $2, $3, $4, false, now() + interval '10 minutes')`,
    [userId, randomBytes(32), randomBytes(32), randomBytes(64)],
  );
  return { email, connectionId: connection!.id };
}

/** Rows in each migration-030 table for these tasks, by run id so a missed cascade shows up. */
async function chatRunRows(runIds: string[]) {
  const count = async (table: string, where = "true") =>
    (await pool.current!.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM ${table}
       WHERE ${table === "chat_runs" ? "id" : "run_id"} = ANY($1::uuid[]) AND ${where}`,
      [runIds],
    )).rows[0]!.count;
  const delegated = "action_id IN (SELECT id FROM chat_run_actions WHERE tool = 'delegate_research')";
  return {
    chatRuns: await count("chat_runs"),
    chatRunCommands: await count("chat_run_commands"),
    chatRunEvents: await count("chat_run_events"),
    chatRunActions: await count("chat_run_actions"),
    chatRunAttempts: await count("chat_run_attempts"),
    chatRunSources: await count("chat_run_sources"),
    chatRunFiles: await count("chat_run_files"),
    chatBrowserCopies: await count("chat_browser_copies"),
    // A research delegation, its stage attempts and the pages its researchers read.
    researchDelegations: await count("chat_run_actions", "tool = 'delegate_research'"),
    researchAttempts: await count("chat_run_attempts", delegated),
    researchSources: await count("chat_run_sources", delegated),
  };
}

describe.skipIf(!connectionString)("database integration", () => {
  it("archives only the owner's job data, scrubs operational fields and detaches only their VM on deletion", async () => {
    const db = pool.current!;
    async function seed(userId: string) {
      const { id: threadId } = await createChatThreadForUser({ userId });
      const id = crypto.randomUUID();
      const script = crypto.randomUUID();
      const job = crypto.randomUUID();
      const vm = "sl-c-" + crypto.randomUUID();
      const data = Buffer.from("print(" + JSON.stringify(userId) + ")");
      await db.query(
        "INSERT INTO chat_runs(id,thread_id,turn_id,input_json,input_digest,budget_minutes,status,started_at,deadline_at) VALUES($1,$2,gen_random_uuid(),$3,$4,30,'working',now(),now()+interval '30 min')",
        [id, threadId, { text: "Test saved code", compute: true }, "d".repeat(64)],
      );
      await db.query(
        `INSERT INTO chat_run_files(id,run_id,file_id,revision,filename,media_type,file_data,text_content)
           VALUES($1,$2,gen_random_uuid(),1,'check.py','text/x-python',$3,$4)`,
        [script, id, data, data.toString()],
      );
      await db.query(
        `INSERT INTO chat_run_actions(run_id,id,goal_version,batch,ordinal,call_id,tool,input_json,digest,effect,state,receipt_json)
           VALUES($1,$2,1,1,0,'private-call','run_tests',$3,'digest','draft','succeeded',$4)`,
        [
          id,
          job,
          { key: "do-not-export" },
          {
            kind: "compute-v1",
            status: "passed",
            summary: "Verified the result",
            script: { id: script, secret: "do-not-export" },
            inputs: [],
            checks: [{ stdout: userId }],
            exitCode: 0,
            stdout: userId,
            stderr: "",
            unrelated: "do-not-export",
          },
        ],
      );
      await db.query("INSERT INTO chat_sandbox_cleanup(name,run_id) VALUES($1,$2)", [vm, id]);
      const bucket = "sandbox:" + admissionLimits(userId).principal;
      await db.query(
        "INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES($1,now(),1)",
        [bucket],
      );
      return { userId, id, script, threadId, job, vm, data, bucket };
    }
    const a = await seed("job-owner-a"),
      b = await seed("job-owner-b");
    const data = await getAccountExportForUser(a.userId);
    expect(data.chatRunJobs).toMatchObject([
      { runId: a.id, id: a.job, exitCode: 0, stdout: a.userId, checks: 1, scriptVersion: a.script },
    ]);
    const archive = await unzip(
      createAccountExport({ userId: a.userId, data, exportedAt: new Date() }),
    );
    const jsonText = archive.get("signloop-export/chats.json")!.toString();
    expect(jsonText).toContain(a.job);
    for (const privateValue of [b.job, b.id, b.userId, a.vm, b.vm, "do-not-export", "private-call"])
      expect(jsonText).not.toContain(privateValue);
    expect(
      archive.get("signloop-export/files/chats/" + a.threadId + "/tasks/" + a.id + "/check.py"),
    ).toEqual(a.data);
    await deleteAccountForUser(a.userId);
    expect(
      (await db.query("SELECT id FROM chat_run_actions WHERE id=ANY($1::uuid[])", [[a.job, b.job]]))
        .rows,
    ).toEqual([{ id: b.job }]);
    expect(
      (
        await db.query("SELECT bucket FROM chat_request_budgets WHERE bucket=ANY($1::text[])", [
          [a.bucket, b.bucket],
        ])
      ).rows,
    ).toEqual([{ bucket: b.bucket }]);
    expect(
      (
        await db.query(
          "SELECT run_id,due_at<=clock_timestamp() AS due FROM chat_sandbox_cleanup WHERE name=$1",
          [a.vm],
        )
      ).rows,
    ).toEqual([{ run_id: null, due: true }]);
    expect(
      (await db.query("SELECT run_id FROM chat_sandbox_cleanup WHERE name=$1", [b.vm])).rows,
    ).toEqual([{ run_id: b.id }]);
    expect((await getAccountExportForUser(b.userId)).chatRunJobs).toMatchObject([{ id: b.job }]);
    await deleteChatThreadForUser(b);
    await db.query("DELETE FROM chat_sandbox_cleanup WHERE name=ANY($1::text[])", [[a.vm, b.vm]]);
    await db.query("DELETE FROM chat_request_budgets WHERE bucket=$1", [b.bucket]);
  });

  it("exports private document versions for one owner and queues only that owner's objects on deletion", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "signloop-objects-"));
    vi.stubEnv("LOCAL_STORAGE_PATH", root);
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
    vi.stubEnv("BLOB_STORE_ID", "");
    vi.stubEnv("BLOB_ACCESS", "private");
    vi.stubEnv("CHAT_TASK_FILES", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_OWNER_IDS", "object-owner-a,object-owner-b");
    const db = pool.current!;
    async function store(userId: string) {
      const { id: threadId } = await createChatThreadForUser({ userId });
      const text = ("Private document " + userId + "\n").repeat(4700);
      const data = Buffer.from(text);
      const id = crypto.randomUUID();
      const file = { id, name: "notes.md", mediaType: "text/markdown", size: data.length, text };
      await saveChatFileForUser({ userId, threadId, data, file });
      const row = (await db.query("SELECT storage_key FROM chat_file_objects WHERE thread_id=$1 AND version_id=$2", [threadId,id])).rows[0]!;
      return { id, threadId, userId, data, key: row.storage_key as string };
    }
    try {
      const a = await store("object-owner-a"), b = await store("object-owner-b");
      expect(await getChatFileForUser(b.userId,a.threadId,a.id)).toBeNull();
      expect(await getChatFileForUser(a.userId,b.threadId,a.id)).toBeNull();
      expect((await db.query("SELECT file_data FROM chat_files WHERE id=$1", [a.id])).rows[0].file_data).toBeNull();
      const data = await getAccountExportForUser(a.userId);
      expect(data.chatFiles).toMatchObject([{
        id: a.id, fileId: a.id, revision: 1, sizeBytes: a.data.length,
        digest: createHash("sha256").update(a.data).digest("hex"),
      }]);
      const entries = await unzip(createAccountExport({ userId: a.userId, data, exportedAt: new Date() }));
      expect(entries.get("signloop-export/files/chats/" + a.threadId + "/notes.md")).toEqual(a.data);
      expect(entries.get("signloop-export/chats.json")!.toString()).not.toContain(a.key);
      expect(JSON.stringify(data)).not.toContain(b.id);
      await deleteAccountForUser(a.userId);
      expect(await getChatFileForUser(a.userId,a.threadId,a.id)).toBeNull();
      expect((await getChatFileForUser(b.userId,b.threadId,b.id))?.data).toEqual(b.data);
      expect((await db.query("SELECT version_id FROM chat_file_objects WHERE version_id=ANY($1::uuid[])", [[a.id,b.id]])).rows).toEqual([{version_id:b.id}]);
      expect((await db.query("SELECT storage_key FROM storage_deletions WHERE storage_key=ANY($1::text[])", [[a.key,b.key]])).rows).toEqual([{storage_key:a.key}]);
      await deleteChatThreadForUser(b);
      expect((await db.query("SELECT id FROM storage_deletions WHERE storage_key=$1", [b.key])).rowCount).toBe(1);
      // Keep unrelated cleanup tests isolated from these two file paths.
      await db.query("DELETE FROM storage_deletions WHERE storage_key=ANY($1::text[])", [[a.key,b.key]]);
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(root, { recursive:true, force:true });
    }
  });

  it("persists visual inputs privately, restores them for follow-ups, and deletes their bytes with the chat", async () => {
    const thread = await createChatThreadForUser({ userId: "file-owner" });
    const image = { ...chatImage, id: crypto.randomUUID() };
    const data = Buffer.from(image.data, "base64");
    const saved = await saveChatFileForUser({ userId: "file-owner", threadId: thread.id, file: image, data });
    expect(saved).not.toHaveProperty("data");
    expect(await getChatDocumentsForUser("file-owner", thread.id, [image.id])).toEqual([image]);
    expect(await getChatDocumentsForUser("other", thread.id, [image.id])).toEqual([]);
    expect(await getChatFileForUser("other", thread.id, image.id)).toBeNull();
    await appendChatMessagesToThread({ userId: "file-owner", threadId: thread.id, messages: [
      { role: "user", content: "Describe", metadata: { files: [saved] } },
      { role: "assistant", content: "An image" },
    ] });
    expect((await getChatThreadByIdForUser("file-owner", thread.id))?.messages[0]?.files).toEqual([saved]);
    expect((await getRecentChatMessagesForThreadForUser("file-owner", thread.id, 10))?.[0]?.files).toEqual([saved]);
    expect((await getChatFileForUser("file-owner", thread.id, image.id))?.data).toEqual(data);
    const exported = await getAccountExportForUser("file-owner");
    expect(exported.chatFiles).toEqual(expect.arrayContaining([expect.objectContaining({ id: image.id, mediaType: "image/png" })]));
    await deleteChatThreadForUser({ userId: "file-owner", threadId: thread.id });
    expect(await getChatFileForUser("file-owner", thread.id, image.id)).toBeNull();
  });

  it("keeps chat uploads/downloads owner-scoped, transactional, and deleted with their thread", async () => {
    const thread = await createChatThreadForUser({ userId: "file-owner" });
    const document = { id: crypto.randomUUID(), name: "terms.txt", mediaType: "text/plain", size: 12, text: "Private text" };
    const saved = await saveChatFileForUser({ userId: "file-owner", threadId: thread.id, file: document, data: Buffer.from(document.text) });
    expect(saved?.url).toContain(document.id);
    expect(await saveChatFileForUser({ userId: "other", threadId: thread.id, file: { ...document, id: crypto.randomUUID() }, data: Buffer.from(document.text) })).toBeNull();
    expect(await getChatFileForUser("other", thread.id, document.id)).toBeNull();
    expect(await getChatDocumentsForUser("other", thread.id, [document.id])).toEqual([]);
    expect(await getChatDocumentsForUser("file-owner", thread.id, [document.id])).toEqual([document]);
    const generated = { ...document, id: crypto.randomUUID(), name: "summary.txt", text: "Summary", data: Buffer.from("Summary").toString("base64"), size: 7 };
    const download = { id: generated.id, name: generated.name, mediaType: generated.mediaType, size: generated.size, url: `/api/chat/threads/${thread.id}/files/${generated.id}` };
    await appendChatMessagesToThread({ userId: "file-owner", threadId: thread.id, generatedFiles: [generated], messages: [
      { role: "user", content: "Summarize", metadata: { files: [saved] } },
      { role: "assistant", content: "Here is your file.", metadata: { files: [download] } },
    ] });
    expect((await getChatFileForUser("file-owner", thread.id, generated.id))?.data.toString()).toBe("Summary");
    const visible = await getChatThreadByIdForUser("file-owner", thread.id);
    expect(visible?.messages[0]?.files).toEqual([saved]);
    expect(visible?.messages[1]?.files).toEqual([download]);
    expect(JSON.stringify(visible)).not.toContain(generated.data);
    // A download derived from stale contract evidence stays visible, but must not restore that
    // evidence to model context through read_file after the receipt has been invalidated.
    await appendChatMessagesToThread({ userId: "file-owner", threadId: thread.id, messages: [
      { role: "assistant", content: "Historical contract export", metadata: { files: [download], contractEvidenceInvalid: true } },
    ] });
    expect((await getChatThreadByIdForUser("file-owner", thread.id))?.messages.at(-1)?.files).toEqual([download]);
    expect((await getRecentChatMessagesForThreadForUser("file-owner", thread.id, 10))?.at(-1)?.files).toBeUndefined();
    const failed = { ...generated, id: crypto.randomUUID() };
    await expect(appendChatMessagesToThread({ userId: "file-owner", threadId: thread.id, generatedFiles: [failed], messages: [
      { role: "assistant", content: "Uncommitted", metadata: { cannotSerialize: 1n } },
    ] })).rejects.toThrow();
    expect(await getChatFileForUser("file-owner", thread.id, failed.id)).toBeNull();
    await deleteChatThreadForUser({ userId: "file-owner", threadId: thread.id });
    expect(await getChatFileForUser("file-owner", thread.id, document.id)).toBeNull();
    expect((await pool.current!.query("SELECT id FROM chat_files WHERE thread_id = $1", [thread.id])).rowCount).toBe(0);
  });

  beforeAll(async () => {
    const resolvedConnectionString = resolveTestDatabaseUrl(connectionString);
    pool.current = new Pool({ connectionString: resolvedConnectionString, max: 8 });
    const client = await pool.current.connect();
    try {
      await runMigrations(client);
      if (!isTestDatabasePremigrated()) {
        await runMigrations(client);
      }
      // Owner-rooted inserts require the owner's application_users row, as every signed-in
      // owner has (see deleteAccountForUser).
      await client.query(
        "INSERT INTO application_users(id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING",
        [TEST_OWNERS],
      );
    } finally {
      client.release();
    }
    process.env.SKIP_SCHEMA_BOOTSTRAP = "1";
  });
  afterAll(async () => {
    await pool.current?.end();
    delete process.env.SKIP_SCHEMA_BOOTSTRAP;
  });

  const contract = () =>
    createContractForUser({ userId: "owner", title: "Test" });

  it("removes only an owned, empty, idle thread during abandoned-draft cleanup", async () => {
    const thread = await createChatThreadForUser({ userId: "owner" });
    const discard = (userId: string) => deleteChatThreadForUser({
      userId, threadId: thread.id, onlyIfEmpty: true,
    });
    expect(await discard("another-owner")).toBe(false);
    const release = await claimGenerationOperation("owner", "chat", thread.id, 60);
    expect(release).toBeTypeOf("function");
    try {
      expect(await deleteChatThreadForUser({
        userId: "owner", threadId: thread.id.toUpperCase(), onlyIfEmpty: true,
      })).toBe(false);
      expect(await getChatThreadByIdForUser("owner", thread.id)).not.toBeNull();
    } finally {
      await release?.();
    }
    expect(await discard("owner")).toBe(true);
    expect(await getChatThreadByIdForUser("owner", thread.id)).toBeNull();
    expect(await discard("owner")).toBe(false);
  });

  it("preserves messages committed while empty-thread cleanup waits for the row lock", async () => {
    const thread = await createChatThreadForUser({ userId: "owner" });
    const writer = await pool.current!.connect();
    let cleanup: Promise<boolean> | undefined;
    try {
      await writer.query("BEGIN");
      await writer.query("SELECT id FROM chat_threads WHERE id = $1 FOR UPDATE", [thread.id]);
      await writer.query(
        "INSERT INTO chat_messages (thread_id, role, content, position) VALUES ($1, 'user', 'Keep this message', 1)",
        [thread.id],
      );
      cleanup = deleteChatThreadForUser({ userId: "owner", threadId: thread.id, onlyIfEmpty: true });
      await vi.waitFor(async () => {
        const lease = await pool.current!.query(
          "SELECT 1 FROM generation_operations WHERE entity_key = $1",
          [`chat:owner:${thread.id}`],
        );
        expect(lease.rowCount).toBe(1);
      });
      await writer.query("COMMIT");
      expect(await cleanup).toBe(false);
      const saved = await getChatThreadByIdForUser("owner", thread.id);
      expect(saved?.messages.map((message) => message.content)).toEqual(["Keep this message"]);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      await cleanup;
    }
    const release = await claimGenerationOperation("owner", "chat", thread.id, 60);
    expect(release).toBeTypeOf("function");
    await release?.();
  });
  const result = { risk_badge: "LOW", key_points: ["Example"] };
  async function analyse(id: string) {
    const snapshot = await getContractWithLatestAnalysisForUser("owner", id);
    return createAnalysisForContract({
      userId: "owner",
      contractId: id,
      expectedRevision: snapshot!.revision,
      riskBadge: "LOW",
      resultJson: result,
      llmProvider: "test",
      llmModel: "test",
    });
  }

  it("returns the active text's extraction warning in contract detail, owner-scoped and without the text", async () => {
    const item = await contract();
    const warning =
      "Page 2 has little or no selectable text and was not read; it may be a scanned image. Verify that page in the original before relying on the analysis.";
    const upload = {
      userId: "owner",
      contractId: item.id,
      projectId: null,
      title: "Test",
      fileName: "agreement.pdf",
      storageKey: `extraction-warning-${item.id}`,
      bucket: "test",
      contentType: "application/pdf",
      sizeBytes: 1727,
      extractionMethod: "pdf_parse",
      extractionConfidence: 66,
    };
    await saveContractUploadForUser({
      ...upload,
      text: "Readable clause text.",
      extractionWarning: warning,
    });

    const detail = await getContractByIdForUser("owner", item.id);
    expect(detail).toMatchObject({
      id: item.id,
      status: "DRAFT",
      extractionWarning: warning,
      analyses: [],
      analysesHasMore: false,
    });
    expect(detail).not.toHaveProperty("text");
    expect(await getContractByIdForUser("intruder", item.id)).toBeNull();

    // The text is write-once, so a clean re-upload is refused and the warning stays with it.
    expect(
      await saveContractUploadForUser({
        ...upload,
        storageKey: `${upload.storageKey}-clean`,
        text: "Replacement clause text.",
        extractionWarning: null,
      }),
    ).toBe("has_text");
    expect(
      (await getContractByIdForUser("owner", item.id))?.extractionWarning,
    ).toBe(warning);
  });

  it("returns analysis coverage counts in contract detail without the text, in code points", async () => {
    const item = await contract();
    const textless = await getContractByIdForUser("owner", item.id);
    expect(textless?.analysisCoverage).toEqual({
      characterCount: 0,
      sectionCount: 1,
      analysedSectionCount: 1,
      uncoveredFrom: null,
    });

    // At the limit in code points (twice that in UTF-16 units) is still one section.
    const oneSection = "😀".repeat(CONTRACT_ANALYSIS_LIMIT);
    await pool.current!.query("UPDATE contracts SET text_content = $1 WHERE id = $2", [oneSection, item.id]);
    expect((await getContractByIdForUser("owner", item.id))?.analysisCoverage).toEqual({
      characterCount: CONTRACT_ANALYSIS_LIMIT,
      sectionCount: 1,
      analysedSectionCount: 1,
      uncoveredFrom: null,
    });

    const clause = (n: number) => `${n}. Clause ${n} ${"😀".repeat(4_000)} terms.\n\n`;
    const long = Array.from({ length: 80 }, (_, i) => clause(i + 1)).join("");
    await pool.current!.query("UPDATE contracts SET text_content = $1 WHERE id = $2", [long, item.id]);
    const detail = await getContractByIdForUser("owner", item.id);
    const segments = contractAnalysisSegments(long);
    expect(segments.length).toBeGreaterThan(MAX_ANALYSED_SECTIONS);
    expect(detail?.analysisCoverage).toEqual({
      characterCount: Array.from(long).length,
      sectionCount: segments.length,
      analysedSectionCount: MAX_ANALYSED_SECTIONS,
      uncoveredFrom: segments[MAX_ANALYSED_SECTIONS]!.start,
    });
    const body = JSON.stringify(detail);
    expect(body).not.toContain("Clause");
    expect(body).not.toContain("😀");
    for (const key of ["text", "textContent", "sectionedText", "characterCount"]) {
      expect(detail).not.toHaveProperty(key);
    }
    expect(await getContractByIdForUser("intruder", item.id)).toBeNull();
  });

  it("confirms, changes, and clears a contract's jurisdiction for its owner only", async () => {
    const item = await contract();
    expect(await getContractByIdForUser("owner", item.id)).toMatchObject({
      confirmedJurisdiction: null,
      jurisdictionConfirmedAt: null,
    });
    const before = await getContractWithLatestAnalysisForUser("owner", item.id);
    expect(before?.confirmedJurisdiction).toBeNull();

    expect(
      await setContractJurisdictionForUser({ userId: "intruder", contractId: item.id, jurisdiction: "Quebec" }),
    ).toBeNull();
    const confirmed = await setContractJurisdictionForUser({ userId: "owner", contractId: item.id, jurisdiction: "Ontario" });
    expect(confirmed).toMatchObject({ confirmedJurisdiction: "Ontario" });
    expect(confirmed?.jurisdictionConfirmedAt).toBeTruthy();
    expect(await getContractByIdForUser("owner", item.id)).toMatchObject({ confirmedJurisdiction: "Ontario" });
    expect(await getContractByIdForUser("intruder", item.id)).toBeNull();
    // The next analysis reads it, and confirming does not move the analysis revision.
    const after = await getContractWithLatestAnalysisForUser("owner", item.id);
    expect(after).toMatchObject({ confirmedJurisdiction: "Ontario", revision: before!.revision });

    expect(
      await setContractJurisdictionForUser({ userId: "owner", contractId: item.id, jurisdiction: "England and Wales" }),
    ).toMatchObject({ confirmedJurisdiction: "England and Wales" });
    expect(
      await setContractJurisdictionForUser({ userId: "owner", contractId: item.id, jurisdiction: null }),
    ).toEqual({ confirmedJurisdiction: null, jurisdictionConfirmedAt: null });

    // Migration 019 bounds the value and keeps it paired with its confirmation time.
    await expect(
      pool.current!.query("UPDATE contracts SET confirmed_jurisdiction = $2, jurisdiction_confirmed_at = now() WHERE id = $1", [item.id, "x".repeat(101)]),
    ).rejects.toThrow(/check constraint/);
    await expect(
      pool.current!.query("UPDATE contracts SET confirmed_jurisdiction = 'Ontario' WHERE id = $1", [item.id]),
    ).rejects.toThrow(/contracts_jurisdiction_confirmation_check/);
  });

  it("confirms, changes, and clears the party the owner is, only from the latest analysis's parties", async () => {
    const item = await contract();
    expect(await getContractByIdForUser("owner", item.id)).toMatchObject({
      confirmedParty: null,
      partyConfirmedAt: null,
    });
    // With no analysis there is nothing to pick from.
    expect(
      await setContractPartyForUser({ userId: "owner", contractId: item.id, party: "Example Studio Ltd" }),
    ).toEqual({ status: "not_listed" });

    const first = await createAnalysisForContract({
      userId: "owner",
      contractId: item.id,
      expectedRevision: (await getContractWithLatestAnalysisForUser("owner", item.id))!.revision,
      riskBadge: "LOW",
      resultJson: { risk_badge: "LOW", parties: [" Example Studio Ltd ", "Client Co", "Unknown"] },
      llmProvider: "test",
      llmModel: "test",
    });
    expect(first.id).toBeTruthy();
    const before = await getContractWithLatestAnalysisForUser("owner", item.id);

    // Another user's contract looks missing, and nothing is stored for it.
    expect(
      await setContractPartyForUser({ userId: "intruder", contractId: item.id, party: "Client Co" }),
    ).toEqual({ status: "not_found" });
    expect(
      await setContractPartyForUser({ userId: "intruder", contractId: item.id, party: null }),
    ).toEqual({ status: "not_found" });
    // Only an exact parties entry (compared after trimming), never a placeholder or a variant.
    for (const party of ["Unknown", "client co", "Example Studio"]) {
      expect(await setContractPartyForUser({ userId: "owner", contractId: item.id, party })).toEqual({
        status: "not_listed",
      });
    }
    expect(await getContractByIdForUser("owner", item.id)).toMatchObject({ confirmedParty: null });

    const saved = await setContractPartyForUser({
      userId: "owner",
      contractId: item.id,
      party: "Example Studio Ltd",
    });
    expect(saved).toMatchObject({ status: "saved", confirmedParty: "Example Studio Ltd" });
    expect(saved.status === "saved" && saved.partyConfirmedAt).toBeTruthy();
    expect(await getContractByIdForUser("owner", item.id)).toMatchObject({
      confirmedParty: "Example Studio Ltd",
    });
    // Confirming does not move the analysis revision, and the analysis never reads it.
    const after = await getContractWithLatestAnalysisForUser("owner", item.id);
    expect(after?.revision).toBe(before!.revision);
    expect(after).not.toHaveProperty("confirmedParty");
    const { rows: updated } = await pool.current!.query(
      "SELECT updated_at FROM contracts WHERE id = $1",
      [item.id],
    );
    expect(new Date(updated[0].updated_at).toISOString()).toBe(new Date(before!.updatedAt).toISOString());

    expect(
      await setContractPartyForUser({ userId: "owner", contractId: item.id, party: "Client Co" }),
    ).toMatchObject({ status: "saved", confirmedParty: "Client Co" });
    expect(
      await setContractPartyForUser({ userId: "owner", contractId: item.id, party: null }),
    ).toEqual({ status: "saved", confirmedParty: null, partyConfirmedAt: null });

    // A re-analysis that renames the parties: the old name can no longer be confirmed.
    await createAnalysisForContract({
      userId: "owner",
      contractId: item.id,
      expectedRevision: (await getContractWithLatestAnalysisForUser("owner", item.id))!.revision,
      riskBadge: "LOW",
      resultJson: { risk_badge: "LOW", parties: ["Example Studio Limited"] },
      llmProvider: "test",
      llmModel: "test",
    });
    expect(
      await setContractPartyForUser({ userId: "owner", contractId: item.id, party: "Client Co" }),
    ).toEqual({ status: "not_listed" });
    expect(
      await setContractPartyForUser({ userId: "owner", contractId: item.id, party: "Example Studio Limited" }),
    ).toMatchObject({ status: "saved", confirmedParty: "Example Studio Limited" });

    // Migration 027 bounds the value and keeps it paired with its confirmation time.
    await expect(
      pool.current!.query("UPDATE contracts SET confirmed_party = $2, party_confirmed_at = now() WHERE id = $1", [item.id, "x".repeat(201)]),
    ).rejects.toThrow(/check constraint/);
    await expect(
      pool.current!.query("UPDATE contracts SET confirmed_party = 'Client Co', party_confirmed_at = NULL WHERE id = $1", [item.id]),
    ).rejects.toThrow(/contracts_party_confirmation_check/);
    await expect(
      pool.current!.query("UPDATE contracts SET confirmed_party = NULL, party_confirmed_at = now() WHERE id = $1", [item.id]),
    ).rejects.toThrow(/contracts_party_confirmation_check/);
    const { rows: migrations } = await pool.current!.query(
      "SELECT filename FROM schema_migrations WHERE filename = '027_contract_confirmed_party.sql'",
    );
    expect(migrations).toHaveLength(1);
  });

  it("serves bounded source pages with Unicode/hash agreement and owner isolation", async () => {
    const item = await contract();
    const text = "😀e\u0301東京" + "x".repeat(20000) + "TAIL FEE";
    await pool.current!.query(
      "UPDATE contracts SET text_content = $1, extraction_warning = 'Missing scanned pages' WHERE id = $2",
      [text, item.id],
    );
    const revision = contractSourceRevision(text);
    const first = await getContractSourceForUser({
      userId: "owner",
      contractId: item.id,
      offset: 0,
      revision: null,
    });
    expect(first?.revision).toBe(revision);
    expect(first?.totalCharacters).toBe(Array.from(text).length);
    expect(Array.from(first!.text!)).toHaveLength(6000);
    expect(first?.extractionWarning).toBe("Missing scanned pages");
    const second = await getContractSourceForUser({
      userId: "owner",
      contractId: item.id,
      offset: 6000,
      revision,
    });
    expect(second?.text).toBe(Array.from(text).slice(6000, 12000).join(""));
    expect(
      await getContractSourceForUser({
        userId: "intruder",
        contractId: item.id,
        offset: 0,
        revision,
      }),
    ).toBeNull();
    expect(
      (
        await getContractSourceForUser({
          userId: "owner",
          contractId: item.id,
          offset: 0,
          revision: contractSourceRevision("wrong"),
        })
      )?.text,
    ).toBeNull();
  });

  it("preserves JSON receipts through status/context updates but rejects replacement and deleted sources", async () => {
    const project = await createProjectForUser({
      userId: "owner",
      title: "Source test",
    });
    const item = await createContractForUser({
      userId: "owner",
      title: "Source test",
      projectId: project.id,
    });
    const text = "😀 Original fee clause.";
    await pool.current!.query(
      "UPDATE contracts SET text_content = $1 WHERE id = $2",
      [text, item.id],
    );
    const before = await getContractWithLatestAnalysisForUser("owner", item.id);
    const resultJson = attachAnalysisSources(
      {
        red_flags: [
          { evidence: { quote: "Original fee clause.", segment: "full" } },
        ],
      },
      item.id,
      text,
    );
    const saved = await createAnalysisForContract({
      userId: "owner",
      contractId: item.id,
      expectedRevision: before!.revision,
      riskBadge: "LOW",
      resultJson,
      llmProvider: "test",
      llmModel: "test",
    });
    const read = await getAnalysisForUser("owner", item.id, saved.id);
    const citation = citationForReport(read?.resultJson, item.id, 0)!;
    const input = {
      userId: "owner",
      contractId: item.id,
      analysisId: saved.id,
      offset: 0,
      revision: citation.revision,
      citation,
    };
    expect((await getContractSourceForUser(input))?.highlightMatches).toBe(
      true,
    );
    await pool.current!.query(
      "INSERT INTO context_documents(project_id, title, extracted_text) VALUES ($1, 'Changed context', 'context')",
      [project.id],
    );
    expect((await getContractSourceForUser(input))?.highlightMatches).toBe(
      true,
    );
    const snapshot = await getContractWithLatestAnalysisForUser(
      "owner",
      item.id,
    );
    // Uploads no longer replace text; this is a contract overwritten before they were write-once.
    await pool.current!.query(
      "UPDATE contracts SET text_content = $1, status = 'DRAFT', updated_at = clock_timestamp() WHERE id = $2",
      ["Replacement fee clause.", item.id],
    );
    const changed = await getContractSourceForUser(input);
    expect(changed?.text).toBeNull();
    expect(changed?.highlightMatches).toBe(false);
    expect(
      (await getAnalysisForUser("owner", item.id, saved.id))?.resultJson,
    ).toEqual(resultJson);
    await expect(
      createAnalysisForContract({
        userId: "owner",
        contractId: item.id,
        expectedRevision: snapshot!.revision,
        riskBadge: "LOW",
        resultJson,
        llmProvider: "test",
        llmModel: "test",
      }),
    ).rejects.toThrow(/changed/i);
    await deleteContractForUser({ userId: "owner", contractId: item.id });
    expect(await getContractSourceForUser(input)).toBeNull();
    expect(await getAnalysisForUser("owner", item.id, saved.id)).toBeNull();
  });

  it("rechecks report existence, highlights quotes from a section of a long contract, and rejects mismatched spans", async () => {
    const item = await contract();
    const renewal =
      "9.2 Renewal. This Agreement renews automatically unless notice is given 60 days before renewal.\n";
    const text = "x".repeat(10000) + "\n" + renewal + "x".repeat(10000) + "END";
    await pool.current!.query(
      "UPDATE contracts SET text_content = $1 WHERE id = $2",
      [text, item.id],
    );
    const snapshot = await getContractWithLatestAnalysisForUser("owner", item.id);
    const saved = await createAnalysisForContract({
      userId: "owner",
      contractId: item.id,
      expectedRevision: snapshot!.revision,
      riskBadge: "LOW",
      resultJson: attachAnalysisSources(
        {
          red_flags: [
            { evidence: { quote: "renews automatically", segment: "section-2" } },
          ],
        },
        item.id,
        text,
      ),
      llmProvider: "test",
      llmModel: "test",
    });
    const revision = contractSourceRevision(text);
    const base = {
      userId: "owner",
      contractId: item.id,
      analysisId: saved.id,
      offset: 0,
      revision,
    };
    const stored = await getAnalysisForUser("owner", item.id, saved.id);
    const citation = citationForReport(stored?.resultJson, item.id, 0)!;
    expect(citation).toMatchObject({
      quote: "renews automatically",
      start: text.indexOf("renews automatically"),
    });
    expect(
      (await getContractSourceForUser({ ...base, citation }))?.highlightMatches,
    ).toBe(true);
    expect(
      (
        await getContractSourceForUser({
          ...base,
          citation: { ...citation, quote: "renews annually....." },
        })
      )?.highlightMatches,
    ).toBe(false);
    expect(
      (
        await getContractSourceForUser({
          ...base,
          citation: { ...citation, start: 0, end: citation.end - citation.start },
        })
      )?.highlightMatches,
    ).toBe(false);
    expect(
      (
        await getContractSourceForUser({
          ...base,
          citation: {
            ...citation,
            quote: "END",
            start: text.length - 3,
            end: text.length,
          },
        })
      )?.highlightMatches,
    ).toBe(true);
    await deleteAnalysisForContract({
      userId: "owner",
      contractId: item.id,
      analysisId: saved.id,
    });
    expect(await getContractSourceForUser(base)).toBeNull();
    expect(
      (await getContractSourceForUser({ ...base, analysisId: undefined }))
        ?.revision,
    ).toBe(revision);
  });

  it("saves the first generated chat title atomically and preserves it on later turns", async () => {
    const thread = await createChatThreadForUser({ userId: "title-owner" });
    const messages = [
      { role: "user" as const, content: "Explain renewal" },
      { role: "assistant" as const, content: "Renewal extends the term." },
    ];
    await expect(
      appendChatMessagesToThread({
        userId: "intruder",
        threadId: thread.id,
        messages,
        generatedTitle: "Wrong owner",
      }),
    ).rejects.toThrow();
    expect(
      (await getChatThreadByIdForUser("title-owner", thread.id))?.title,
    ).toBe("New chat");

    await appendChatMessagesToThread({
      userId: "title-owner",
      threadId: thread.id,
      messages,
      generatedTitle: "Lease Renewal Terms",
    });
    const saved = await getChatThreadByIdForUser("title-owner", thread.id);
    expect(saved?.title).toBe("Lease Renewal Terms");
    expect(saved?.messages).toHaveLength(2);

    await appendChatMessagesToThread({
      userId: "title-owner",
      threadId: thread.id,
      messages,
      generatedTitle: "Another topic",
    });
    expect(
      (await getChatThreadByIdForUser("title-owner", thread.id))?.title,
    ).toBe("Lease Renewal Terms");
  });

  it("reads a chat's contract focus from its earliest focused turn, owner-scoped, and drops it once the contract is deleted", async () => {
    const userId = "focus-owner";
    const item = await createContractForUser({ userId, title: "Office lease" });
    await setContractJurisdictionForUser({ userId, contractId: item.id, jurisdiction: "Ontario" });
    // Chat can read the party through get_analysis. The focus records omit it.
    await pool.current!.query(
      "UPDATE contracts SET confirmed_party = 'Example Studio Ltd', party_confirmed_at = now() WHERE id = $1",
      [item.id],
    );
    const other = await createContractForUser({ userId, title: "Other" });
    const foreign = await createContractForUser({ userId: "focus-intruder", title: "Not yours" });

    expect(await getChatFocusContractForUser(userId, item.id)).toEqual({
      id: item.id, title: "Office lease", confirmedJurisdiction: "Ontario",
    });
    // Another user's contract and a missing one look the same.
    expect(await getChatFocusContractForUser(userId, foreign.id)).toBeNull();
    expect(await getChatFocusContractForUser("focus-intruder", item.id)).toBeNull();
    expect(await getChatFocusContractForUser(userId, crypto.randomUUID())).toBeNull();

    const thread = await createChatThreadForUser({ userId });
    expect(await getChatThreadFocusForUser(userId, thread.id)).toBeNull();
    const quoteChecks = {
      contractId: item.id,
      revision: `sha256:${"d".repeat(64)}`,
      checks: [
        { quote: "Either party may end this lease early", status: "found" },
        { quote: "The tenant may leave at any time", status: "not_found" },
      ],
    };
    await appendChatMessagesToThread({ userId, threadId: thread.id, messages: [
      { role: "user", content: "Can I end this early?", metadata: { focusContractId: item.id } },
      { role: "assistant", content: "Clause 9 allows it.", metadata: { quoteChecks } },
    ] });
    // A focused reply's quotation checks are stored in its metadata and come back with history.
    const [, checkedReply] = (await getChatThreadByIdForUser(userId, thread.id))!.messages;
    expect(checkedReply).toMatchObject({ role: "assistant", quoteChecks });
    // A later turn naming another id never replaces the stored focus.
    await appendChatMessagesToThread({ userId, threadId: thread.id, messages: [
      { role: "user", content: "And the deposit?", metadata: { focusContractId: other.id } },
      { role: "assistant", content: "Clause 5." },
    ] });
    expect(await getChatThreadFocusForUser(userId, thread.id)).toEqual({
      contractId: item.id,
      contract: { id: item.id, title: "Office lease", confirmedJurisdiction: "Ontario" },
    });
    // The thread is the owner's: another user sees no focus.
    expect(await getChatThreadFocusForUser("focus-intruder", thread.id)).toBeNull();

    // A thread whose stored id names another user's contract never reveals that contract.
    const forged = await createChatThreadForUser({ userId });
    await appendChatMessagesToThread({ userId, threadId: forged.id, messages: [
      { role: "user", content: "Hello", metadata: { focusContractId: foreign.id } },
    ] });
    expect(await getChatThreadFocusForUser(userId, forged.id)).toEqual({ contractId: foreign.id, contract: null });

    // Deleting the contract keeps the thread readable and its focus id, without the contract.
    await deleteContractForUser({ userId, contractId: item.id });
    expect(await getChatThreadFocusForUser(userId, thread.id)).toEqual({ contractId: item.id, contract: null });
    expect((await getChatThreadByIdForUser(userId, thread.id))?.messages).toHaveLength(4);
  });

  it("stores a retried chat turn once and finds it only in its owner's thread", async () => {
    const userId = "turn-owner";
    const thread = await createChatThreadForUser({ userId });
    await appendChatMessagesToThread({ userId, threadId: thread.id, messages: [
      { role: "user", content: "An earlier question" },
      { role: "assistant", content: "An earlier answer" },
    ] });
    const turnId = crypto.randomUUID();
    const download = (id: string, text: string) => ({
      id, name: "summary.txt", mediaType: "text/plain", size: text.length, text,
      data: Buffer.from(text).toString("base64"),
    });
    const turn = (answer: string, file: ReturnType<typeof download>) =>
      appendChatMessagesToThread({ userId, threadId: thread.id, turnId, generatedFiles: [file], messages: [
        { role: "user", content: "Summarize the fees" },
        { role: "assistant", content: answer, metadata: { files: [{ id: file.id, name: file.name, mediaType: file.mediaType, size: file.size, url: `/api/chat/threads/${thread.id}/files/${file.id}` }] } },
      ] });

    const first = await turn("Fees are 2%.", download(crypto.randomUUID(), "First"));
    expect(first.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(await getChatTurnByTurnId(userId, thread.id, turnId)).toEqual(first);

    // A retry that raced past the route's check returns the saved pair and writes nothing,
    // including its own generated download.
    const retriedFile = download(crypto.randomUUID(), "Second");
    expect(await turn("Fees are 3%.", retriedFile)).toEqual(first);
    expect((await getChatThreadByIdForUser(userId, thread.id))?.messages.map((message) => message.content))
      .toEqual(["An earlier question", "An earlier answer", "Summarize the fees", "Fees are 2%."]);
    expect(await getChatFileForUser(userId, thread.id, retriedFile.id)).toBeNull();

    // Two attempts at once serialize on the thread lock and still store one pair.
    const racedTurnId = crypto.randomUUID();
    const raced = await Promise.all([1, 2].map((attempt) =>
      appendChatMessagesToThread({ userId, threadId: thread.id, turnId: racedTurnId, messages: [
        { role: "user", content: "Any penalties?" },
        { role: "assistant", content: `Attempt ${attempt}` },
      ] }),
    ));
    expect(raced[0]).toEqual(raced[1]);
    expect((await getChatThreadByIdForUser(userId, thread.id))?.messages).toHaveLength(6);

    // Lookups are scoped by owner and thread, and need the saved reply, not just the question.
    const intruderThread = await createChatThreadForUser({ userId: "turn-intruder" });
    await appendChatMessagesToThread({ userId: "turn-intruder", threadId: intruderThread.id, turnId, messages: [
      { role: "user", content: "Same id, other owner" },
      { role: "assistant", content: "Their own answer" },
    ] });
    expect(await getChatTurnByTurnId("turn-intruder", thread.id, turnId)).toBeNull();
    expect(await getChatTurnByTurnId(userId, intruderThread.id, turnId)).toBeNull();
    expect((await getChatTurnByTurnId("turn-intruder", intruderThread.id, turnId))?.[1]?.content)
      .toBe("Their own answer");
    const unanswered = crypto.randomUUID();
    await appendChatMessagesToThread({ userId, threadId: thread.id, turnId: unanswered, messages: [
      { role: "user", content: "A question with no saved reply" },
    ] });
    expect(await getChatTurnByTurnId(userId, thread.id, unanswered)).toBeNull();
    expect(await getChatTurnByTurnId(userId, thread.id, crypto.randomUUID())).toBeNull();

    // The id lives in existing metadata, so export still reads every message.
    const exported = await getAccountExportForUser(userId);
    expect(exported.chatMessages.filter((message) => message.threadId === thread.id)).toHaveLength(7);
  });

  it("keeps an interrupted turn readable, retries it into one finished turn, and exports and deletes it", async () => {
    const userId = "interrupted-turn-owner";
    const thread = await createChatThreadForUser({ userId });
    const [, earlier] = await appendChatMessagesToThread({ userId, threadId: thread.id, messages: [
      { role: "user", content: "An earlier question" },
      { role: "assistant", content: `An earlier answer ![Generated image](data:image/png;base64,${chatImage.data})` },
    ] });
    const earlierImage = earlier!.content.match(/!\[Generated image\]\([^)]+\)/)![0];
    const turnId = crypto.randomUUID();
    const interrupted = { interrupted: true, interruptedReason: "stopped" };
    // The partial reply carries a generated image, which is stored as an attachment.
    await appendChatMessagesToThread({ userId, threadId: thread.id, turnId, messages: [
      { role: "user", content: "Summarize the fees" },
      {
        role: "assistant",
        // Its own new image, plus a repeat of the earlier answer's image link.
        content: `Fees are ![Generated image](data:image/png;base64,${chatImage.data}) as in ${earlierImage}`,
        metadata: interrupted,
      },
    ] });
    const attachments = async () =>
      Number((await pool.current!.query(
        "SELECT count(*) AS n FROM chat_attachments WHERE thread_id = $1", [thread.id],
      )).rows[0].n);
    expect(await attachments()).toBe(2);

    // Reloading shows the question and partial answer, marked; it is not a saved answer to replay.
    expect(await getChatTurnByTurnId(userId, thread.id, turnId)).toBeNull();
    const shown = (await getChatThreadByIdForUser(userId, thread.id))!.messages;
    expect(shown.map(({ role, turnId: id, interrupted: reason }) => ({ role, id, reason }))).toEqual([
      { role: "user", id: undefined, reason: undefined },
      { role: "assistant", id: undefined, reason: undefined },
      { role: "user", id: turnId, reason: undefined },
      { role: "assistant", id: undefined, reason: "stopped" },
    ]);
    const history = (await getRecentChatMessagesForThreadForUser(userId, thread.id, 10))!;
    expect(history.at(-2)?.turnId).toBe(turnId);
    expect(history.at(-1)?.interrupted).toBe("stopped");

    // Account export includes the interrupted turn through the existing path.
    const exported = (await getAccountExportForUser(userId)).chatMessages
      .filter((message) => message.threadId === thread.id);
    expect(exported).toHaveLength(4);
    expect(exported[3]).toMatchObject({ role: "assistant", interrupted: "stopped" });

    // Two retries racing on the thread lock leave exactly one question and one finished answer.
    const raced = await Promise.all([1, 2].map((attempt) =>
      appendChatMessagesToThread({ userId, threadId: thread.id, turnId, messages: [
        { role: "user", content: "Summarize the fees" },
        { role: "assistant", content: `Fees are 2% (attempt ${attempt}).` },
      ] }),
    ));
    expect(raced[0]).toEqual(raced[1]);
    const retried = (await getChatThreadByIdForUser(userId, thread.id))!.messages;
    expect(retried.map((message) => message.content)).toEqual([
      "An earlier question", earlier!.content, "Summarize the fees", raced[0]![1]!.content,
    ]);
    expect(retried.some((message) => message.interrupted)).toBe(false);
    // The partial reply's own image is gone; the earlier answer's image it repeated is kept.
    expect(await attachments()).toBe(1);
    const earlierImageId = earlierImage.match(/images\/([0-9a-f-]{36})\)/)![1]!;
    expect(await getChatImageForUser(userId, thread.id, earlierImageId)).not.toBeNull();
    expect(await getChatTurnByTurnId(userId, thread.id, turnId)).toEqual(raced[0]);

    // A late interrupted save of a turn that has since finished writes nothing.
    expect(await appendChatMessagesToThread({ userId, threadId: thread.id, turnId, messages: [
      { role: "user", content: "Summarize the fees" },
      { role: "assistant", content: "Fees", metadata: interrupted },
    ] })).toEqual(raced[0]);

    // A turn cut off before any reply text keeps the question alone, marked, until it is retried.
    const unanswered = crypto.randomUUID();
    await appendChatMessagesToThread({ userId, threadId: thread.id, turnId: unanswered, messages: [
      { role: "user", content: "Any penalties?", metadata: { ...interrupted, interruptedReason: "error" } },
    ] });
    expect(await getChatTurnByTurnId(userId, thread.id, unanswered)).toBeNull();
    expect((await getChatThreadByIdForUser(userId, thread.id))!.messages.at(-1))
      .toMatchObject({ content: "Any penalties?", turnId: unanswered, interrupted: "error" });
    await appendChatMessagesToThread({ userId, threadId: thread.id, turnId: unanswered, messages: [
      { role: "user", content: "Any penalties?" },
      { role: "assistant", content: "No penalties apply." },
    ] });
    const final = (await getChatThreadByIdForUser(userId, thread.id))!.messages;
    expect(final.map((message) => message.content).slice(-2)).toEqual(["Any penalties?", "No penalties apply."]);
    expect(final).toHaveLength(6);
    expect(final.some((message) => message.interrupted)).toBe(false);

    // A save its caller abandoned rolls back, whether it is stopped before it starts or just
    // before it would commit.
    const abandoned = crypto.randomUUID();
    const save = (signal: AbortSignal) =>
      appendChatMessagesToThread({ userId, threadId: thread.id, turnId: abandoned, signal, messages: [
        { role: "user", content: "Abandoned question", metadata: interrupted },
      ] });
    await expect(save(AbortSignal.abort(new Error("gave up")))).rejects.toThrow("gave up");
    let checks = 0;
    const abortsBeforeCommit = {
      throwIfAborted() {
        if (++checks === 2) throw new Error("gave up before commit");
      },
    } as AbortSignal;
    await expect(save(abortsBeforeCommit)).rejects.toThrow("gave up before commit");
    expect(checks).toBe(2);
    expect((await getChatThreadByIdForUser(userId, thread.id))!.messages).toHaveLength(6);

    // Account deletion removes interrupted turns along with every other message.
    await appendChatMessagesToThread({ userId, threadId: thread.id, turnId: crypto.randomUUID(), messages: [
      { role: "user", content: "One more", metadata: interrupted },
    ] });
    await deleteAccountForUser(userId, { keepLogin: true });
    expect(Number((await pool.current!.query(
      "SELECT count(*) AS n FROM chat_messages WHERE thread_id = $1", [thread.id],
    )).rows[0].n)).toBe(0);
  });

  it("preserves custom titles and saves replies even when title generation failed", async () => {
    const custom = await createChatThreadForUser({
      userId: "owner",
      title: "My contract",
    });
    const untitled = await createChatThreadForUser({ userId: "owner" });
    for (const [thread, generatedTitle] of [
      [custom, "Generated name"],
      [untitled, null],
    ] as const) {
      await appendChatMessagesToThread({
        userId: "owner",
        threadId: thread.id,
        generatedTitle,
        messages: [
          { role: "user", content: "Hello" },
          { role: "assistant", content: "Hi" },
        ],
      });
      const saved = await getChatThreadByIdForUser("owner", thread.id);
      expect(saved?.title).toBe(thread.title);
      expect(saved?.messages).toHaveLength(2);
    }
    await appendChatMessagesToThread({
      userId: "owner",
      threadId: untitled.id,
      generatedTitle: "Late competing title",
      messages: [{ role: "user", content: "Another turn" }],
    });
    expect((await getChatThreadByIdForUser("owner", untitled.id))?.title).toBe(
      "New chat",
    );
  });

  it("round-trips two signed approval batches through the chat route, SDK and PostgreSQL", async () => {
    // Use the offline Responses API replay, but keep the real history, admission, lease and writes.
    const { createModelReplay } = await import("../evals/agent/model-replay");
    const { REPLAY_BASE_URL } = await import("../evals/transport");
    const { REPLAY_MODEL } = await import("../evals/harness");
    const userId = "approval-owner";
    const thread = await createChatThreadForUser({ userId, title: "Studio agreement" });
    const { id: contractId } = await createContractForUser({ userId, title: "Studio agreement" });
    const text = "The Client pays a booking fee.";
    const question = "Is the booking fee refundable?";
    await pool.current!.query("UPDATE contracts SET text_content = $1 WHERE id = $2", [text, contractId]);
    const analysis = await createAnalysisForContract({
      userId,
      contractId,
      expectedRevision: (await getContractWithLatestAnalysisForUser(userId, contractId))!.revision,
      riskBadge: "LOW",
      resultJson: attachAnalysisSources(
        {
          parties: ["Studio", "The Client"],
          next_actions: { questions_to_ask: [question], email_templates: [] },
        },
        contractId,
        text,
      ),
      llmProvider: "test",
      llmModel: "test",
    });
    const itemKey = questionDecisionKey(question);
    const target = { contractId, expectedUpdatedAt: null };
    const replay = createModelReplay([
      {
        tool_calls: [
          { name: "get_analysis", input: { contractId } },
          { name: "get_notes", input: { contractId } },
          { name: "list_decisions", input: { contractId } },
          { name: "create_file", input: { name: "Follow up", format: "txt", content: question } },
        ],
      },
      {
        tool_calls: [
          {
            name: "record_decision",
            input: { ...target, analysisId: analysis.id, itemKey, state: "open", reason: "Ask the studio." },
          },
          { name: "save_notes", input: { ...target, acceptanceReasons: "", openQuestions: question } },
        ],
      },
      {
        expect: { input_includes: ['"status":"saved"'] },
        tool_calls: [
          { name: "set_party", input: { ...target, party: "The Client" } },
          { name: "set_jurisdiction", input: { ...target, jurisdiction: "  New   York " } },
        ],
      },
      { text: "Saved your decision, notes and party. I left jurisdiction unchanged." },
    ]);
    // The suite has already imported model settings. Reload them with offline endpoints.
    vi.resetModules();
    vi.stubGlobal("fetch", replay.fetch);
    vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", "integration-test-only-key");
    vi.stubEnv("PRIMARY_LLM_BASE_URL", REPLAY_BASE_URL);
    vi.stubEnv("PRIMARY_LLM_MODEL", REPLAY_MODEL);
    vi.stubEnv("PRIMARY_LLM_API_KEY", "offline");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubEnv("LANGFUSE_PUBLIC_KEY", "");
    vi.stubEnv("LANGFUSE_SECRET_KEY", "");
    vi.doMock("@/lib/auth", () => ({ auth: async () => ({ userId }) }));
    vi.doMock("@/lib/chat-title", () => ({ generateChatTitle: async () => null }));
    vi.doMock("@/lib/model-settings", async (original) => ({
      ...(await original<typeof import("./model-settings")>()),
      getModelAvailabilitySnapshot: async () => ({
        availablePrimaryModels: [REPLAY_MODEL],
        availableImageInputModels: [],
        imageGenerationAvailable: false,
      }),
    }));
    try {
      const { POST } = await import("@/app/api/chat/route");
      const send = (body: Record<string, unknown>) =>
        POST(
          new Request("http://localhost/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ threadId: thread.id, ...body }),
          }),
        );
      const answer = (approvalId: string, approved = true) => send({ approval: { approvalId, approved } });
      const latest = async () => (await getChatThreadByIdForUser(userId, thread.id))!.messages.at(-1)!;
      const first = await send({
        turnId: crypto.randomUUID(),
        messages: [
          {
            role: "user",
            content: "Make a follow-up file, save my notes and decision, and set my party and jurisdiction.",
          },
        ],
      });
      expect(first.status, JSON.stringify(replay.violations)).toBe(200);
      const paused = await latest();
      expect(paused.files).toHaveLength(1);
      const decision = paused.pendingApprovals!.find((item) => item.tool === "record_decision")!;
      const notes = paused.pendingApprovals!.find((item) => item.tool === "save_notes")!;
      expect(decision.input.itemLabel).toBe(question);
      expect((await answer(decision.approvalId)).status).toBe(200);
      expect(await listClarifyDecisionsForUser(userId, contractId)).toEqual([]);
      expect((await answer(notes.approvalId)).status).toBe(200);
      expect(await getContractNotesForUser(userId, contractId)).toMatchObject({ openQuestions: question });
      expect(await listClarifyDecisionsForUser(userId, contractId)).toMatchObject([
        { itemKey, state: "open", itemLabel: question },
      ]);
      expect((await answer(notes.approvalId)).status).toBe(409);
      const next = await latest();
      const party = next.pendingApprovals!.find((item) => item.tool === "set_party")!;
      const region = next.pendingApprovals!.find((item) => item.tool === "set_jurisdiction")!;
      expect(region.input.jurisdiction).toBe("New York");
      expect((await answer(party.approvalId)).status).toBe(200);
      const final = await answer(region.approvalId, false);
      expect(await final.json()).toMatchObject({ persisted: true, files: paused.files });
      expect(await getContractByIdForUser(userId, contractId)).toMatchObject({
        confirmedParty: "The Client",
        confirmedJurisdiction: null,
      });
      expect(await latest()).toMatchObject({ id: paused.id, files: paused.files });
      expect((await latest()).pendingApprovals).toBeUndefined();
      expect(replay.violations).toEqual([]);
      expect(replay.unusedSteps()).toBe(0);
    } finally {
      vi.doUnmock("@/lib/auth");
      vi.doUnmock("@/lib/chat-title");
      vi.doUnmock("@/lib/model-settings");
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  }, 30_000);

  it("removes pending changes and their approval controls when the contract is deleted", async () => {
    const userId = "approval-owner";
    const thread = await createChatThreadForUser({ userId });
    const { id: contractId } = await createContractForUser({ userId, title: "Short lease" });
    const input = {
      contractId,
      acceptanceReasons: "Draft-only reason",
      openQuestions: "",
      expectedUpdatedAt: null,
    };
    const result = await appendChatMessagesToThread({
      userId,
      threadId: thread.id,
      messages: [
        { role: "user", content: "Save this note" },
        {
          role: "assistant",
          content: "",
          metadata: {
            contractEvidence: [],
            agentMessages: [
              {
                role: "assistant",
                content: [
                  { type: "tool-call", toolCallId: "write", toolName: "save_notes", input },
                  {
                    type: "tool-approval-request",
                    toolCallId: "write",
                    approvalId: "answer",
                    signature: "signed",
                  },
                ],
              },
            ],
            pendingApprovals: [{ tool: "save_notes", input, approvalId: "answer" }],
          },
        },
      ],
    });
    expect(result[1]?.pendingApprovals).toHaveLength(1);
    await deleteContractForUser({ userId, contractId });
    const reply = (await getChatThreadByIdForUser(userId, thread.id))?.messages.at(-1);
    expect(reply?.pendingApprovals).toBeUndefined();
    expect(reply?.content).toContain("This step expired");
    const stored = await pool.current!.query("SELECT metadata_json FROM chat_messages WHERE id = $1", [
      result[1]!.id,
    ]);
    expect(JSON.stringify(stored.rows[0].metadata_json)).not.toContain("Draft-only reason");
  });

  it("keeps a turn paused for approval, records one answer at a time, and resumes it in place, owner-scoped", async () => {
    const thread = await createChatThreadForUser({ userId: "approval-owner", title: "Approvals" });
    const notes = { contractId: crypto.randomUUID(), expectedUpdatedAt: null, summary: "Fair rent", openQuestions: "" };
    const party = { contractId: notes.contractId, expectedUpdatedAt: null, party: "Client Co" };
    // As the engine stores a paused step: both calls, each with its signed approval request.
    const pausedAgentMessages = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call-a", toolName: "save_notes", input: notes },
          { type: "tool-approval-request", approvalId: "approval-a", toolCallId: "call-a", signature: "sig-a" },
          { type: "tool-call", toolCallId: "call-b", toolName: "set_party", input: party },
          { type: "tool-approval-request", approvalId: "approval-b", toolCallId: "call-b", signature: "sig-b" },
        ],
      },
    ];
    const pendingApprovals = [
      { approvalId: "approval-a", tool: "save_notes", input: notes, contractTitle: "Lease" },
      { approvalId: "approval-b", tool: "set_party", input: party },
    ];
    const saved = await appendChatMessagesToThread({
      userId: "approval-owner",
      threadId: thread.id,
      turnId: "approval-turn",
      messages: [
        { role: "user", content: "Save my notes and set my party." },
        // A paused step has no answer text yet; it is still stored. Like every reply that used
        // contract tools, it carries its receipts (none here: nothing was read), as the route stores.
        {
          role: "assistant",
          content: "",
          metadata: { agentMessages: pausedAgentMessages, contractEvidence: [], pendingApprovals },
        },
      ],
    });
    expect(saved.map((message) => message.role)).toEqual(["user", "assistant"]);
    const paused = saved[1]!;
    expect(paused.content).toBe("");
    expect(paused.pendingApprovals).toEqual(pendingApprovals);

    // Replay keeps the signed requests the engine verifies on resume.
    const replayed = await getRecentChatMessagesForThreadForUser("approval-owner", thread.id, 10);
    expect(replayed?.at(-1)?.pendingApprovals).toEqual(pendingApprovals);
    expect(JSON.stringify(replayed?.at(-1)?.agentMessages)).toContain('"signature":"sig-b"');
    expect((await getChatThreadByIdForUser("approval-owner", thread.id))?.messages.at(-1)?.pendingApprovals).toEqual(
      pendingApprovals,
    );
    // A retry of the same turn id finds the paused turn rather than running it again.
    expect((await getChatTurnByTurnId("approval-owner", thread.id, "approval-turn"))?.at(-1)?.id).toBe(paused.id);

    const decide = (input: Partial<Parameters<typeof recordChatApprovalDecisionForUser>[0]>) =>
      recordChatApprovalDecisionForUser({
        userId: "approval-owner",
        threadId: thread.id,
        messageId: paused.id,
        approvalId: "approval-a",
        decision: { approved: true },
        ...input,
      });
    // Another owner, another message, or an unknown request records nothing.
    expect(await decide({ userId: "approval-intruder" })).toEqual({ status: "not_pending" });
    expect(await decide({ messageId: saved[0]!.id })).toEqual({ status: "not_pending" });
    expect(await decide({ approvalId: "approval-forged" })).toEqual({ status: "not_pending" });
    const recorded = await decide({});
    expect(recorded.status).toBe("recorded");
    expect(recorded.status === "recorded" && recorded.messages[0]?.pendingApprovals).toEqual([
      { ...pendingApprovals[0], decision: { approved: true } },
      pendingApprovals[1],
    ]);
    // An answer is final: the same request cannot be answered again, either way.
    expect(await decide({ decision: { approved: false, reason: "Changed my mind" } })).toEqual({
      status: "not_pending",
    });
    expect((await getRecentChatMessagesForThreadForUser("approval-owner", thread.id, 10))?.at(-1)?.pendingApprovals)
      .toEqual([{ ...pendingApprovals[0], decision: { approved: true } }, pendingApprovals[1]]);

    const resume = (input: Partial<Parameters<typeof updateChatAssistantMessageForUser>[0]>) =>
      updateChatAssistantMessageForUser({
        userId: "approval-owner",
        threadId: thread.id,
        messageId: paused.id,
        expected: { approvalId: "approval-b" },
        content: "Saved your notes. I did not change your party.",
        metadata: {
          contractEvidence: [],
          toolActivity: [
            { id: "call-a", tool: "save_notes", query: "Lease", status: "complete" },
            { id: "call-b", tool: "set_party", query: "", status: "error" },
          ],
        },
        ...input,
      });
    expect(await resume({ userId: "approval-intruder" })).toBeNull();
    expect(await resume({ expected: { approvalId: "approval-forged" } })).toBeNull();
    expect(await resume({ expected: { approvalId: "approval-a" } })).toBeNull();
    const claim = await resume({
      content: "Approval received.",
      metadata: { consumedApprovalId: "approval-b" },
    });
    expect(claim?.[0]?.content).toBe("Approval received.");
    expect(claim?.[0]?.pendingApprovals).toBeUndefined();
    expect(await resume({})).toBeNull();
    expect(await resume({ expected: { consumedApprovalId: "approval-a" } })).toBeNull();
    const resumed = await resume({ expected: { consumedApprovalId: "approval-b" } });
    expect(resumed).toHaveLength(1);
    expect(resumed?.[0]).toMatchObject({
      id: paused.id,
      position: paused.position,
      content: "Saved your notes. I did not change your party.",
    });
    expect(resumed?.[0]?.pendingApprovals).toBeUndefined();
    // Resumed in place: one user and one assistant message, and a second resume finds nothing.
    const after = await getChatThreadByIdForUser("approval-owner", thread.id);
    expect(after?.messages.map((message) => [message.role, message.content])).toEqual([
      ["user", "Save my notes and set my party."],
      ["assistant", "Saved your notes. I did not change your party."],
    ]);
    expect(await resume({ content: "Again" })).toBeNull();
    expect(await resume({ expected: { consumedApprovalId: "approval-b" } })).toBeNull();
    expect(await getChatThreadByIdForUser("approval-intruder", thread.id)).toBeNull();
  });

  it("keeps a chat's plan with its owner, and pauses a reply for time and continues it in place", async () => {
    const thread = await createChatThreadForUser({ userId: "plan-owner", title: "Task" });
    const save = (items: Array<{ text: string; status: "pending" | "in_progress" | "done" }>, userId = "plan-owner") =>
      saveChatThreadPlanForUser({ userId, threadId: thread.id, items });

    expect(await getChatThreadPlanForUser("plan-owner", thread.id)).toBeNull();
    // Another owner's thread looks missing, and they cannot write its plan.
    expect(await getChatThreadPlanForUser("plan-intruder", thread.id)).toBeUndefined();
    expect(await save([{ text: "Intrude", status: "pending" }], "plan-intruder")).toEqual({ status: "not_found" });

    const first = await save([
      { text: "Read the lease", status: "in_progress" },
      { text: "Draft questions", status: "pending" },
    ]);
    expect(first.status === "saved" && first.plan?.items.map((item) => item.status)).toEqual(["in_progress", "pending"]);
    const second = await save([
      { text: "Read the lease", status: "done" },
      { text: "Draft questions", status: "in_progress" },
    ]);
    if (first.status !== "saved" || second.status !== "saved") throw new Error("plan not saved");
    // The update time only moves forward, even within one millisecond.
    expect(Date.parse(second.plan!.updatedAt)).toBeGreaterThan(Date.parse(first.plan!.updatedAt));
    expect(await getChatThreadPlanForUser("plan-owner", thread.id)).toEqual(second.plan);
    expect((await getChatThreadByIdForUser("plan-owner", thread.id))?.plan).toEqual(second.plan);
    await expect(save([{ text: "", status: "pending" }])).rejects.toThrow("Invalid chat plan.");
    expect(await getChatThreadPlanForUser("plan-owner", thread.id)).toEqual(second.plan);

    // A reply that ran out of time is stored even with no text, with the steps it finished.
    const agentMessages = [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "call-1", toolName: "list_contracts", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call-1", toolName: "list_contracts", output: { type: "json", value: { contracts: [] } } }] },
    ];
    const saved = await appendChatMessagesToThread({
      userId: "plan-owner",
      threadId: thread.id,
      turnId: "plan-turn",
      messages: [
        { role: "user", content: "Check every clause of my lease." },
        { role: "assistant", content: "", metadata: { agentMessages, contractEvidence: [], paused: "out_of_time" } },
      ],
    });
    const paused = saved[1]!;
    expect(paused).toMatchObject({ content: "", paused: "out_of_time" });
    expect((await getRecentChatMessagesForThreadForUser("plan-owner", thread.id, 10))?.at(-1)).toMatchObject({
      paused: "out_of_time",
      agentMessages,
    });
    expect((await getChatThreadByIdForUser("plan-owner", thread.id))?.messages.at(-1)?.paused).toBe("out_of_time");

    const resume = (input: Partial<Parameters<typeof updateChatAssistantMessageForUser>[0]>) =>
      updateChatAssistantMessageForUser({
        userId: "plan-owner",
        threadId: thread.id,
        messageId: paused.id,
        expected: { pausedForTime: true },
        content: "",
        metadata: { agentMessages, contractEvidence: [], paused: "out_of_time" },
        ...input,
      });
    // Another owner, or an answer to an approval it never asked for, resumes nothing.
    expect(await resume({ userId: "plan-intruder" })).toBeNull();
    expect(await resume({ expected: { approvalId: "approval-forged" } })).toBeNull();
    // A continued turn that runs out of time again stays paused, and can be continued again.
    expect((await resume({}))?.[0]).toMatchObject({ id: paused.id, paused: "out_of_time" });
    const finished = await resume({ content: "Every clause is checked.", metadata: { agentMessages, contractEvidence: [] } });
    expect(finished?.[0]).toMatchObject({ id: paused.id, position: paused.position, content: "Every clause is checked." });
    expect(finished?.[0]?.paused).toBeUndefined();
    expect(await resume({ content: "Again" })).toBeNull();
    expect((await getChatThreadByIdForUser("plan-owner", thread.id))?.messages.map((message) => [message.role, message.content]))
      .toEqual([
        ["user", "Check every clause of my lease."],
        ["assistant", "Every clause is checked."],
      ]);

    // An empty list clears the plan.
    expect(await save([])).toEqual({ status: "saved", plan: null });
    expect((await getChatThreadByIdForUser("plan-owner", thread.id))?.plan).toBeNull();
  });

  it("refuses a stale expectedUpdatedAt for the jurisdiction and the party instead of overwriting", async () => {
    const item = await contract();
    const at = (value: unknown) => new Date(value as string).toISOString();

    // Unconfirmed: null is the value last read.
    const first = await setContractJurisdictionForUser({
      userId: "owner", contractId: item.id, jurisdiction: "Ontario", expectedUpdatedAt: null,
    });
    expect(first).toMatchObject({ status: "saved", confirmedJurisdiction: "Ontario" });
    const firstAt = first.status === "saved" ? at(first.jurisdictionConfirmedAt) : "";
    // A second writer that also read "unconfirmed" loses and is told what is there now.
    expect(
      await setContractJurisdictionForUser({
        userId: "owner", contractId: item.id, jurisdiction: "Quebec", expectedUpdatedAt: null,
      }),
    ).toMatchObject({ status: "conflict", confirmedJurisdiction: "Ontario" });
    expect(
      await setContractJurisdictionForUser({
        userId: "intruder", contractId: item.id, jurisdiction: "Quebec", expectedUpdatedAt: firstAt,
      }),
    ).toEqual({ status: "not_found" });
    const second = await setContractJurisdictionForUser({
      userId: "owner", contractId: item.id, jurisdiction: "Quebec", expectedUpdatedAt: firstAt,
    });
    expect(second).toMatchObject({ status: "saved", confirmedJurisdiction: "Quebec" });
    // The first read is stale now.
    expect(
      await setContractJurisdictionForUser({
        userId: "owner", contractId: item.id, jurisdiction: "Manitoba", expectedUpdatedAt: firstAt,
      }),
    ).toMatchObject({ status: "conflict", confirmedJurisdiction: "Quebec" });
    expect(await getContractByIdForUser("owner", item.id)).toMatchObject({ confirmedJurisdiction: "Quebec" });

    await createAnalysisForContract({
      userId: "owner",
      contractId: item.id,
      expectedRevision: (await getContractWithLatestAnalysisForUser("owner", item.id))!.revision,
      riskBadge: "LOW",
      resultJson: { risk_badge: "LOW", parties: ["Example Studio Ltd", "Client Co"] },
      llmProvider: "test",
      llmModel: "test",
    });
    const party = await setContractPartyForUser({
      userId: "owner", contractId: item.id, party: "Client Co", expectedUpdatedAt: null,
    });
    expect(party).toMatchObject({ status: "saved", confirmedParty: "Client Co" });
    const partyAt = party.status === "saved" ? at(party.partyConfirmedAt) : "";
    expect(
      await setContractPartyForUser({
        userId: "owner", contractId: item.id, party: "Example Studio Ltd", expectedUpdatedAt: null,
      }),
    ).toMatchObject({ status: "conflict", confirmedParty: "Client Co" });
    expect(
      await setContractPartyForUser({
        userId: "intruder", contractId: item.id, party: "Example Studio Ltd", expectedUpdatedAt: partyAt,
      }),
    ).toEqual({ status: "not_found" });
    expect(
      await setContractPartyForUser({
        userId: "owner", contractId: item.id, party: null, expectedUpdatedAt: partyAt,
      }),
    ).toEqual({ status: "saved", confirmedParty: null, partyConfirmedAt: null });
    expect(
      await setContractPartyForUser({
        userId: "owner", contractId: item.id, party: "Example Studio Ltd", expectedUpdatedAt: partyAt,
      }),
    ).toMatchObject({ status: "conflict", confirmedParty: null });
    expect(await getContractByIdForUser("owner", item.id)).toMatchObject({ confirmedParty: null });
  });

  it("persists and reloads bounded agent tool exchanges in message metadata", async () => {
    const answer = `${"x".repeat(2500)} The renewal deadline is September 30.`;
    const thread = await createChatThreadForUser({
      userId: "owner",
      title: "Agent",
    });
    const agentMessages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call1",
            toolName: "search_web",
            input: { query: "rates" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call1",
            toolName: "search_web",
            output: { type: "json", value: { brief: "Evidence" } },
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: answer }] },
    ];
    const webSources = [{ number: 65, title: "Source", url: "https://source.test" }];
    await appendChatMessagesToThread({
      userId: "owner",
      threadId: thread.id,
      messages: [
        { role: "user", content: "Research rates" },
        {
          role: "assistant",
          content: answer,
          metadata: {
            agentMessages,
            webSources,
            toolActivity: [{ id: "call1", query: "rates", status: "complete" }],
          },
        },
      ],
    });
    // Assert the round-trip on the read that actually consumes the transcript. The thread-detail
    // read deliberately omits it: its response drops replay state, so hydrating it there was pure
    // cost. Detail still has to carry the rendered fields and enforce ownership.
    const replayed = await getRecentChatMessagesForThreadForUser(
      "owner",
      thread.id,
      10,
    );
    // Search services forbid storing what they return, so only the call is kept.
    expect(replayed?.at(-1)?.agentMessages).toEqual([
      agentMessages[0],
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call1", toolName: "search_web", output: { type: "text", value: SEARCH_RESULTS_DROPPED } }] },
    ]);
    expect(replayed?.at(-1)?.content).toBe(answer);
    expect(replayed?.at(-1)?.webSources).toEqual(webSources);
    expect(
      await getRecentChatMessagesForThreadForUser(
        "another-user",
        thread.id,
        10,
      ),
    ).toBeNull();

    const loaded = await getChatThreadByIdForUser("owner", thread.id);
    expect(loaded?.messages.at(-1)?.agentMessages).toBeUndefined();
    expect(loaded?.messages.at(-1)?.toolActivity).toEqual([
      { id: "call1", query: "rates", status: "complete" },
    ]);
    expect(
      await getChatThreadByIdForUser("another-user", thread.id),
    ).toBeNull();
  });

  it("applies every discovered migration, including indexes and referential constraints", async () => {
    const { rows } = await pool.current!.query(
      "SELECT filename FROM schema_migrations ORDER BY filename",
    );
    expect(rows.map((row) => row.filename)).toContain(
      "011_fix_index_coverage.sql",
    );
    // The suite runs runMigrations twice, so this also covers re-run idempotency: 015 must add its
    // indexes and 009-011 must not resurrect the ones they dropped.
    const indexes = await pool.current!.query(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public'",
    );
    const indexNames = indexes.rows.map((row) => row.indexname);
    expect(indexNames).toEqual(
      expect.arrayContaining([
        "contracts_user_id_updated_at_idx",
        "storage_deletions_created_at_idx",
        "contracts_user_id_created_at_idx",
        "chat_threads_user_id_updated_at_idx",
      ]),
    );
    expect(indexNames).not.toContain("contracts_user_id_idx");
    expect(indexNames).not.toContain("chat_threads_user_id_idx");
    const constraints = await pool.current!.query(
      "SELECT convalidated FROM pg_constraint WHERE conname LIKE '%_fk'",
    );
    expect(constraints.rows).toHaveLength(5);
    expect(constraints.rows.every((row) => row.convalidated)).toBe(true);
    const chatChecks = await pool.current!.query(
      "SELECT convalidated FROM pg_constraint WHERE conrelid = 'chat_files'::regclass AND conname IN ('chat_files_media_type_check', 'chat_files_content_check')",
    );
    expect(chatChecks.rows).toHaveLength(2);
    expect(chatChecks.rows.every((row) => row.convalidated)).toBe(true);
  });

  it("answers an analysis cache check without the contract text or result body", async () => {
    const item = await contract();
    expect(await getContractAnalysisGateForUser("owner", item.id)).toEqual({
      status: "DRAFT",
      hasText: false,
      latestAnalysisId: null,
    });
    expect(
      await getContractAnalysisGateForUser("intruder", item.id),
    ).toBeNull();

    await pool.current!.query(
      "UPDATE contracts SET text_content = $2 WHERE id = $1",
      [item.id, `${" ".repeat(20)}Clause text`],
    );
    const created = await analyse(item.id);
    expect(await getContractAnalysisGateForUser("owner", item.id)).toEqual({
      status: "ANALYZED",
      hasText: true,
      latestAnalysisId: created.id,
    });
  });

  it("serializes concurrent analysis deletes and resets status", async () => {
    const item = await contract();
    const first = await analyse(item.id);
    const second = await analyse(item.id);
    expect(
      await Promise.all(
        [first, second].map((analysis) =>
          deleteAnalysisForContract({
            userId: "owner",
            contractId: item.id,
            analysisId: analysis.id,
          }),
        ),
      ),
    ).toEqual([true, true]);
    expect(
      (await getContractWithLatestAnalysisForUser("owner", item.id))?.status,
    ).toBe("DRAFT");
  });

  it("resets status when deleting the latest analysis with uppercase UUIDs while older results remain", async () => {
    const item = await contract();
    const older = await analyse(item.id);
    const latest = await analyse(item.id);
    expect(await deleteAnalysisForContract({
      userId: "OWNER",
      contractId: item.id.toUpperCase(),
      analysisId: latest.id.toUpperCase(),
    })).toBe(false);
    expect((await getContractAnalysisGateForUser("owner", item.id))?.status).toBe("ANALYZED");

    expect(await deleteAnalysisForContract({
      userId: "owner",
      contractId: item.id.toUpperCase(),
      analysisId: latest.id.toUpperCase(),
    })).toBe(true);
    expect((await getContractAnalysisGateForUser("owner", item.id))?.status).toBe("DRAFT");
    expect((await pool.current!.query(
      "SELECT id FROM analyses WHERE contract_id = $1",
      [item.id],
    )).rows).toEqual([{ id: older.id }]);
  });

  it("cascades an analysis committed while project deletion waits on its contract", async () => {
    const project = await createProjectForUser({
      userId: "owner",
      title: "Race",
    });
    const item = await createContractForUser({
      userId: "owner",
      title: "Child",
      projectId: project.id,
    });
    const writer = await pool.current!.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("SELECT id FROM contracts WHERE id = $1 FOR UPDATE", [
        item.id,
      ]);
      const deleting = deleteProjectForUser({
        userId: "owner",
        projectId: project.id,
      });
      await writer.query(
        "INSERT INTO analyses(contract_id, result_json) VALUES ($1, '{}')",
        [item.id],
      );
      await writer.query("COMMIT");
      expect(await deleting).toEqual({ deleted: true });
      expect(
        (
          await pool.current!.query(
            "SELECT id FROM analyses WHERE contract_id = $1",
            [item.id],
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
  });

  it("queues all uploaded objects in the same transaction as cascade deletion", async () => {
    const item = await contract();
    await saveContractUploadForUser({
      userId: "owner",
      contractId: item.id,
      projectId: null,
      title: "Test",
      fileName: "test.txt",
      text: "Evidence",
      storageKey: "uploads/test",
      bucket: "local",
      contentType: "text/plain",
      sizeBytes: 8,
      extractionMethod: "plain_text",
      extractionConfidence: null,
    });
    expect(
      await deleteContractForUser({ userId: "intruder", contractId: item.id }),
    ).toEqual({ deleted: false });
    expect(
      await deleteContractForUser({ userId: "owner", contractId: item.id }),
    ).toEqual({ deleted: true });
    expect(
      (
        await pool.current!.query(
          "SELECT storage_key FROM storage_deletions WHERE storage_key = 'uploads/test'",
        )
      ).rowCount,
    ).toBe(1);
  });

  const readContractTurn = (contractId: string, toolCallId: string) => [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId,
          toolName: "read_contract",
          input: { contractId },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId,
          toolName: "read_contract",
          output: {
            type: "json",
            value: { id: contractId, content: "Secret clause text" },
          },
        },
      ],
    },
    { role: "assistant", content: [{ type: "text", text: "Summary" }] },
  ];
  async function saveTurn(userId: string, agentMessages: unknown[], receipts?: ContractEvidence[]) {
    const ids = JSON.stringify(agentMessages).match(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi) ?? [];
    const contractEvidence = receipts ?? (await pool.current!.query<ContractEvidence>(
      `SELECT id, 'sha256:' || encode(digest(convert_to(coalesce(text_content, ''), 'UTF8'), 'sha256'), 'hex') AS revision FROM contracts WHERE id = ANY($1::uuid[])`, [ids],
    )).rows;
    const thread = await createChatThreadForUser({ userId, title: "Replay" });
    await appendChatMessagesToThread({
      userId,
      threadId: thread.id,
      messages: [
        { role: "user", content: "What does it say?" },
        {
          role: "assistant",
          content: "It quotes the secret clause.",
          metadata: {
            agentMessages,
            contractEvidence,
            toolActivity: [
              { id: "call", query: "contract", status: "complete" },
            ],
          },
        },
      ],
    });
    return async () =>
      (await getRecentChatMessagesForThreadForUser(userId, thread.id, 10))?.at(
        -1,
      );
  }

  it("drops saved replay state that read a deleted contract and keeps unrelated turns", async () => {
    const userId = "replay-owner";
    const deleted = await createContractForUser({ userId, title: "Deleted" });
    const kept = await createContractForUser({ userId, title: "Kept" });
    const readDeleted = readContractTurn(deleted.id.toUpperCase(), "call-1");
    const readKept = readContractTurn(kept.id, "call-2");
    const listedDeleted = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-3",
            toolName: "list_contracts",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-3",
            toolName: "list_contracts",
            output: {
              type: "json",
              value: { contracts: [{ id: deleted.id, title: "Deleted" }] },
            },
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "One contract" }] },
    ];
    const deletedTurn = await saveTurn(userId, readDeleted);
    const keptTurn = await saveTurn(userId, readKept);
    const listedTurn = await saveTurn(userId, listedDeleted);
    const otherOwnerTurn = await saveTurn("replay-intruder", readDeleted);

    expect(
      await deleteContractForUser({ userId, contractId: deleted.id }),
    ).toEqual({ deleted: true });

    const scrubbed = await deletedTurn();
    expect(scrubbed?.content).toBe(STALE_CONTRACT_REPLY);
    expect((await getChatThreadByIdForUser(userId, scrubbed!.threadId))?.messages.at(-1)?.content).toBe("It quotes the secret clause.");
    expect(scrubbed?.agentMessages).toBeUndefined();
    const { rows } = await pool.current!.query(
      "SELECT metadata_json FROM chat_messages WHERE id = $1",
      [scrubbed!.id],
    );
    expect(rows[0].metadata_json).toMatchObject({
      contractEvidenceInvalid: true,
      toolActivity: [{ id: "call", query: "contract", status: "complete" }],
    });
    expect((await keptTurn())?.agentMessages).toEqual(readKept.slice(0, 2));
    expect((await listedTurn())?.agentMessages).toBeUndefined();
    expect((await otherOwnerTurn())?.agentMessages).toBeUndefined();
  });

  it("does not resurrect deleted evidence when an in-flight reply saves afterwards", async () => {
    const userId = "late-reply-owner";
    const item = await createContractForUser({ userId, title: "Contract" });
    const snapshot = await getContractTextForUser(userId, item.id);
    const receipts = [{ id: item.id, revision: snapshot!.revision }];
    const turn = readContractTurn(item.id, "in-flight");
    await deleteContractForUser({ userId, contractId: item.id });
    const read = await saveTurn(userId, turn, receipts);
    const reply = (await read())!;
    expect(reply.content).toBe(STALE_CONTRACT_REPLY);
    expect(reply.agentMessages).toBeUndefined();
    const stored = await pool.current!.query("SELECT metadata_json FROM chat_messages WHERE id = $1", [reply.id]);
    expect(JSON.stringify(stored.rows[0].metadata_json)).not.toContain("Secret clause text");
  });

  it("invalidates saved evidence and dependent follow-ups after a reupload", async () => {
    const userId = "revision-chat-owner";
    const item = await createContractForUser({ userId, title: "Revision" });
    const snapshot = await getContractTextForUser(userId, item.id);
    const refs = [{ id: item.id, revision: snapshot!.revision }];
    const first = await saveTurn(userId, readContractTurn(item.id, "read"), refs);
    const followup = await saveTurn(userId, [], refs);
    expect((await first())?.agentMessages).toBeDefined();
    await pool.current!.query("UPDATE contracts SET text_content = 'New cancellation terms', updated_at = clock_timestamp() WHERE id = $1", [item.id]);
    expect((await first())?.content).toBe(STALE_CONTRACT_REPLY);
    expect((await followup())?.content).toBe(STALE_CONTRACT_REPLY);
    const late = await saveTurn(userId, readContractTurn(item.id, "late"), refs);
    expect((await late())?.agentMessages).toBeUndefined();
    // A reply that saw both texts cannot replay either, even though one is current.
    const current = await getContractTextForUser(userId, item.id);
    expect(current?.revision).toBe(contractSourceRevision("New cancellation terms"));
    const mixed = await saveTurn(userId, readContractTurn(item.id, "mixed"), [
      ...refs, { id: item.id, revision: current!.revision },
    ]);
    expect((await mixed())?.content).toBe(STALE_CONTRACT_REPLY);
    const fresh = await saveTurn(userId, readContractTurn(item.id, "fresh"), [
      { id: item.id, revision: current!.revision },
    ]);
    expect((await fresh())?.agentMessages).toBeDefined();
  });

  it("keeps unchanged contract chat evidence through analysis and project context changes", async () => {
    const userId = "content-receipt-owner";
    const project = await createProjectForUser({ userId, title: "Receipts" });
    const item = await createContractForUser({ userId, title: "Fees", projectId: project.id });
    await pool.current!.query("UPDATE contracts SET text_content = 'The fee is $500.' WHERE id = $1", [item.id]);
    // Receipts come from the chat tools; analysis concurrency uses its own revision.
    const [listed] = (await listContractsForChat(userId)).contracts;
    const read = await getContractTextForUser(userId, item.id);
    const window = await getContractWindowForUser(userId, item.id, 0);
    expect(new Set([listed?.revision, read?.revision, window?.revision])).toEqual(
      new Set([contractSourceRevision("The fee is $500.")]),
    );
    const refs = [{ id: item.id, revision: read!.revision }];
    const first = await saveTurn(userId, readContractTurn(item.id, "read"), refs);
    const followup = await saveTurn(userId, [], refs);
    const live = async () => {
      expect((await first())?.agentMessages).toEqual(readContractTurn(item.id, "read").slice(0, 2));
      expect((await followup())?.content).toBe("It quotes the secret clause.");
    };

    const before = await getContractWithLatestAnalysisForUser(userId, item.id);
    // An in-flight reply that started before the analysis still saves its replay state.
    const saved = await createAnalysisForContract({
      userId,
      contractId: item.id,
      expectedRevision: before!.revision,
      riskBadge: "LOW",
      resultJson: result,
      llmProvider: "test",
      llmModel: "test",
    });
    const inFlight = await saveTurn(userId, readContractTurn(item.id, "in-flight"), refs);
    await live();
    expect((await inFlight())?.agentMessages).toBeDefined();

    const analysed = await getContractWithLatestAnalysisForUser(userId, item.id);
    expect(analysed?.revision).not.toBe(before?.revision);
    await expect(
      createAnalysisForContract({
        userId,
        contractId: item.id,
        expectedRevision: before!.revision,
        riskBadge: "LOW",
        resultJson: result,
        llmProvider: "test",
        llmModel: "test",
      }),
    ).rejects.toThrow(/changed/i);

    await deleteAnalysisForContract({ userId, contractId: item.id, analysisId: saved.id });
    expect((await getContractWithLatestAnalysisForUser(userId, item.id))?.revision).not.toBe(
      analysed?.revision,
    );
    await live();

    const contextBefore = await getContractWithLatestAnalysisForUser(userId, item.id);
    await pool.current!.query(
      "INSERT INTO context_documents(project_id, title, extracted_text) VALUES ($1, 'Context', 'New evidence')",
      [project.id],
    );
    await pool.current!.query("DELETE FROM context_documents WHERE project_id = $1", [project.id]);
    expect((await getContractWithLatestAnalysisForUser(userId, item.id))?.revision).not.toBe(
      contextBefore?.revision,
    );
    await live();
    expect((await getContractTextForUser(userId, item.id))?.revision).toBe(read!.revision);

    await deleteContractForUser({ userId, contractId: item.id });
    expect((await first())?.content).toBe(STALE_CONTRACT_REPLY);
    expect((await followup())?.content).toBe(STALE_CONTRACT_REPLY);
  });

  it("verifies pre-hash timestamp receipts only while the contract is unchanged", async () => {
    const userId = "legacy-receipt-owner";
    const item = await createContractForUser({ userId, title: "Legacy" });
    await pool.current!.query("UPDATE contracts SET text_content = 'Legacy fee clause.' WHERE id = $1", [item.id]);
    const stamp = [{ id: item.id, revision: (await getContractWithLatestAnalysisForUser(userId, item.id))!.revision }];
    const content = [{ id: item.id, revision: contractSourceRevision("Legacy fee clause.") }];
    const storedReceipts = async (id: string) => (await pool.current!.query(
      "SELECT metadata_json->'contractEvidence' AS receipts FROM chat_messages WHERE id = $1", [id],
    )).rows[0].receipts;
    // A row saved before content hashes.
    const legacy = await saveTurn(userId, readContractTurn(item.id, "legacy"), content);
    await pool.current!.query(
      "UPDATE chat_messages SET metadata_json = jsonb_set(metadata_json, '{contractEvidence}', $2::jsonb) WHERE id = $1",
      [(await legacy())!.id, JSON.stringify(stamp)],
    );
    // A matching timestamp vouches for the text read from the same row version.
    expect((await legacy())?.contractEvidence).toEqual(content);
    expect((await legacy())?.agentMessages).toBeDefined();
    expect(await storedReceipts((await legacy())!.id)).toEqual(stamp);
    // An inherited timestamp is verified under the row lock and stored as the hash.
    const followup = await saveTurn(userId, [], stamp);
    expect(await storedReceipts((await followup())!.id)).toEqual(content);

    // The timestamp cannot tell an analysis from a re-upload, so the legacy turn fails closed.
    await createAnalysisForContract({
      userId,
      contractId: item.id,
      expectedRevision: stamp[0]!.revision,
      riskBadge: "LOW",
      resultJson: result,
      llmProvider: "test",
      llmModel: "test",
    });
    expect((await legacy())?.content).toBe(STALE_CONTRACT_REPLY);
    expect((await followup())?.content).toBe("It quotes the secret clause.");
    const late = await saveTurn(userId, readContractTurn(item.id, "late"), stamp);
    expect((await late())?.agentMessages).toBeUndefined();
  });

  it("carries saved receipts through canonical bounding so a tool-free followup is invalidated", async () => {
    const userId = "bounded-followup-owner";
    const item = await createContractForUser({ userId, title: "Fee agreement" });
    const snapshot = await getContractTextForUser(userId, item.id);
    const thread = await createChatThreadForUser({ userId, title: "Fees" });
    await appendChatMessagesToThread({
      userId,
      threadId: thread.id,
      messages: [
        { role: "user", content: "Read my fee agreement" },
        {
          role: "assistant",
          content: "The fee is $500.",
          metadata: { contractEvidence: [{ id: item.id, revision: snapshot!.revision }] },
        },
      ],
    });
    // The saved-chat route rebuilds model history from these rows through the canonical bounds.
    const recent = await getRecentChatMessagesForThreadForUser(userId, thread.id, 29);
    const inherited = boundCanonicalChatHistory(recent!).flatMap(
      (message) => message.contractEvidence ?? [],
    );
    expect(inherited).toEqual([{ id: item.id, revision: snapshot!.revision }]);
    await appendChatMessagesToThread({
      userId,
      threadId: thread.id,
      messages: [
        { role: "user", content: "Explain that fee" },
        {
          role: "assistant",
          content: "This means you pay $500 on cancellation.",
          metadata: { contractEvidence: inherited, agentMessages: [], toolActivity: [] },
        },
      ],
    });
    expect((await getRecentChatMessagesForThreadForUser(userId, thread.id, 29))?.at(-1)?.content).toBe(
      "This means you pay $500 on cancellation.",
    );

    await deleteContractForUser({ userId, contractId: item.id });
    const after = await getRecentChatMessagesForThreadForUser(userId, thread.id, 29);
    expect(after?.map((message) => message.content)).toEqual([
      "Read my fee agreement",
      STALE_CONTRACT_REPLY,
      "Explain that fee",
      STALE_CONTRACT_REPLY,
    ]);
    expect(boundCanonicalChatHistory(after!).flatMap((message) => message.contractEvidence ?? [])).toEqual([]);
  });

  it("keeps empty contract lookups replayable while receipt-less tool turns fail closed", async () => {
    const userId = "empty-lookup-owner";
    const foreign = await createContractForUser({ userId: "empty-lookup-intruder", title: "Not yours" });
    // What the chat tools see for this owner: an empty listing and a missing contract.
    expect(await listContractsForChat(userId, {})).toEqual({ contracts: [], nextOffset: null });
    expect(await getContractWindowForUser(userId, foreign.id, 0)).toBeNull();
    const lookups = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "list", toolName: "list_contracts", input: {} },
          { type: "tool-call", toolCallId: "read", toolName: "read_contract", input: { contractId: foreign.id } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "list",
            toolName: "list_contracts",
            output: { type: "json", value: { nextOffset: null, hasMore: false, contracts: [] } },
          },
          {
            type: "tool-result",
            toolCallId: "read",
            toolName: "read_contract",
            output: { type: "json", value: { error: "Contract not found. Call list_contracts to see available ids." } },
          },
        ],
      },
    ];
    const toolActivity = [
      { id: "list", tool: "list_contracts", query: "", status: "complete" },
      { id: "read", tool: "read_contract", query: foreign.id, status: "error" },
    ];
    const answer = "You have no uploaded contracts yet.";
    const lookupTurn = async (contractEvidence?: unknown) => {
      const thread = await createChatThreadForUser({ userId, title: "Lookup" });
      await appendChatMessagesToThread({
        userId,
        threadId: thread.id,
        messages: [
          { role: "user", content: "Which contracts do I have?" },
          {
            role: "assistant",
            content: answer,
            metadata: { agentMessages: lookups, contractEvidence, toolActivity },
          },
        ],
      });
      return thread.id;
    };
    const recent = async (threadId: string) =>
      (await getRecentChatMessagesForThreadForUser(userId, threadId, 29))!;
    const stored = async (threadId: string) => (await pool.current!.query(
      "SELECT metadata_json FROM chat_messages WHERE thread_id = $1 AND role = 'assistant' ORDER BY position",
      [threadId],
    )).rows.map((row) => row.metadata_json);

    // The generator's explicit empty receipt list survives the save and the reload.
    const threadId = await lookupTurn([]);
    expect((await stored(threadId))[0]).toMatchObject({ contractEvidence: [] });
    expect((await stored(threadId))[0]).not.toHaveProperty("contractEvidenceInvalid");
    const saved = (await recent(threadId)).at(-1)!;
    expect(saved.content).toBe(answer);
    expect(saved.contractEvidence).toEqual([]);
    expect(saved.agentMessages).toEqual(lookups);
    // A followup inherits no dependencies and both turns stay live, even after a later upload.
    const inherited = boundCanonicalChatHistory(await recent(threadId)).flatMap(
      (message) => message.contractEvidence ?? [],
    );
    expect(inherited).toEqual([]);
    await appendChatMessagesToThread({
      userId,
      threadId,
      messages: [
        { role: "user", content: "So what should I do?" },
        {
          role: "assistant",
          content: "Upload a contract first.",
          metadata: { agentMessages: [], contractEvidence: inherited, toolActivity: [] },
        },
      ],
    });
    await createContractForUser({ userId, title: "Uploaded later" });
    const after = await recent(threadId);
    expect(after.map((message) => message.content)).toEqual([
      "Which contracts do I have?",
      answer,
      "So what should I do?",
      "Upload a contract first.",
    ]);
    expect(after[1]?.agentMessages).toEqual(lookups);
    expect((await stored(threadId)).map((metadata) => metadata.contractEvidenceInvalid)).toEqual([
      undefined,
      undefined,
    ]);

    // A tool turn saved without a receipt list cannot vouch for itself.
    const unreceipted = await lookupTurn(undefined);
    expect((await stored(unreceipted))[0]).toMatchObject({ contractEvidenceInvalid: true });
    expect((await stored(unreceipted))[0]).not.toHaveProperty("agentMessages");
    expect((await recent(unreceipted)).at(-1)?.content).toBe(STALE_CONTRACT_REPLY);
    // Legacy rows from before receipts, malformed receipts, and prior verdicts fail closed on read.
    for (const planted of [
      "metadata_json - 'contractEvidence'",
      `jsonb_set(metadata_json, '{contractEvidence}', 'null')`,
      `jsonb_set(metadata_json, '{contractEvidence}', '{}')`,
      `jsonb_set(metadata_json, '{contractEvidence}', '[{"id":"not-a-uuid","revision":"x"}]')`,
      `metadata_json || '{"contractEvidenceInvalid":true}'`,
    ]) {
      const legacy = await lookupTurn([]);
      await pool.current!.query(
        `UPDATE chat_messages SET metadata_json = ${planted} WHERE thread_id = $1 AND role = 'assistant'`,
        [legacy],
      );
      const reply = (await recent(legacy)).at(-1)!;
      expect(reply.content, planted).toBe(STALE_CONTRACT_REPLY);
      expect(reply.agentMessages, planted).toBeUndefined();
      expect(reply.contractEvidence, planted).toBeUndefined();
    }
  });

  it("drops saved replay state for contracts removed with their project", async () => {
    const userId = "replay-project-owner";
    const project = await createProjectForUser({ userId, title: "Replay" });
    const child = await createContractForUser({
      userId,
      title: "Child",
      projectId: project.id,
    });
    const turn = await saveTurn(userId, readContractTurn(child.id, "call-1"));
    expect(
      await deleteProjectForUser({ userId, projectId: project.id }),
    ).toEqual({ deleted: true });
    expect((await turn())?.agentMessages).toBeUndefined();
  });

  it("keeps the contract, project and replay state when the chat scrub fails", async () => {
    const userId = "replay-failure-owner";
    const project = await createProjectForUser({ userId, title: "Kept" });
    const item = await createContractForUser({
      userId,
      title: "Kept",
      projectId: project.id,
    });
    const agentMessages = readContractTurn(item.id, "call-1");
    const turn = await saveTurn(userId, agentMessages);
    const messageId = (await turn())!.id;
    await pool.current!.query(
      "CREATE FUNCTION fail_replay_scrub() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'replay scrub failed'; END $$",
    );
    try {
      await pool.current!.query(
        `CREATE TRIGGER fail_replay_scrub BEFORE UPDATE ON chat_messages FOR EACH ROW
         WHEN (OLD.id = '${messageId}') EXECUTE FUNCTION fail_replay_scrub()`,
      );
      await expect(
        deleteContractForUser({ userId, contractId: item.id }),
      ).rejects.toThrow(/replay scrub failed/);
      await expect(
        deleteProjectForUser({ userId, projectId: project.id }),
      ).rejects.toThrow(/replay scrub failed/);
    } finally {
      await pool.current!.query(
        "DROP TRIGGER IF EXISTS fail_replay_scrub ON chat_messages",
      );
      await pool.current!.query("DROP FUNCTION IF EXISTS fail_replay_scrub()");
    }
    expect(
      await getContractWithLatestAnalysisForUser(userId, item.id),
    ).not.toBeNull();
    expect(await getProjectByIdForUser(userId, project.id)).not.toBeNull();
    expect((await turn())?.agentMessages).toEqual(agentMessages.slice(0, 2));
  });

  it("bounds context excerpts to the prompt's own per-document budget", async () => {
    const project = await createProjectForUser({
      userId: "owner",
      title: "Budget",
    });
    // Distinct head/tail sentinels so a wrong slice direction can't pass by coincidence.
    const long = `HEAD_SENTINEL${"a".repeat(20_000)}TAIL_SENTINEL`;
    await pool.current!.query(
      "INSERT INTO context_documents(project_id, title, extracted_text) VALUES ($1, 'Long', $2), ($1, 'Short', 'Brief evidence')",
      [project.id, long],
    );

    const rows = await getProjectContextForAnalysis("owner", project.id);
    const excerpt = rows.find((row) => row.title === "Long")!;
    // Exactly the budget, marker included -- one character over and buildAnalysisPrompt would
    // trim it a second time and stack a second marker on the same gap.
    expect(excerpt.extractedText).toHaveLength(3_000);
    expect(excerpt.extractedText.startsWith("HEAD_SENTINEL")).toBe(true);
    expect(excerpt.extractedText.endsWith("TAIL_SENTINEL")).toBe(true);
    expect(excerpt.originalCharacterCount).toBe(long.length);
    // Short documents pass through untouched.
    expect(rows.find((row) => row.title === "Short")?.extractedText).toBe(
      "Brief evidence",
    );

    const { prompt } = buildAnalysisPrompt(
      "Contract body",
      undefined,
      rows.map((row) => ({
        title: row.title,
        documentType: row.documentType,
        text: row.extractedText,
        originalCharacterCount: row.originalCharacterCount,
      })),
    );
    expect(
      prompt.split("[Context excerpt omitted from the middle]"),
    ).toHaveLength(2);
    expect(prompt).not.toContain(
      "omitted from the middle of project context document",
    );

    expect(await getProjectContextForAnalysis("intruder", project.id)).toEqual(
      [],
    );
  });

  it("prioritizes recent context in project pages and analysis prompts", async () => {
    const project = await createProjectForUser({ userId: "owner", title: "Recent context" });
    await pool.current!.query(
      `INSERT INTO context_documents(project_id, title, extracted_text, created_at)
       SELECT $1, 'Evidence ' || n, 'Text ' || n,
         now() + n * interval '1 second'
       FROM generate_series(1, 10) AS n`,
      [project.id],
    );

    const listed = await listProjectContextDocumentsForUser("owner", project.id);
    expect(listed.map((row) => row.title)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Evidence ${10 - index}`),
    );

    const context = await getProjectContextForAnalysis("owner", project.id);
    expect(context).toHaveLength(9);
    expect(context[0]?.title).toBe("Evidence 10");
    // Each row carries its document's id and the project's count of readable documents, counted
    // past the nine fetched.
    const ids = new Map(
      (
        await pool.current!.query<{ id: string; title: string }>(
          "SELECT id, title FROM context_documents WHERE project_id = $1",
          [project.id],
        )
      ).rows.map((row) => [row.title, row.id]),
    );
    expect(context.map((row) => row.id)).toEqual(context.map((row) => ids.get(row.title)));
    expect(new Set(context.map((row) => row.readableDocumentCount))).toEqual(new Set([10]));
    const { prompt, projectContext } = buildAnalysisPrompt(
      "Contract body",
      undefined,
      context.map((row) => ({
        id: row.id,
        title: row.title,
        documentType: row.documentType,
        text: row.extractedText,
        originalCharacterCount: row.originalCharacterCount,
      })),
      undefined,
      context[0]?.readableDocumentCount,
    );
    expect(prompt).toContain("Title: Evidence 10\n");
    expect(prompt).toContain("Title: Evidence 3\n");
    expect(prompt).not.toContain("Title: Evidence 2\n");
    expect(prompt).not.toContain("Title: Evidence 1\n");
    expect(projectContext.documents.map((entry) => entry.id)).toEqual(
      Array.from({ length: 8 }, (_, index) => ids.get(`Evidence ${10 - index}`)),
    );
    expect(projectContext.notRead).toBe(2);
    // Another owner's project contributes nothing.
    expect(await getProjectContextForAnalysis("intruder", project.id)).toEqual([]);
  });

  it("pages project contracts with only their deterministic latest analysis", async () => {
    const userId = "project-analysis-owner";
    const project = await createProjectForUser({ userId, title: "History" });
    await pool.current!.query(
      `INSERT INTO contracts(user_id, project_id, title, created_at)
       SELECT $1, $2, 'Contract ' || n, '2026-01-01'::timestamptz + n * interval '1 second'
       FROM generate_series(1, 51) n`,
      [userId, project.id],
    );
    const { rows: newest } = await pool.current!.query<{ id: string }>(
      "SELECT id FROM contracts WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1",
      [project.id],
    );
    const contractId = newest[0]!.id;
    await pool.current!.query(
      `INSERT INTO analyses(contract_id, risk_badge, result_json, created_at)
       SELECT $1, 'LOW', '{}', '2020-01-01'::timestamptz + n * interval '1 second'
       FROM generate_series(1, 200) n`,
      [contractId],
    );
    // Equal timestamps must select the same ID in detail, generation gates, and history order.
    const latestId = "f0000000-0000-4000-8000-000000000002";
    await pool.current!.query(
      `INSERT INTO analyses(id, contract_id, risk_badge, result_json, created_at)
       VALUES ('f0000000-0000-4000-8000-000000000001', $1, 'MEDIUM', '{}', '2026-01-01'),
              ($2, $1, 'HIGH', '{}', '2026-01-01')`,
      [contractId, latestId],
    );

    const first = await getProjectByIdForUser(userId, project.id);
    expect(first?.contracts).toHaveLength(50);
    expect(first?.contractsHasMore).toBe(true);
    expect(first?.contracts[0]).toMatchObject({
      id: contractId,
      analyses: [{ id: latestId, riskBadge: "HIGH" }],
    });
    expect(first?.contracts.slice(1).every((item) => item.analyses.length === 0)).toBe(true);
    expect((await getContractAnalysisGateForUser(userId, contractId))?.latestAnalysisId).toBe(latestId);
    expect((await getContractWithLatestAnalysisForUser(userId, contractId))?.latestAnalysis?.id).toBe(latestId);
    const last = await getProjectByIdForUser(userId, project.id, { contractsOffset: 50 });
    expect(last?.contracts).toHaveLength(1);
    expect(last?.contracts[0]).toMatchObject({ title: "Contract 1", analyses: [] });
    expect(last?.contractsHasMore).toBe(false);
    expect(await getProjectByIdForUser("intruder", project.id)).toBeNull();
  });

  describe("projectContextChange in contract detail", () => {
    // Documents at fixed times, so the prompt's order (created_at desc, id desc) is known.
    async function contextDocument(projectId: string, title: string, text: string, second: number) {
      const { rows } = await pool.current!.query<{ id: string }>(
        `INSERT INTO context_documents(project_id, title, extracted_text, created_at)
         VALUES ($1, $2, $3, '2026-01-01'::timestamptz + $4 * interval '1 second') RETURNING id`,
        [projectId, title, text, second],
      );
      return rows[0]!.id;
    }
    const read = (id: string, title: string) => ({
      id,
      title,
      documentType: "other",
      charactersRead: 10,
      charactersTotal: 10,
      truncated: false,
    });
    async function analysed(
      userId: string,
      projectId: string | null,
      record: unknown,
      second = 100,
    ) {
      const item = await createContractForUser({ userId, title: "Contract", ...(projectId ? { projectId } : {}) });
      await pool.current!.query(
        `INSERT INTO analyses(contract_id, risk_badge, result_json, created_at)
         VALUES ($1, 'LOW', $2, '2026-01-01'::timestamptz + $3 * interval '1 second')`,
        [item.id, JSON.stringify(record === undefined ? result : { ...result, project_context: record }), second],
      );
      return item.id;
    }

    it("reports a deleted listed document and a readable one added, but not a blank one or a deleted unread one", async () => {
      const project = await createProjectForUser({ userId: "owner", title: "Changed context" });
      const oldest = await contextDocument(project.id, "Oldest", "Unread one", 1);
      await contextDocument(project.id, "Older", "Unread two", 2);
      const kept = await contextDocument(project.id, "Kept", "Read and kept", 3);
      const gone = await contextDocument(project.id, "Gone", "Read and deleted", 4);
      // The prompt read the two newest; the two oldest were past its budget.
      const contractId = await analysed("owner", project.id, {
        documents: [read(gone, "Gone"), read(kept, "Kept")],
        notRead: 2,
      });
      expect((await getContractByIdForUser("owner", contractId))?.projectContextChange).toBeNull();

      await pool.current!.query("DELETE FROM context_documents WHERE id = ANY($1::uuid[])", [
        [gone, oldest],
      ]);
      await contextDocument(project.id, "Added", "New evidence", 200);
      // Blank as getProjectContextForAnalysis reads it (btrim strips spaces): never read, so not added.
      await contextDocument(project.id, "Blank", "    ", 201);

      const detail = await getContractByIdForUser("owner", contractId);
      expect(detail?.projectContextChange).toEqual({
        added: 1,
        removed: [{ id: gone, title: "Gone" }],
      });
      // A later page of the history doesn't hold the latest analysis.
      expect((await getContractByIdForUser("owner", contractId, 1))?.projectContextChange).toBeNull();
      // Deleting only an unread document is no change.
      const unreadOnly = await createProjectForUser({ userId: "owner", title: "Unread only" });
      const unread = await contextDocument(unreadOnly.id, "Unread", "Never read", 1);
      const readOne = await contextDocument(unreadOnly.id, "Read", "Read", 2);
      const unchanged = await analysed("owner", unreadOnly.id, {
        documents: [read(readOne, "Read")],
        notRead: 1,
      });
      await pool.current!.query("DELETE FROM context_documents WHERE id = $1", [unread]);
      expect((await getContractByIdForUser("owner", unchanged))?.projectContextChange).toBeNull();
    });

    it("counts a document added while the analysis ran by its place in the prompt's order, not by the analysis's time", async () => {
      const project = await createProjectForUser({ userId: "owner", title: "Mid-run" });
      const listed = await contextDocument(project.id, "Listed", "Read", 1);
      // Created after the prompt was built but before the analysis was stored.
      await contextDocument(project.id, "During", "Added mid-run", 2);
      const contractId = await analysed("owner", project.id, { documents: [read(listed, "Listed")], notRead: 0 }, 3);
      expect((await getContractByIdForUser("owner", contractId))?.projectContextChange).toEqual({
        added: 1,
        removed: [],
      });
    });

    it("counts every readable document for an analysis that read none, and those beyond notRead once every listed one is gone", async () => {
      const empty = await createProjectForUser({ userId: "owner", title: "Was empty" });
      const emptyContract = await analysed("owner", empty.id, { documents: [], notRead: 0 });
      expect((await getContractByIdForUser("owner", emptyContract))?.projectContextChange).toBeNull();
      await contextDocument(empty.id, "First", "Client brief", 200);
      await contextDocument(empty.id, "Second", "Scope", 201);
      expect((await getContractByIdForUser("owner", emptyContract))?.projectContextChange).toEqual({
        added: 2,
        removed: [],
      });

      const project = await createProjectForUser({ userId: "owner", title: "All read deleted" });
      await contextDocument(project.id, "Unread", "Past the budget", 1);
      const only = await contextDocument(project.id, "Only", "Read", 2);
      const contractId = await analysed("owner", project.id, { documents: [read(only, "Only")], notRead: 1 });
      await pool.current!.query("DELETE FROM context_documents WHERE id = $1", [only]);
      await contextDocument(project.id, "Replacement", "New", 200);
      expect((await getContractByIdForUser("owner", contractId))?.projectContextChange).toEqual({
        added: 1,
        removed: [{ id: only, title: "Only" }],
      });

      // Every document it read and every one it skipped deleted, then a replacement uploaded: created
      // after the analysis, the replacement is added whatever notRead says.
      const replaced = await createProjectForUser({ userId: "owner", title: "All replaced" });
      const skipped = await contextDocument(replaced.id, "Skipped", "Past the budget", 1);
      const readOnly = await contextDocument(replaced.id, "Read", "Read", 2);
      const replacedContract = await analysed(
        "owner",
        replaced.id,
        { documents: [read(readOnly, "Read")], notRead: 1 },
      );
      await pool.current!.query("DELETE FROM context_documents WHERE id = ANY($1::uuid[])", [
        [skipped, readOnly],
      ]);
      await contextDocument(replaced.id, "Replacement", "New", 200);
      expect((await getContractByIdForUser("owner", replacedContract))?.projectContextChange).toEqual({
        added: 1,
        removed: [{ id: readOnly, title: "Read" }],
      });
    });

    it("tells a blank document from a readable one past a long run of spaces", async () => {
      const project = await createProjectForUser({ userId: "owner", title: "Spaces" });
      const contractId = await analysed("owner", project.id, { documents: [], notRead: 0 });
      await contextDocument(project.id, "All spaces", " ".repeat(5_000), 200);
      expect((await getContractByIdForUser("owner", contractId))?.projectContextChange).toBeNull();
      await contextDocument(project.id, "Late text", `${" ".repeat(5_000)}Evidence`, 201);
      expect((await getContractByIdForUser("owner", contractId))?.projectContextChange).toEqual({
        added: 1,
        removed: [],
      });
    });

    it("is null without a project, a record, or a valid one, and never counts another owner's documents", async () => {
      const project = await createProjectForUser({ userId: "owner", title: "Scoped" });
      await contextDocument(project.id, "Owner's", "Evidence", 200);
      expect(
        (await getContractByIdForUser("owner", await analysed("owner", null, { documents: [], notRead: 0 })))
          ?.projectContextChange,
      ).toBeNull();
      for (const record of [undefined, { documents: "malformed", notRead: 1 }]) {
        const contractId = await analysed("owner", project.id, record);
        expect((await getContractByIdForUser("owner", contractId))?.projectContextChange).toBeNull();
      }
      const noAnalysis = await createContractForUser({ userId: "owner", title: "Unanalysed", projectId: project.id });
      expect((await getContractByIdForUser("owner", noAnalysis.id))?.projectContextChange).toBeNull();
      // Read as another user, the owner's project shows no documents to count.
      expect(
        await getProjectContextChange("intruder", project.id, { documents: [], notRead: 0 }, null),
      ).toBeNull();
      expect(await getProjectContextChange("owner", project.id, { documents: [], notRead: 0 }, null)).toEqual({
        added: 1,
        removed: [],
      });
    });
  });

  it("invalidates current and in-flight analyses when project evidence changes", async () => {
    const project = await createProjectForUser({
      userId: "owner",
      title: "Evidence",
    });
    const item = await createContractForUser({
      userId: "owner",
      title: "Child",
      projectId: project.id,
    });
    await analyse(item.id);
    const before = await getContractWithLatestAnalysisForUser("owner", item.id);
    await pool.current!.query(
      "INSERT INTO context_documents(project_id, title, extracted_text) VALUES ($1, 'Changed context', 'New evidence')",
      [project.id],
    );
    const after = await getContractWithLatestAnalysisForUser("owner", item.id);
    expect(after?.status).toBe("DRAFT");
    expect(after?.revision).not.toBe(before?.revision);
    await expect(
      createAnalysisForContract({
        userId: "owner",
        contractId: item.id,
        expectedRevision: before!.revision,
        riskBadge: "LOW",
        resultJson: result,
        llmProvider: "test",
        llmModel: "test",
      }),
    ).rejects.toThrow(/changed/i);
  });

  it.each(["contract", "chat"] as const)(
    "admits only one overlapping %s operation across UUID casing and permits retry after release",
    async (kind) => {
      const item = kind === "contract"
        ? await contract()
        : await createChatThreadForUser({ userId: "owner" });
      const leases = await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          claimGenerationOperation(
            "owner",
            kind,
            index % 2 ? item.id.toUpperCase() : item.id,
            60,
          ),
        ),
      );
      expect(leases.filter(Boolean)).toHaveLength(1);
      await leases.find(Boolean)!();
      const retry = await claimGenerationOperation(
        "owner",
        kind,
        item.id.toUpperCase(),
        60,
      );
      expect(retry).not.toBeNull();
      await retry!();
    },
  );

  async function expireGenerationLease(contractId: string) {
    const { rowCount } = await pool.current!.query(
      "UPDATE generation_operations SET expires_at = now() - interval '1 second' WHERE entity_key = $1",
      [`contract:owner:${contractId}`],
    );
    expect(rowCount).toBe(1);
  }

  it("lets a new claim take over an expired generation lease", async () => {
    const item = await contract();
    const expired = await claimGenerationOperation("owner", "contract", item.id, 60);
    expect(expired).not.toBeNull();
    expect(
      await claimGenerationOperation("owner", "contract", item.id, 60),
    ).toBeNull();
    await expireGenerationLease(item.id);
    const takeover = await claimGenerationOperation("owner", "contract", item.id, 60);
    expect(takeover).not.toBeNull();
    await takeover!();
  });

  it("ignores a stale lease release after another UUID casing took over", async () => {
    const item = await contract();
    const stale = await claimGenerationOperation("owner", "contract", item.id, 60);
    expect(stale).not.toBeNull();
    await expireGenerationLease(item.id);
    const fresh = await claimGenerationOperation(
      "owner", "contract", item.id.toUpperCase(), 60,
    );
    expect(fresh).not.toBeNull();
    await stale!();
    expect(
      await claimGenerationOperation("owner", "contract", item.id, 60),
    ).toBeNull();
    await fresh!();
    const again = await claimGenerationOperation("owner", "contract", item.id, 60);
    expect(again).not.toBeNull();
    await again!();
  });

  it("pages canonical messages and stores images outside transcript text", async () => {
    const thread = await createChatThreadForUser({
      userId: "owner",
      title: "History",
    });
    const png = Buffer.from("test image").toString("base64");
    const added = await appendChatMessagesToThread({
      userId: "owner",
      threadId: thread.id,
      messages: [
        ...Array.from({ length: 60 }, (_, index) => ({
          role: "user" as const,
          content: `Message ${index}`,
        })),
        {
          role: "assistant",
          content: `![Generated image](data:image/png;base64,${png})`,
        },
      ],
    });
    const latest = await getChatThreadByIdForUser("owner", thread.id);
    expect(latest?.messages).toHaveLength(50);
    expect(latest?.hasMore).toBe(true);
    const older = await getChatThreadByIdForUser(
      "owner",
      thread.id,
      latest!.messages[0]!.position,
    );
    expect(older?.messages).toHaveLength(11);
    expect(older?.hasMore).toBe(false);
    const imageId = added.at(-1)!.content.match(/images\/([a-f0-9-]+)/)![1]!;
    expect(
      (await getChatImageForUser("owner", thread.id, imageId))?.toString(),
    ).toBe("test image");
    expect(
      await getChatImageForUser("intruder", thread.id, imageId),
    ).toBeNull();
    expect(await getChatThreadByIdForUser("intruder", thread.id)).toBeNull();
  });

  it("filters standalone contracts before pagination", async () => {
    const project = await createProjectForUser({
      userId: "scope-user",
      title: "Project",
    });
    const standalone = await createContractForUser({
      userId: "scope-user",
      title: "Standalone",
    });
    await createContractForUser({
      userId: "scope-user",
      title: "Newer project contract",
      projectId: project.id,
    });
    expect(
      (await listContractsByUserId("scope-user", { limit: 1 }, true)).data[0]
        ?.id,
    ).toBe(standalone.id);
  });

  it("searches every owned contract by title, case-insensitively and with wildcards taken literally", async () => {
    const owner = "search-owner";
    const project = await createProjectForUser({ userId: owner, title: "Property" });
    const standalone = await createContractForUser({ userId: owner, title: "Office LEASE" });
    const inProject = await createContractForUser({
      userId: owner,
      title: "Warehouse lease",
      projectId: project.id,
    });
    await createContractForUser({ userId: owner, title: "Employment agreement" });
    await createContractForUser({ userId: "search-intruder", title: "Intruder lease" });
    const percent = await createContractForUser({ userId: owner, title: "50% discount" });
    await createContractForUser({ userId: owner, title: "500 discount" });
    const underscore = await createContractForUser({ userId: owner, title: "plan_b" });
    await createContractForUser({ userId: owner, title: "planxb" });
    const backslash = await createContractForUser({ userId: owner, title: "C:\\terms" });
    await createContractForUser({ userId: owner, title: "C:terms" });

    // A search ignores the standalone filter, names each result's project, and counts what it matched.
    const leases = await listContractsByUserId(owner, {}, true, "lease");
    expect(leases.total).toBe(2);
    expect(leases.data.map((row) => [row.id, row.projectTitle])).toEqual([
      [inProject.id, "Property"],
      [standalone.id, null],
    ]);
    expect(leases.data.every((row) => row.userId === owner)).toBe(true);
    expect((await listContractsByUserId("search-intruder", {}, false, "lease")).data.map((row) => row.title))
      .toEqual(["Intruder lease"]);

    const only = async (term: string) => {
      const page = await listContractsByUserId(owner, {}, false, term);
      return [page.total, page.data.map((row) => row.id)];
    };
    expect(await only("50%")).toEqual([1, [percent.id]]);
    expect(await only("n_b")).toEqual([1, [underscore.id]]);
    expect(await only("C:\\t")).toEqual([1, [backslash.id]]);
    expect(await only("no such title")).toEqual([0, []]);

    // Without a search the standalone list is unchanged apart from the null project title.
    const standaloneList = await listContractsByUserId(owner, {}, true);
    expect(standaloneList.data.map((row) => row.id)).not.toContain(inProject.id);
    expect(standaloneList.data.every((row) => row.projectTitle === null)).toBe(true);
    expect(standaloneList.total).toBe(8);
  });

  it("pages through more than one page of title search results with the filtered total", async () => {
    const owner = "search-paging-owner";
    await pool.current!.query(
      `insert into contracts (user_id, title, status, created_at)
       select $1, case when n % 2 = 0 then 'Paged lease ' || n else 'Unrelated ' || n end, 'DRAFT',
              now() - n * interval '1 minute'
       from generate_series(1, 110) as n`,
      [owner],
    );

    const first = await listContractsByUserId(owner, { offset: 0 }, true, "PAGED");
    const second = await listContractsByUserId(owner, { offset: 50 }, true, "PAGED");
    expect([first.total, first.data.length, second.total, second.data.length]).toEqual([55, 50, 55, 5]);
    const titles = [...first.data, ...second.data].map((row) => row.title);
    expect(new Set(titles).size).toBe(55);
    expect(titles[0]).toBe("Paged lease 2");
    expect(titles.at(-1)).toBe("Paged lease 110");
  });

  it("searches contract text from 3 code points, says where each contract matched, and returns only a short excerpt", async () => {
    const owner = "text-search-owner";
    const project = await createProjectForUser({ userId: owner, title: "Suppliers" });
    const filler = (word: string) => `${word} `.repeat(150);
    // [title, text, status, minutes ago, in the project]
    const rows: Array<[string, string | null, string, number, boolean]> = [
      [
        "Supplier agreement",
        `START-OF-TEXT ${filler("lorem")}Termination.\n\n   Either party may end it with a 60-day notice period,\tin writing.\r\n${filler("ipsum")} END-OF-TEXT`,
        "ANALYZED", 1, true,
      ],
      ["Renewal terms", "This agreement renews yearly. Renewal needs a 60-DAY NOTICE PERIOD.", "DRAFT", 2, false],
      ["Null text renewal", null, "DRAFT", 3, false],
      ["60 Main St lease", null, "DRAFT", 4, false],
      ["Literal symbols", "Fees: 5%x, a_b and c\\d apply.", "DRAFT", 5, false],
      ["Wildcard lookalikes", "Fees: 5 tax, axb and cd apply.", "DRAFT", 6, false],
      ["Short", "Pay 60 days after notice.", "ANALYZED", 7, false],
    ];
    const ids = new Map<string, string>();
    for (const [title, text, status, minutesAgo, inProject] of rows) {
      const { rows: inserted } = await pool.current!.query<{ id: string }>(
        `insert into contracts (user_id, project_id, title, text_content, status, created_at)
         values ($1, $2, $3, $4, $5, now() - $6 * interval '1 minute')
         returning id`,
        [owner, inProject ? project.id : null, title, text, status, minutesAgo],
      );
      ids.set(title, inserted[0]!.id);
    }
    // Another owner's contract matches the same text and must never appear, nor its text.
    await pool.current!.query(
      `insert into contracts (user_id, title, text_content, status)
       values ($1, 'Intruder contract', 'A 60-day notice period and an intruder-only secret.', 'ANALYZED')`,
      ["text-search-intruder"],
    );

    const search = async (term: string, filters: Parameters<typeof listContractsByUserId>[4] = {}) => {
      // The dashboard asks for standalone contracts; a search spans projects anyway.
      const page = await listContractsByUserId(owner, {}, true, term, filters);
      expect(page.data.every((row) => row.userId === owner)).toBe(true);
      expect(page.total).toBe(page.data.length);
      const serialized = JSON.stringify(page);
      expect(serialized).not.toContain("intruder");
      expect(serialized).not.toContain("START-OF-TEXT");
      expect(serialized).not.toContain("END-OF-TEXT");
      return page;
    };
    const matches = async (term: string, filters: Parameters<typeof listContractsByUserId>[4] = {}) =>
      (await search(term, filters)).data.map((row) => [row.title, row.match?.in]);

    // A phrase only in the text finds the contract, in a project too, with an excerpt around it.
    const notice = await search("60-day notice");
    expect(notice.data.map((row) => [row.title, row.projectTitle, row.match?.in])).toEqual([
      ["Supplier agreement", "Suppliers", "text"],
      ["Renewal terms", null, "text"],
    ]);
    const excerpt = (row: (typeof notice.data)[number]) =>
      row.match?.in === "text" ? row.match.snippet : null;
    const supplier = excerpt(notice.data[0]!)!;
    // The match sits mid-text, so both ends are cut and marked, and whitespace is collapsed.
    expect(supplier).toMatch(
      /^…[lorem ]+ Termination\. Either party may end it with a 60-day notice period, in writing\. [ipsum ]+…$/,
    );
    expect(supplier).not.toMatch(/\s{2}|[\n\r\t]/);
    expect([...supplier].length).toBeLessThanOrEqual(CONTRACT_SEARCH_EXCERPT_LENGTH + 2);
    expect([...supplier].length).toBeGreaterThan(100);
    // A short text is shown whole, with no cut marks; the match keeps the text's own case.
    expect(excerpt(notice.data[1]!)).toBe("This agreement renews yearly. Renewal needs a 60-DAY NOTICE PERIOD.");

    // A title match is reported as one even when the text matches too, and carries no excerpt.
    const renewal = await search("RENEWAL");
    expect(renewal.data.map((row) => [row.title, row.match])).toEqual([
      ["Renewal terms", { in: "title" }],
      ["Null text renewal", { in: "title" }],
    ]);

    // Shorter than 3 code points matches titles only; 3 or more looks in the text too.
    expect(await matches("60")).toEqual([["60 Main St lease", "title"]]);
    expect(await matches("60 ")).toEqual([["60 Main St lease", "title"]]);
    expect(await matches("60-")).toEqual([
      ["Supplier agreement", "text"],
      ["Renewal terms", "text"],
    ]);
    expect(await matches("60 d")).toEqual([["Short", "text"]]);

    // LIKE wildcards and the escape character match literally in the text as in titles.
    expect(await matches("5%x")).toEqual([["Literal symbols", "text"]]);
    expect(await matches("a_b")).toEqual([["Literal symbols", "text"]]);
    expect(await matches("c\\d")).toEqual([["Literal symbols", "text"]]);
    expect(await matches("no such words")).toEqual([]);

    // Filters narrow a text search as they do a title search.
    expect(await matches("notice", { status: "analyzed" })).toEqual([
      ["Supplier agreement", "text"],
      ["Short", "text"],
    ]);
    expect(await matches("notice", { status: "draft", added: "7d" })).toEqual([["Renewal terms", "text"]]);
    expect(await matches("notice", { added: "7d" })).toHaveLength(3);

    // Without a search, rows carry no match and the standalone list is unchanged.
    const list = await listContractsByUserId(owner, {}, true);
    expect(list.data.map((row) => row.title)).toEqual(
      rows.filter(([, , , , inProject]) => !inProject).map(([title]) => title),
    );
    expect(list.data.every((row) => !("match" in row))).toBe(true);
    const filtered = await listContractsByUserId(owner, {}, true, null, { status: "analyzed" });
    expect(filtered.data.every((row) => !("match" in row))).toBe(true);

    // The other owner finds only their own contract.
    const intruder = await listContractsByUserId("text-search-intruder", {}, false, "60-day notice");
    expect(intruder.data.map((row) => [row.title, row.match?.in])).toEqual([["Intruder contract", "text"]]);
    expect(JSON.stringify(intruder)).not.toContain("Supplier");
  });

  it("cuts an excerpt at the start or end of the text without a cut mark there, and widens it for a long search", async () => {
    const owner = "text-search-owner";
    const long = "x".repeat(400);
    const term = `needle ${"y".repeat(190)}`;
    await pool.current!.query(
      `insert into contracts (user_id, title, text_content, created_at) values
         ($1, 'Edge start', $2, now() - interval '1 day'),
         ($1, 'Edge end', $3, now() - interval '1 day 1 minute'),
         ($1, 'Long search', $4, now() - interval '1 day 2 minutes')`,
      [owner, `edgestartword ${long}`, `${long} edgeendword`, `${long} ${term} ${long}`],
    );
    const snippet = async (search: string) => {
      const page = await listContractsByUserId(owner, {}, false, search);
      expect(page.data).toHaveLength(1);
      const match = page.data[0]!.match;
      if (match?.in !== "text") throw new Error("expected a text match");
      return match.snippet;
    };

    const start = await snippet("edgestartword");
    expect(start.startsWith("edgestartword ")).toBe(true);
    expect(start.endsWith("x…")).toBe(true);
    expect([...start].length).toBe(CONTRACT_SEARCH_EXCERPT_LENGTH + 1);

    const end = await snippet("edgeendword");
    expect(end.startsWith("…x")).toBe(true);
    expect(end.endsWith(" edgeendword")).toBe(true);
    expect([...end].length).toBe(CONTRACT_SEARCH_EXCERPT_LENGTH + 1);

    // A search longer than the usual excerpt still fits whole, and the excerpt stays bounded.
    const longMatch = await snippet(term);
    expect(longMatch).toBe(`…${term}…`);
    expect([...longMatch].length).toBeLessThanOrEqual(MAX_CONTRACT_SEARCH_LENGTH + 2);
  });

  it("pages through mixed title and text matches with the matching total and no duplicates or gaps", async () => {
    const owner = "text-search-paging-owner";
    // 120 contracts a minute apart: every third has the term in its title, the next in its text only.
    await pool.current!.query(
      `insert into contracts (user_id, title, text_content, created_at)
       select $1,
              case when n % 3 = 0 then 'Paged title ' || n else 'Contract ' || n end,
              case when n % 3 = 1 then 'Clause ' || n || ' is PAGED here.' when n % 3 = 0 then 'paged too' else 'nothing' end,
              now() - n * interval '1 minute'
       from generate_series(1, 120) as n`,
      [owner],
    );

    const first = await listContractsByUserId(owner, { offset: 0 }, true, "paged");
    const second = await listContractsByUserId(owner, { offset: 50 }, true, "paged");
    expect([first.total, first.data.length, second.total, second.data.length]).toEqual([80, 50, 80, 30]);
    const rows = [...first.data, ...second.data];
    expect(new Set(rows.map((row) => row.id)).size).toBe(80);
    const expected = Array.from({ length: 120 }, (_, index) => index + 1)
      .filter((n) => n % 3 !== 2)
      .map((n) => (n % 3 === 0 ? [`Paged title ${n}`, "title"] : [`Contract ${n}`, "text"]));
    expect(rows.map((row) => [row.title, row.match?.in])).toEqual(expected);
    const textRow = rows.find((row) => row.title === "Contract 1")!;
    expect(textRow.match).toEqual({ in: "text", snippet: "Clause 1 is PAGED here." });
  });

  it("finds a contract by the owner's decisions and notes, labels whose words matched, and never another owner's", async () => {
    const owner = "own-words-owner";
    const intruder = "own-words-intruder";
    const revision = (digit: string) => `sha256:${digit.repeat(64)}`;
    const contract = async (title: string, text: string | null, status = "DRAFT", minutesAgo = 0) => {
      const { rows } = await pool.current!.query<{ id: string }>(
        `insert into contracts (user_id, title, text_content, status, created_at)
         values ($1, $2, $3, $4, now() - $5 * interval '1 minute') returning id`,
        [owner, title, text, status, minutesAgo],
      );
      return rows[0]!.id;
    };
    const decide = async (
      contractId: string,
      { state, reason = "", label = "An item", key = "v1:finding:item", rev = "a", userId = owner, minutesAgo = 0 }:
        { state: string; reason?: string; label?: string; key?: string; rev?: string; userId?: string; minutesAgo?: number },
    ) =>
      pool.current!.query(
        // analysis_id is null: the decision outlived its analysis, and is still the owner's words.
        `insert into clarify_decisions (contract_id, user_id, item_key, source_revision, state, reason, item_label, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, date_trunc('milliseconds', now()) - $8 * interval '1 minute')`,
        [contractId, userId, key, revision(rev), state, reason, label, minutesAgo],
      );
    const note = async (contractId: string, acceptanceReasons: string, openQuestions: string, userId = owner) =>
      pool.current!.query(
        `insert into contract_notes (contract_id, user_id, acceptance_reasons, open_questions) values ($1, $2, $3, $4)`,
        [contractId, userId, acceptanceReasons, openQuestions],
      );

    const lateFee = await contract("Flat lease", "Rent is due monthly. A late fee applies after five days.", "ANALYZED", 1);
    await decide(lateFee, { state: "accepted", reason: "I accepted the LATE FEE because it is capped at 20." });
    const longNote = await contract("Gym membership", "Membership terms.", "DRAFT", 2);
    // A 10,000-character note with the match in the middle returns one bounded excerpt.
    await note(longNote, "", `NOTE-START ${"blah ".repeat(990)}zephyrword ${"blah ".repeat(980)}NOTE-END`);
    const reasonsFirst = await contract("Quiet office", "Office terms.", "ANALYZED", 3);
    await note(reasonsFirst, "Cheap, quiet and quokka-approved.", "Is it quokka-proof?");
    const byLabel = await contract("Phone plan", "Plan terms.", "DRAFT", 4);
    // Saved on an earlier revision of the text: still searchable, by its saved item label too.
    await decide(byLabel, { state: "open", label: "Early termination charge applies", rev: "b" });
    const newest = await contract("Storage unit", "Unit terms.", "DRAFT", 5);
    await decide(newest, { state: "resolved", reason: "Deposit returned in full.", key: "v1:finding:old", minutesAgo: 10 });
    await decide(newest, { state: "open", reason: "Deposit timing still unclear.", key: "v1:finding:new", minutesAgo: 1 });
    // Precedence: title, then decision, then notes, then contract text.
    await decide(await contract("Late fee schedule", "Schedule.", "DRAFT", 6), { state: "open", reason: "The late fee is fine." });
    const overText = await contract("Agency agreement", "The brokerage fee is 3% and parking is included.", "DRAFT", 7);
    await decide(overText, { state: "resolved", reason: "Brokerage fee negotiated down." });
    await note(overText, "", "Parking for pets?");
    const notesOverText = await contract("Parking permit", null, "DRAFT", 8);
    await note(notesOverText, "Covered parking", "");
    await contract("Garage rental", "Covered parking bay 4.", "DRAFT", 9);
    const literal = await contract("Refunds", "Refund terms.", "DRAFT", 10);
    await note(literal, "It is 100% refundable.", "");
    await note(await contract("Lookalike refunds", "Refund terms.", "DRAFT", 11), "It is 1000 refundable.", "");

    // Another owner's words never match, even rows pointing at this owner's contracts.
    const plain = await contract("Plain contract", "Nothing to see.", "DRAFT", 12);
    await decide(plain, { state: "open", reason: "intrudersecret late fee", userId: intruder });
    await note(plain, "intrudernote zephyrword", "", intruder);
    const { rows: [intruderContract] } = await pool.current!.query<{ id: string }>(
      `insert into contracts (user_id, title, text_content) values ($1, 'Intruder lease', 'Nothing.') returning id`,
      [intruder],
    );
    await decide(intruderContract!.id, { state: "open", reason: "My own late fee, intrudersecret.", userId: intruder });
    await note(intruderContract!.id, "zephyrword intrudernote", "", intruder);

    const search = async (term: string, filters: Parameters<typeof listContractsByUserId>[4] = {}) => {
      const page = await listContractsByUserId(owner, {}, true, term, filters);
      expect(page.data.every((row) => row.userId === owner)).toBe(true);
      expect(page.total).toBe(page.data.length);
      const serialized = JSON.stringify(page);
      expect(serialized).not.toContain("intruder");
      expect(serialized).not.toContain("NOTE-START");
      expect(serialized).not.toContain("NOTE-END");
      return page;
    };
    const matches = async (term: string, filters: Parameters<typeof listContractsByUserId>[4] = {}) =>
      (await search(term, filters)).data.map((row) => [row.title, row.match]);

    // A decision's reason, labelled with its state; the excerpt keeps the owner's own case.
    expect(await matches("late fee")).toEqual([
      ["Flat lease", { in: "decision", state: "accepted", snippet: "I accepted the LATE FEE because it is capped at 20." }],
      ["Late fee schedule", { in: "title" }],
    ]);
    // Only the saved item label matches, on a decision from an earlier text revision.
    expect(await matches("termination charge")).toEqual([
      ["Phone plan", { in: "decision", state: "open", snippet: "Early termination charge applies" }],
    ]);
    // Of two matching decisions, the most recently updated one is shown.
    expect(await matches("deposit")).toEqual([
      ["Storage unit", { in: "decision", state: "open", snippet: "Deposit timing still unclear." }],
    ]);
    // A note only: its field, and an excerpt from why the owner would accept before open questions.
    expect(await matches("quokka")).toEqual([
      ["Quiet office", { in: "notes", field: "acceptance_reasons", snippet: "Cheap, quiet and quokka-approved." }],
    ]);
    expect(await matches("quokka-proof")).toEqual([
      ["Quiet office", { in: "notes", field: "open_questions", snippet: "Is it quokka-proof?" }],
    ]);
    const long = (await search("zephyrword")).data;
    expect(long.map((row) => [row.title, row.match?.in, row.match?.in === "notes" && row.match.field])).toEqual([
      ["Gym membership", "notes", "open_questions"],
    ]);
    const longSnippet = long[0]!.match?.in === "notes" ? long[0]!.match.snippet : "";
    expect(longSnippet).toMatch(/^…(blah )+zephyrword( blah)+…$/);
    expect([...longSnippet].length).toBeLessThanOrEqual(CONTRACT_SEARCH_EXCERPT_LENGTH + 2);

    // The owner's words win over contract text: a decision over notes and text, notes over text.
    expect(await matches("brokerage")).toEqual([
      ["Agency agreement", { in: "decision", state: "resolved", snippet: "Brokerage fee negotiated down." }],
    ]);
    expect(await matches("pets")).toEqual([
      ["Agency agreement", { in: "notes", field: "open_questions", snippet: "Parking for pets?" }],
    ]);
    expect(await matches("covered parking")).toEqual([
      ["Parking permit", { in: "notes", field: "acceptance_reasons", snippet: "Covered parking" }],
      ["Garage rental", { in: "text", snippet: "Covered parking bay 4." }],
    ]);
    expect((await matches("parking")).map(([title, match]) => [title, (match as { in: string }).in])).toEqual([
      ["Agency agreement", "notes"],
      ["Parking permit", "title"],
      ["Garage rental", "text"],
    ]);

    // LIKE wildcards match literally in notes too.
    expect((await matches("100%")).map(([title]) => title)).toEqual(["Refunds"]);

    // Shorter than 3 code points matches titles only, never the owner's words.
    expect(await matches("qu")).toEqual([["Quiet office", { in: "title" }]]);
    expect(await matches("20")).toEqual([]);

    // Filters still combine with a search of the owner's words.
    expect((await matches("late fee", { status: "analyzed" })).map(([title]) => title)).toEqual(["Flat lease"]);
    expect((await matches("quokka", { status: "draft" })).map(([title]) => title)).toEqual([]);

    // Another owner's rows never match, and they find only their own contract.
    expect(await matches("intrudersecret")).toEqual([]);
    expect(await matches("intrudernote")).toEqual([]);
    const theirs = await listContractsByUserId(intruder, {}, false, "zephyrword");
    expect(theirs.data.map((row) => [row.title, row.match?.in])).toEqual([["Intruder lease", "notes"]]);
    expect(theirs.total).toBe(1);
    expect(JSON.stringify(theirs)).not.toContain("blah");
  });

  it("pages through notes and decision matches with the matching total and no duplicates or gaps", async () => {
    const owner = "own-words-paging-owner";
    // 90 contracts a minute apart: every third has a matching decision, the next a matching note.
    const { rows: created } = await pool.current!.query<{ id: string; n: number }>(
      `insert into contracts (user_id, title, text_content, created_at)
       select $1, 'Contract ' || n, 'Nothing here.', now() - n * interval '1 minute'
       from generate_series(1, 90) as n
       returning id, (regexp_replace(title, '\\D', '', 'g'))::integer as n`,
      [owner],
    );
    for (const { id, n } of created) {
      if (n % 3 === 0) {
        await pool.current!.query(
          `insert into clarify_decisions (contract_id, user_id, item_key, source_revision, state, reason, item_label)
           values ($1, $2, 'v1:finding:x', $3, 'open', $4, 'Item')`,
          [id, owner, `sha256:${"c".repeat(64)}`, `Decided ${n}: wombat clause.`],
        );
      } else if (n % 3 === 1) {
        await pool.current!.query(
          `insert into contract_notes (contract_id, user_id, acceptance_reasons) values ($1, $2, $3)`,
          [id, owner, `Wombat note ${n}`],
        );
      }
    }

    const first = await listContractsByUserId(owner, { offset: 0, limit: 25 }, true, "wombat");
    const second = await listContractsByUserId(owner, { offset: 25, limit: 25 }, true, "wombat");
    const third = await listContractsByUserId(owner, { offset: 50, limit: 25 }, true, "wombat");
    expect([first.total, second.total, third.total]).toEqual([60, 60, 60]);
    expect([first.data.length, second.data.length, third.data.length]).toEqual([25, 25, 10]);
    const rows = [...first.data, ...second.data, ...third.data];
    expect(new Set(rows.map((row) => row.id)).size).toBe(60);
    const expected = Array.from({ length: 90 }, (_, index) => index + 1)
      .filter((n) => n % 3 !== 2)
      .map((n) => [`Contract ${n}`, n % 3 === 0 ? "decision" : "notes"]);
    expect(rows.map((row) => [row.title, row.match?.in])).toEqual(expected);
    expect(rows.find((row) => row.title === "Contract 3")!.match).toEqual({
      in: "decision", state: "open", snippet: "Decided 3: wombat clause.",
    });
    expect(rows.find((row) => row.title === "Contract 1")!.match).toEqual({
      in: "notes", field: "acceptance_reasons", snippet: "Wombat note 1",
    });
  });

  it("finds a contract by its latest analysis's findings and questions, labelled as the analysis, and never another owner's", async () => {
    const owner = "analysis-search-owner";
    const intruder = "analysis-search-intruder";
    let inserted = 0;
    const contract = async (title: string, text: string | null, { status = "ANALYZED", userId = owner } = {}) => {
      const { rows } = await pool.current!.query<{ id: string }>(
        `insert into contracts (user_id, title, text_content, status, created_at)
         values ($1, $2, $3, $4, now() - $5 * interval '1 minute') returning id`,
        [userId, title, text, status, inserted++],
      );
      return rows[0]!.id;
    };
    const flag = (type: unknown, explanation: unknown, quote = "Quoted contract wording.") => ({
      type, severity: 4, explanation, where: "Clause 9 marmotwhere", confidence: 80,
      evidence: { quote, segment: "Section marmotsegment" },
    });
    const analyse = async (contractId: string, resultJson: unknown, minutesAgo = 0) =>
      pool.current!.query(
        `insert into analyses (contract_id, result_json, created_at) values ($1, $2::jsonb, now() - $3 * interval '1 minute')`,
        [contractId, JSON.stringify(resultJson), minutesAgo],
      );
    const result = (red_flags: unknown, questions_to_ask: unknown, extra: Record<string, unknown> = {}) => ({
      summary: { one_liner: "A summary mentioning marmotsummary." },
      red_flags,
      next_actions: { questions_to_ask, email_template: "Dear marmotemail," },
      ...extra,
    });

    // A finding's explanation; its excerpt is cut from the explanation, in the analysis's case.
    const byExplanation = await contract("Software licence", "The licence renews each year.");
    await analyse(byExplanation, result(
      [flag("Payment terms", "Fees are due upfront."), flag("Renewal", "An Auto-Renewal TRAP: the licence renews unless cancelled.")],
      ["Can fees be paid monthly?"],
    ));
    // Only a finding's type matches: the excerpt is the type.
    const byType = await contract("Gym membership", "Membership terms.");
    await analyse(byType, result([flag("Cancellation lock-in", "Leaving costs three months' fees.")], []));
    // Only a question matches.
    const byQuestion = await contract("Design agreement", "The designer delivers drafts.");
    await analyse(byQuestion, result([flag("Scope", "Scope is vague.")], ["Who owns the IP clause output?", "Is the ip clause negotiable?"]));
    // Of two matching findings, the first in stored order is shown.
    const twoFindings = await contract("Hosting contract", "Hosting terms.");
    await analyse(twoFindings, result(
      [flag("Uptime", "First wallabyterm: uptime is not guaranteed."), flag("Support", "Second wallabyterm: support is email only.")],
      ["Is there a wallabyterm credit?"],
    ));
    // A long explanation returns one bounded excerpt around the match.
    const longFinding = await contract("Long analysis", "Short text.");
    await analyse(longFinding, result(
      [flag("Liability", `FLAG-START ${"blah ".repeat(990)}numbatword ${"blah ".repeat(980)}FLAG-END`)], [],
    ));
    // Only an earlier analysis said it: no match.
    const earlier = await contract("Re-analysed lease", "Rent is due monthly.");
    await analyse(earlier, result([flag("Quokkaflag", "Quokkaflag explanation.")], ["Ask about quokkaquestion?"]), 10);
    await analyse(earlier, result([flag("Deposit", "Deposit is high.")], ["Is the deposit refundable?"]));
    // Only quotations, locations, segments, the summary and the email template say it: no match.
    const quoted = await contract("Quoted lease", "Nothing relevant here.");
    await analyse(quoted, result([flag("Notice", "Notice is short.", "The marmotquote clause applies.")], []));
    // Malformed or older analyses: no error and no match, even when other JSON holds the term.
    const malformed: Array<[string, unknown]> = [
      ["Missing arrays", { summary: "kiwiterm" }],
      ["Null arrays", { red_flags: null, next_actions: null, note: "kiwiterm" }],
      ["Object flags", { red_flags: { type: "kiwiterm", explanation: "kiwiterm" }, next_actions: { questions_to_ask: "kiwiterm?" } }],
      ["String next actions", { red_flags: [], next_actions: "kiwiterm" }],
      ["Odd elements", { red_flags: ["kiwiterm", 5, null, { type: 7, explanation: { text: "kiwiterm" } }], next_actions: { questions_to_ask: [{ text: "kiwiterm" }, 3, null] } }],
      ["Array result", ["kiwiterm"]],
    ];
    for (const [title, json] of malformed) await analyse(await contract(title, "No match in text."), json);
    // A string element beside malformed ones still matches.
    const mixed = await contract("Mixed questions", "Mixed.");
    await analyse(mixed, { red_flags: [null, "x", { type: "Kiwi-adjacent", explanation: 5 }], next_actions: { questions_to_ask: [null, 4, "Ask about kiwiterm?"] } });

    // Precedence: notes over a finding; a finding over a question; a finding over the text.
    const notesOverFinding = await contract("Notes first", "Contract mentions platypus.");
    await analyse(notesOverFinding, result([flag("Platypus", "Platypus clause.")], ["Platypus?"]));
    await pool.current!.query(
      `insert into contract_notes (contract_id, user_id, acceptance_reasons, open_questions) values ($1, $2, 'Platypus is fine by me.', '')`,
      [notesOverFinding, owner],
    );
    const findingOverQuestion = await contract("Finding first", "Echidna in the text too.");
    await analyse(findingOverQuestion, result([flag("Echidna risk", "Echidna explanation.")], ["Echidna question?"]));
    const questionOverText = await contract("Question first", "Echidna in the text.");
    await analyse(questionOverText, result([], ["What about the echidna?"]));
    await contract("Text only", "An echidna appears only here.");
    await contract("Echidna title", "Nothing.");

    // Another owner's analyses never match, even one on this owner's contract.
    const plain = await contract("Plain contract", "Nothing to see.");
    await analyse(plain, result([flag("Other", "Other.")], []), 5);
    const theirs = await contract("Intruder licence", "Nothing.", { userId: intruder });
    await analyse(theirs, result([flag("intruderflag auto-renewal trap", "auto-renewal trap")], ["intruderquestion ip clause?"]));

    const search = async (term: string, filters: Parameters<typeof listContractsByUserId>[4] = {}) => {
      const page = await listContractsByUserId(owner, {}, true, term, filters);
      expect(page.data.every((row) => row.userId === owner)).toBe(true);
      expect(page.total).toBe(page.data.length);
      const serialized = JSON.stringify(page);
      expect(serialized).not.toContain("intruder");
      expect(serialized).not.toContain("FLAG-START");
      expect(serialized).not.toContain("FLAG-END");
      return page;
    };
    const matches = async (term: string, filters: Parameters<typeof listContractsByUserId>[4] = {}) =>
      (await search(term, filters)).data.map((row) => [row.title, row.match]);

    expect(await matches("auto-renewal trap")).toEqual([
      ["Software licence", { in: "finding", snippet: "An Auto-Renewal TRAP: the licence renews unless cancelled." }],
    ]);
    expect(await matches("lock-in")).toEqual([["Gym membership", { in: "finding", snippet: "Cancellation lock-in" }]]);
    expect(await matches("ip clause")).toEqual([
      ["Design agreement", { in: "question", snippet: "Who owns the IP clause output?" }],
    ]);
    expect(await matches("wallabyterm")).toEqual([
      ["Hosting contract", { in: "finding", snippet: "First wallabyterm: uptime is not guaranteed." }],
    ]);
    const long = (await search("numbatword")).data;
    expect(long.map((row) => [row.title, row.match?.in])).toEqual([["Long analysis", "finding"]]);
    const longSnippet = long[0]!.match?.in === "finding" ? long[0]!.match.snippet : "";
    expect(longSnippet).toMatch(/^…(blah )+numbatword( blah)+…$/);
    expect([...longSnippet].length).toBeLessThanOrEqual(CONTRACT_SEARCH_EXCERPT_LENGTH + 2);

    // Only the latest analysis counts.
    expect(await matches("quokkaflag")).toEqual([]);
    expect(await matches("quokkaquestion")).toEqual([]);
    expect(await matches("refundable")).toEqual([
      ["Re-analysed lease", { in: "question", snippet: "Is the deposit refundable?" }],
    ]);
    // Never quotations, locations, segments, the summary or other JSON.
    for (const term of ["marmotquote", "marmotwhere", "marmotsegment", "marmotsummary", "marmotemail", "severity", "red_flags"]) {
      expect(await matches(term)).toEqual([]);
    }
    // Malformed analyses neither error nor match; a string question beside them still does.
    expect(await matches("kiwiterm")).toEqual([
      ["Mixed questions", { in: "question", snippet: "Ask about kiwiterm?" }],
    ]);

    // Precedence: title, then notes, then a finding, then a question, then contract text.
    expect(await matches("platypus")).toEqual([
      ["Notes first", { in: "notes", field: "acceptance_reasons", snippet: "Platypus is fine by me." }],
    ]);
    expect(await matches("echidna")).toEqual([
      ["Finding first", { in: "finding", snippet: "Echidna explanation." }],
      ["Question first", { in: "question", snippet: "What about the echidna?" }],
      ["Text only", { in: "text", snippet: "An echidna appears only here." }],
      ["Echidna title", { in: "title" }],
    ]);

    // Shorter than 3 code points matches titles only, never the analysis.
    expect(await matches("ip")).toEqual([["Gym membership", { in: "title" }]]);

    // Filters still combine with an analysis search.
    await pool.current!.query(`update contracts set status = 'DRAFT', created_at = now() - interval '40 days' where id = $1`, [questionOverText]);
    expect((await matches("echidna", { status: "analyzed" })).map(([title]) => title)).toEqual([
      "Finding first", "Text only", "Echidna title",
    ]);
    expect((await matches("echidna", { added: "30d" })).map(([title]) => title)).toEqual([
      "Finding first", "Text only", "Echidna title",
    ]);
    expect((await matches("echidna", { status: "draft" })).map(([title]) => title)).toEqual(["Question first"]);
    expect(await matches("auto-renewal", { decisions: "open" })).toEqual([]);

    // The other owner finds only their own contract.
    const theirPage = await listContractsByUserId(intruder, {}, false, "auto-renewal trap");
    expect(theirPage.data.map((row) => [row.title, row.match?.in])).toEqual([["Intruder licence", "finding"]]);
    expect(theirPage.total).toBe(1);
  });

  it("pages through analysis matches with the matching total and no duplicates or gaps", async () => {
    const owner = "analysis-search-paging-owner";
    // 90 contracts a minute apart: every third has a matching finding, the next a matching question.
    const { rows: created } = await pool.current!.query<{ id: string; n: number }>(
      `insert into contracts (user_id, title, text_content, created_at)
       select $1, 'Contract ' || n, 'Nothing here.', now() - n * interval '1 minute'
       from generate_series(1, 90) as n
       returning id, (regexp_replace(title, '\\D', '', 'g'))::integer as n`,
      [owner],
    );
    for (const { id, n } of created) {
      const finding = n % 3 === 0 ? `Finding ${n}: bilby clause.` : "Unrelated finding.";
      const question = n % 3 === 1 ? `Question ${n}: bilby?` : "Unrelated question?";
      await pool.current!.query(
        `insert into analyses (contract_id, result_json) values ($1, $2::jsonb)`,
        [id, JSON.stringify({ red_flags: [{ type: "Risk", explanation: finding }], next_actions: { questions_to_ask: [question] } })],
      );
    }

    const pages = await Promise.all(
      [0, 25, 50].map((offset) => listContractsByUserId(owner, { offset, limit: 25 }, true, "bilby")),
    );
    expect(pages.map((page) => [page.total, page.data.length])).toEqual([[60, 25], [60, 25], [60, 10]]);
    const rows = pages.flatMap((page) => page.data);
    expect(new Set(rows.map((row) => row.id)).size).toBe(60);
    const expected = Array.from({ length: 90 }, (_, index) => index + 1)
      .filter((n) => n % 3 !== 2)
      .map((n) => [`Contract ${n}`, n % 3 === 0 ? "finding" : "question"]);
    expect(rows.map((row) => [row.title, row.match?.in])).toEqual(expected);
    expect(rows.find((row) => row.title === "Contract 3")!.match).toEqual({ in: "finding", snippet: "Finding 3: bilby clause." });
    expect(rows.find((row) => row.title === "Contract 1")!.match).toEqual({ in: "question", snippet: "Question 1: bilby?" });
  });

  it("filters every owned contract by analysis status and added date, alone or with a title search", async () => {
    const owner = "filter-owner";
    const project = await createProjectForUser({ userId: owner, title: "Property" });
    // [title, status, days ago, in the project]
    const rows: Array<[string, string, number, boolean]> = [
      ["Fresh lease", "ANALYZED", 0, false],
      ["Fresh draft lease", "DRAFT", 3, true],
      ["Month-old agreement", "ANALYZED", 20, true],
      ["Month-old lease draft", "DRAFT", 29, false],
      ["Old lease", "ANALYZED", 100, false],
      ["Ancient draft", "DRAFT", 400, false],
    ];
    const ids = new Map<string, string>();
    for (const [title, status, daysAgo, inProject] of rows) {
      const { rows: inserted } = await pool.current!.query<{ id: string }>(
        `insert into contracts (user_id, project_id, title, status, created_at)
         values ($1, $2, $3, $4, now() - $5 * interval '1 day')
         returning id`,
        [owner, inProject ? project.id : null, title, status, daysAgo],
      );
      ids.set(title, inserted[0]!.id);
    }
    // Another owner's contracts match every filter and must never appear.
    await pool.current!.query(
      `insert into contracts (user_id, title, status) values ($1, 'Intruder lease', 'ANALYZED'), ($1, 'Intruder draft', 'DRAFT')`,
      ["filter-intruder"],
    );

    const titles = async (filters: Parameters<typeof listContractsByUserId>[4], search: string | null = null) => {
      // The dashboard asks for standalone contracts; a filter spans projects anyway.
      const page = await listContractsByUserId(owner, {}, true, search, filters);
      expect(page.data.every((row) => row.userId === owner)).toBe(true);
      expect(page.total).toBe(page.data.length);
      return page.data.map((row) => row.title);
    };

    expect(await titles({ status: "analyzed" })).toEqual(["Fresh lease", "Month-old agreement", "Old lease"]);
    expect(await titles({ status: "draft" })).toEqual(["Fresh draft lease", "Month-old lease draft", "Ancient draft"]);
    expect(await titles({ added: "7d" })).toEqual(["Fresh lease", "Fresh draft lease"]);
    expect(await titles({ added: "30d" })).toEqual([
      "Fresh lease", "Fresh draft lease", "Month-old agreement", "Month-old lease draft",
    ]);
    expect(await titles({ added: "365d" })).toEqual([
      "Fresh lease", "Fresh draft lease", "Month-old agreement", "Month-old lease draft", "Old lease",
    ]);
    expect(await titles({ status: "draft", added: "30d" })).toEqual(["Fresh draft lease", "Month-old lease draft"]);
    expect(await titles({ status: "draft", added: "30d" }, "LEASE DRAFT")).toEqual(["Month-old lease draft"]);
    expect(await titles({ status: "analyzed", added: "7d" }, "agreement")).toEqual([]);
    // Results filed in a project name it.
    const inProject = await listContractsByUserId(owner, {}, true, null, { status: "draft", added: "7d" });
    expect(inProject.data.map((row) => [row.id, row.projectTitle])).toEqual([
      [ids.get("Fresh draft lease"), "Property"],
    ]);

    // Without filters the standalone list is unchanged; empty filters are no filters.
    const standalone = ["Fresh lease", "Month-old lease draft", "Old lease", "Ancient draft"];
    expect(await titles({})).toEqual(standalone);
    expect(await titles({ status: null, added: null })).toEqual(standalone);
    expect((await listContractsByUserId("filter-intruder", {}, false, null, { status: "draft" })).data.map((row) => row.title))
      .toEqual(["Intruder draft"]);
  });

  it("pages through more than one page of filtered contracts with the filtered total", async () => {
    const owner = "filter-paging-owner";
    // 120 contracts a day apart; the even-numbered ones are analyzed.
    await pool.current!.query(
      `insert into contracts (user_id, title, status, created_at)
       select $1, 'Contract ' || n, case when n % 2 = 0 then 'ANALYZED' else 'DRAFT' end,
              now() - n * interval '1 day' + interval '1 hour'
       from generate_series(1, 120) as n`,
      [owner],
    );

    const first = await listContractsByUserId(owner, { offset: 0 }, true, null, { status: "analyzed" });
    const second = await listContractsByUserId(owner, { offset: 50 }, true, null, { status: "analyzed" });
    expect([first.total, first.data.length, second.total, second.data.length]).toEqual([60, 50, 60, 10]);
    const seen = [...first.data, ...second.data].map((row) => row.title);
    expect(new Set(seen).size).toBe(60);
    expect(seen[0]).toBe("Contract 2");
    expect(seen.at(-1)).toBe("Contract 120");

    // Contracts 1-30 fall in the last 30 days (each is n days old less an hour); 15 are drafts.
    const recentDrafts = await listContractsByUserId(owner, { limit: 10 }, true, null, { status: "draft", added: "30d" });
    expect([recentDrafts.total, recentDrafts.data.length]).toEqual([15, 10]);
    expect(recentDrafts.data[0]?.title).toBe("Contract 1");
  });

  describe("still-open decisions filter", () => {
    const revision = (digit: string) => `sha256:${digit.repeat(64)}`;
    // Decisions name questions the analyses list, so the page attaches them to an item.
    const ITEM = "Who pays for repairs?";
    const OTHER = "Can the tenancy end early?";
    const QUESTIONS = [ITEM, OTHER];
    const nextActions = (questions: string[]) => ({ questions_to_ask: questions, email_templates: [] });
    let inserted = 0;
    const insertContract = async (
      userId: string,
      title: string,
      { status = "ANALYZED", daysAgo = 0, projectId = null as string | null } = {},
    ) => {
      const { rows } = await pool.current!.query<{ id: string }>(
        `insert into contracts (user_id, project_id, title, status, created_at)
         values ($1, $2, $3, $4, now() - $5 * interval '1 day' - $6 * interval '1 second') returning id`,
        // The title's position orders contracts created the same day, newest first.
        [userId, projectId, title, status, daysAgo, inserted++],
      );
      return rows[0]!.id;
    };
    /**
     * An analysis whose source names `sourceContractId` (default: the contract), or has no source,
     * and which asks `questions` (default: both items).
     */
    const analyse = async (
      contractId: string,
      rev: string | null,
      {
        minutesAgo = 0,
        id = null as string | null,
        sourceContractId = contractId,
        questions = QUESTIONS,
      } = {},
    ) => {
      const { rows } = await pool.current!.query<{ id: string }>(
        `insert into analyses (id, contract_id, result_json, created_at)
         values (coalesce($1::uuid, gen_random_uuid()), $2, $3, now() - $4 * interval '1 minute') returning id`,
        [
          id,
          contractId,
          rev === null
            ? { summary: "Saved before quotations existed." }
            : {
                source: { contract_id: sourceContractId, revision: revision(rev), index_unit: "unicode-code-points" },
                next_actions: nextActions(questions),
              },
          minutesAgo,
        ],
      );
      return rows[0]!.id;
    };
    const decide = async (
      userId: string,
      contractId: string,
      state: string,
      rev: string,
      { key = questionDecisionKey(ITEM), analysisId = null as string | null } = {},
    ) =>
      pool.current!.query(
        `insert into clarify_decisions (contract_id, user_id, item_key, source_revision, analysis_id, state, item_label)
         values ($1, $2, $3, $4, $5, $6, 'An item')`,
        [contractId, userId, key, revision(rev), analysisId, state],
      );

    it("lists exactly the owner's contracts with an open decision on their latest analysis's revision", async () => {
      const owner = "open-decisions-owner";
      const intruder = "open-decisions-intruder";
      const project = await createProjectForUser({ userId: owner, title: "Property" });

      // Listed: an open decision on the latest analysis's revision, beside settled ones.
      const current = await insertContract(owner, "Open lease");
      await analyse(current, "a");
      await decide(owner, current, "open", "a");
      await decide(owner, current, "resolved", "a", { key: questionDecisionKey(OTHER) });
      // Listed: re-analysed on unchanged text; the open decision was saved on the first analysis.
      const reanalysed = await insertContract(owner, "Re-analysed lease", { projectId: project.id });
      const first = await analyse(reanalysed, "b", { minutesAgo: 10 });
      await analyse(reanalysed, "b");
      await decide(owner, reanalysed, "open", "b", { analysisId: first });
      // Listed: the analysis names the contract in upper case, as analysisSourceRevision allows.
      const upper = await insertContract(owner, "Upper-case source agreement", { status: "DRAFT", daysAgo: 40 });
      await analyse(upper, "c", { sourceContractId: upper.toUpperCase() });
      await decide(owner, upper, "open", "c");
      // Listed: two analyses created at the same moment; the higher id is the latest.
      const tie = await insertContract(owner, "Tied lease");
      await pool.current!.query(
        `insert into analyses (id, contract_id, result_json, created_at)
         values ($1, $3::uuid, jsonb_build_object('source', jsonb_build_object('contract_id', $3::text, 'revision', $4::text, 'index_unit', 'unicode-code-points'), 'next_actions', $7::jsonb), $5),
                ($2, $3::uuid, jsonb_build_object('source', jsonb_build_object('contract_id', $3::text, 'revision', $6::text, 'index_unit', 'unicode-code-points'), 'next_actions', $7::jsonb), $5)`,
        ["00000000-0000-4000-8000-000000000001", "ffffffff-ffff-4fff-bfff-ffffffffffff", tie, revision("d"), "2026-01-01T00:00:00Z", revision("e"), nextActions(QUESTIONS)],
      );
      await decide(owner, tie, "open", "e");

      // Not listed: the only open decision is on an older revision.
      const older = await insertContract(owner, "Older-text lease");
      await analyse(older, "a", { minutesAgo: 10 });
      await analyse(older, "f");
      await decide(owner, older, "open", "a");
      await decide(owner, older, "resolved", "f");
      // Not listed: every decision on the current revision is settled.
      const settled = await insertContract(owner, "Settled lease");
      await analyse(settled, "a");
      await decide(owner, settled, "resolved", "a");
      await decide(owner, settled, "accepted", "a", { key: questionDecisionKey(OTHER) });
      // Not listed: never analysed, even with an open decision left behind.
      const unanalysed = await insertContract(owner, "Unanalysed lease", { status: "DRAFT" });
      await decide(owner, unanalysed, "open", "a");
      // Not listed: the latest analysis has no revision, though an earlier one did.
      const revisionless = await insertContract(owner, "Revisionless lease");
      await analyse(revisionless, "a", { minutesAgo: 10 });
      await analyse(revisionless, null);
      await decide(owner, revisionless, "open", "a");
      // Not listed: the latest analysis names another contract.
      const foreign = await insertContract(owner, "Foreign source lease");
      await analyse(foreign, "a", { sourceContractId: current });
      await decide(owner, foreign, "open", "a");
      // Not listed: the tie's lower id holds the open decision.
      const tieLower = await insertContract(owner, "Tied lower lease");
      await pool.current!.query(
        `insert into analyses (id, contract_id, result_json, created_at)
         values ($1, $3::uuid, jsonb_build_object('source', jsonb_build_object('contract_id', $3::text, 'revision', $4::text, 'index_unit', 'unicode-code-points'), 'next_actions', $7::jsonb), $5),
                ($2, $3::uuid, jsonb_build_object('source', jsonb_build_object('contract_id', $3::text, 'revision', $6::text, 'index_unit', 'unicode-code-points'), 'next_actions', $7::jsonb), $5)`,
        ["00000000-0000-4000-8000-000000000002", "ffffffff-ffff-4fff-bfff-fffffffffffe", tieLower, revision("d"), "2026-01-01T00:00:00Z", revision("e"), nextActions(QUESTIONS)],
      );
      await decide(owner, tieLower, "open", "d");
      // Not listed: another owner's open decision on this owner's contract.
      const theirDecision = await insertContract(owner, "Intruded lease");
      await analyse(theirDecision, "a");
      await decide(intruder, theirDecision, "open", "a");
      // Another owner's own contract with an open decision on its latest analysis.
      const theirs = await insertContract(intruder, "Intruder lease");
      await analyse(theirs, "a");
      await decide(intruder, theirs, "open", "a");

      const titles = async (filters: Parameters<typeof listContractsByUserId>[4], search: string | null = null) => {
        // The dashboard asks for standalone contracts; a filter spans projects anyway.
        const page = await listContractsByUserId(owner, {}, true, search, filters);
        expect(page.data.every((row) => row.userId === owner)).toBe(true);
        expect(page.total).toBe(page.data.length);
        return page.data.map((row) => row.title);
      };

      expect(await titles({ decisions: "open" })).toEqual([
        "Open lease", "Re-analysed lease", "Tied lease", "Upper-case source agreement",
      ]);
      // A contract filed in a project names it.
      const listed = await listContractsByUserId(owner, {}, true, null, { decisions: "open" });
      expect(listed.data.find((row) => row.id === reanalysed)?.projectTitle).toBe("Property");
      // Combined (AND) with the search, the status and the added date.
      expect(await titles({ decisions: "open" }, "lease")).toEqual(["Open lease", "Re-analysed lease", "Tied lease"]);
      expect(await titles({ decisions: "open" }, "re-analysed")).toEqual(["Re-analysed lease"]);
      expect(await titles({ decisions: "open", status: "draft" })).toEqual(["Upper-case source agreement"]);
      expect(await titles({ decisions: "open", status: "analyzed", added: "7d" })).toEqual([
        "Open lease", "Re-analysed lease", "Tied lease",
      ]);
      expect(await titles({ decisions: "open", added: "7d" }, "agreement")).toEqual([]);
      expect(await titles({ decisions: "open", added: "365d" }, "agreement")).toEqual(["Upper-case source agreement"]);
      // Empty filters are no filters: the standalone list, unfiltered.
      expect(await titles({ decisions: null })).not.toContain("Re-analysed lease");
      expect((await titles({ decisions: null })).length).toBe(10);

      // Resolving the open decision drops the contract; reopening brings it back.
      await pool.current!.query(
        `update clarify_decisions set state = 'resolved' where contract_id = $1 and state = 'open'`,
        [current],
      );
      expect(await titles({ decisions: "open" })).not.toContain("Open lease");
      await pool.current!.query(
        `update clarify_decisions set state = 'open' where contract_id = $1 and item_key = $2`,
        [current, questionDecisionKey(ITEM)],
      );
      expect(await titles({ decisions: "open" })).toContain("Open lease");
      // A new analysis on new text leaves the open decision behind.
      await analyse(current, "9");
      expect(await titles({ decisions: "open" })).not.toContain("Open lease");

      // The other owner finds only their own contract.
      const intruderList = await listContractsByUserId(intruder, {}, false, null, { decisions: "open" });
      expect(intruderList.data.map((row) => row.title)).toEqual(["Intruder lease"]);
      expect(intruderList.total).toBe(1);
    });

    it("pages through more than one page of contracts with still-open decisions with the filtered total", async () => {
      const owner = "open-decisions-paging-owner";
      // 120 contracts a minute apart, each analysed; every third has an open decision on it.
      const { rows: created } = await pool.current!.query<{ id: string; n: number }>(
        `insert into contracts (user_id, title, status, created_at)
         select $1, 'Contract ' || n, 'ANALYZED', now() - n * interval '1 minute'
         from generate_series(1, 120) as n
         returning id, (regexp_replace(title, '\\D', '', 'g'))::integer as n`,
        [owner],
      );
      for (const { id, n } of created) {
        await analyse(id, "a");
        await decide(owner, id, n % 3 === 0 ? "open" : "accepted", "a");
      }

      const pages = await Promise.all(
        [0, 25, 50].map((offset) => listContractsByUserId(owner, { offset, limit: 25 }, true, null, { decisions: "open" })),
      );
      expect(pages.map((page) => [page.total, page.data.length])).toEqual([[40, 25], [40, 15], [40, 0]]);
      const titles = pages.flatMap((page) => page.data.map((row) => row.title));
      expect(new Set(titles).size).toBe(40);
      expect(titles).toEqual(
        Array.from({ length: 40 }, (_, index) => `Contract ${(index + 1) * 3}`),
      );
    });

    it("lists a contract only when its page would show the open decision on an item, as the page's matcher decides", async () => {
      const owner = "open-decisions-matcher-owner";

      // Listed: the open decision's item is still in the latest analysis.
      const attached = await insertContract(owner, "Attached lease");
      await analyse(attached, "a");
      await decide(owner, attached, "open", "a");
      // Not listed: a re-analysis of unchanged text dropped the item the open decision is on.
      const dropped = await insertContract(owner, "Dropped-item lease");
      await analyse(dropped, "a", { minutesAgo: 10 });
      await analyse(dropped, "a", { questions: [OTHER] });
      await decide(owner, dropped, "open", "a");
      // Not listed: a re-analysis reworded it, so its key names no item.
      const reworded = await insertContract(owner, "Reworded-item lease");
      await analyse(reworded, "a", { minutesAgo: 10 });
      await analyse(reworded, "a", { questions: ["Who pays for the repairs, the landlord or the tenant?", OTHER] });
      await decide(owner, reworded, "open", "a");
      // Not listed: the latest analysis asks the question twice, so its key names two items.
      const ambiguous = await insertContract(owner, "Ambiguous-item lease");
      await analyse(ambiguous, "a", { questions: [ITEM, ITEM, OTHER] });
      await decide(owner, ambiguous, "open", "a");
      // Not listed: the only open decision is on an earlier revision, though its item is still there.
      const earlier = await insertContract(owner, "Earlier-revision lease");
      await analyse(earlier, "a", { minutesAgo: 10 });
      await analyse(earlier, "b");
      await decide(owner, earlier, "open", "a");
      // Listed: one open decision's item was dropped, but another open decision is attached.
      const mixed = await insertContract(owner, "Mixed lease");
      await analyse(mixed, "a", { minutesAgo: 10 });
      await analyse(mixed, "a", { questions: [OTHER] });
      await decide(owner, mixed, "open", "a");
      await decide(owner, mixed, "open", "a", { key: questionDecisionKey(OTHER) });
      // Not listed: the attached decision is resolved; the open one's item was dropped.
      const settledAttached = await insertContract(owner, "Settled-attached lease");
      await analyse(settledAttached, "a", { questions: [OTHER] });
      await decide(owner, settledAttached, "open", "a");
      await decide(owner, settledAttached, "resolved", "a", { key: questionDecisionKey(OTHER) });

      const filtered = await listContractsByUserId(owner, {}, true, null, { decisions: "open" });
      expect(filtered.data.map((row) => row.title)).toEqual(["Attached lease", "Mixed lease"]);
      expect(filtered.total).toBe(2);
      // Combined with a search that matches only dropped or ambiguous contracts: nothing at all.
      const none = await listContractsByUserId(owner, {}, true, "item lease", { decisions: "open" });
      expect([none.total, none.data]).toEqual([0, []]);
      // Paged one row at a time, the count equals the rows across every page.
      const pages = await Promise.all(
        [0, 1, 2].map((offset) => listContractsByUserId(owner, { offset, limit: 1 }, true, null, { decisions: "open" })),
      );
      expect(pages.map((page) => [page.total, page.data.map((row) => row.title)])).toEqual([
        [2, ["Attached lease"]], [2, ["Mixed lease"]], [2, []],
      ]);

      // The filter agrees with the page: a contract is listed exactly when the page's matcher, given
      // its latest analysis and every decision on it, attaches at least one open decision.
      const everyContract = await listContractsByUserId(owner, {}, false, null, {});
      expect(everyContract.total).toBe(7);
      const listed = new Set(filtered.data.map((row) => row.id));
      for (const contract of everyContract.data) {
        const snapshot = await getContractWithLatestAnalysisForUser(owner, contract.id);
        const analysis = await getAnalysisForUser(owner, contract.id, snapshot!.latestAnalysis!.id);
        const resultJson = analysis!.resultJson;
        const decisions = (await listClarifyDecisionsForUser(owner, contract.id))!;
        const keys = clarifyChecklistKeys(clarifyBeforeSigning({ contractId: contract.id, resultJson }), {
          contractId: contract.id,
          resultJson,
        });
        const { matched } = matchClarifyDecisions(decisions, keys, analysisSourceRevision(contract.id, resultJson));
        const pageShowsOpen = [...matched.values()].some((decision) => decision.state === "open");
        expect([contract.title, listed.has(contract.id)]).toEqual([contract.title, pageShowsOpen]);
      }
    });

    it("filters 200 analysed contracts with decisions quickly, and costs unfiltered listings nothing noticeable", async () => {
      const owner = "open-decisions-scale-owner";
      // Every analysis asks the three questions the decisions are on, so each decision on the
      // latest revision is attached to an item, as the page would show it.
      const scaleQuestions = {
        "older-open": "Who pays for repairs?",
        "latest-open": "Can the tenancy end early?",
        "latest-accepted": "Is the deposit refundable?",
      };
      // 200 contracts, each with two analyses (the latest on new text) and three decisions: every
      // fourth contract has an open decision on its latest analysis, the rest only on the older one.
      const { rows: created } = await pool.current!.query<{ id: string; n: number }>(
        `insert into contracts (user_id, title, status, text_content, created_at)
         select $1, 'Scale contract ' || n, 'ANALYZED', repeat('Clause text. ', 2000), now() - n * interval '1 minute'
         from generate_series(1, 200) as n
         returning id, (regexp_replace(title, '\\D', '', 'g'))::integer as n`,
        [owner],
      );
      await pool.current!.query(
        `insert into analyses (contract_id, result_json, created_at)
         select c.id,
                jsonb_build_object(
                  'summary', repeat('Summary. ', 500),
                  'source', jsonb_build_object(
                    'contract_id', c.id::text, 'revision', 'sha256:' || repeat(r.digit, 64), 'index_unit', 'unicode-code-points'
                  ),
                  'next_actions', $2::jsonb
                ),
                now() - r.age * interval '1 minute'
         from contracts c
         cross join (values ('a', 10), ('b', 0)) as r(digit, age)
         where c.user_id = $1`,
        [owner, nextActions(Object.values(scaleQuestions))],
      );
      await pool.current!.query(
        `insert into clarify_decisions (contract_id, user_id, item_key, source_revision, state, item_label)
         select c.id, $1, k.item_key, 'sha256:' || repeat(k.digit, 64),
                case when k.key = 'latest-open' and k.n % 4 <> 0 then 'resolved' else k.state end, 'An item'
         from (
           select c.id, (regexp_replace(c.title, '\\D', '', 'g'))::integer as n from contracts c where c.user_id = $1
         ) c
         cross join lateral (
           values ('older-open', $2::text, 'a', 'open', c.n), ('latest-open', $3::text, 'b', 'open', c.n), ('latest-accepted', $4::text, 'b', 'accepted', c.n)
         ) as k(key, item_key, digit, state, n)`,
        [owner, ...Object.values(scaleQuestions).map(questionDecisionKey)],
      );
      expect(created).toHaveLength(200);

      const time = async (filters: Parameters<typeof listContractsByUserId>[4]) => {
        await listContractsByUserId(owner, {}, true, null, filters);
        const timings: number[] = [];
        let page: Awaited<ReturnType<typeof listContractsByUserId>> | null = null;
        for (let run = 0; run < 11; run++) {
          const started = performance.now();
          page = await listContractsByUserId(owner, {}, true, null, filters);
          timings.push(performance.now() - started);
        }
        timings.sort((a, b) => a - b);
        return { page: page!, median: timings[5]! };
      };
      const unfiltered = await time({});
      const filtered = await time({ decisions: "open" });
      console.info(
        `listContractsByUserId over 200 analysed contracts, median of 11: ` +
          `unfiltered ${unfiltered.median.toFixed(1)} ms, decisions=open ${filtered.median.toFixed(1)} ms`,
      );
      expect([unfiltered.page.total, unfiltered.page.data.length]).toEqual([200, 50]);
      expect([filtered.page.total, filtered.page.data.length]).toEqual([50, 50]);
      expect(filtered.page.data.every((row) => Number(row.title.replace(/\D/g, "")) % 4 === 0)).toBe(true);
      // Generous enough for a busy CI runner; the measured numbers go in the pull request.
      expect(filtered.median).toBeLessThan(500);
      expect(unfiltered.median).toBeLessThan(500);
    });
  });

  it("searches the owner's projects by title, case-insensitively and with wildcards taken literally", async () => {
    const owner = "project-search-owner";
    const older = await createProjectForUser({ userId: owner, title: "Office LEASES" });
    const newer = await createProjectForUser({ userId: owner, title: "Warehouse leases" });
    await createProjectForUser({ userId: owner, title: "Employment" });
    await createProjectForUser({ userId: "project-search-intruder", title: "Intruder leases" });
    const percent = await createProjectForUser({ userId: owner, title: "50% renewals" });
    await createProjectForUser({ userId: owner, title: "500 renewals" });
    const underscore = await createProjectForUser({ userId: owner, title: "plan_b" });
    await createProjectForUser({ userId: owner, title: "planxb" });
    const backslash = await createProjectForUser({ userId: owner, title: "C:\\deals" });
    await createProjectForUser({ userId: owner, title: "C:deals" });

    // Matches keep the list's newest-first order and count only what matched.
    const leases = await listProjectsByUserId(owner, {}, "lease");
    expect(leases.total).toBe(2);
    expect(leases.data.map((row) => row.id)).toEqual([newer.id, older.id]);
    expect(leases.data.every((row) => row.userId === owner)).toBe(true);
    expect((await listProjectsByUserId("project-search-intruder", {}, "lease")).data.map((row) => row.title))
      .toEqual(["Intruder leases"]);

    const only = async (term: string) => {
      const page = await listProjectsByUserId(owner, {}, term);
      return [page.total, page.data.map((row) => row.id)];
    };
    expect(await only("50%")).toEqual([1, [percent.id]]);
    expect(await only("n_b")).toEqual([1, [underscore.id]]);
    expect(await only("C:\\d")).toEqual([1, [backslash.id]]);
    expect(await only("no such title")).toEqual([0, []]);

    // Without a search the list is unchanged.
    expect((await listProjectsByUserId(owner, {})).total).toBe(9);
    expect((await listProjectsByUserId(owner, {}, null)).total).toBe(9);
  });

  it("pages through more than one page of project search results with the filtered total", async () => {
    const owner = "project-search-paging-owner";
    await pool.current!.query(
      `insert into projects (user_id, title, created_at)
       select $1, case when n % 2 = 0 then 'Paged deal ' || n else 'Unrelated ' || n end,
              now() - n * interval '1 minute'
       from generate_series(1, 110) as n`,
      [owner],
    );

    const first = await listProjectsByUserId(owner, { offset: 0 }, "PAGED");
    const second = await listProjectsByUserId(owner, { offset: 50 }, "PAGED");
    expect([first.total, first.data.length, second.total, second.data.length]).toEqual([55, 50, 55, 5]);
    const titles = [...first.data, ...second.data].map((row) => row.title);
    expect(new Set(titles).size).toBe(55);
    expect(titles[0]).toBe("Paged deal 2");
    expect(titles.at(-1)).toBe("Paged deal 110");
  });

  it("searches the owner's chats by title, case-insensitively and with wildcards taken literally", async () => {
    const owner = "chat-search-owner";
    const create = async (title: string, minutesAgo: number, userId = owner) => {
      const thread = await createChatThreadForUser({ userId, title });
      await pool.current!.query(
        "update chat_threads set updated_at = now() - $2 * interval '1 minute' where id = $1",
        [thread.id, minutesAgo],
      );
      return thread;
    };
    const older = await create("Office LEASES", 10);
    const newer = await create("Warehouse leases", 1);
    await create("Employment", 2);
    await create("Intruder leases", 0, "chat-search-intruder");
    const percent = await create("50% renewals", 3);
    await create("500 renewals", 4);
    const underscore = await create("plan_b", 5);
    await create("planxb", 6);
    const backslash = await create("C:\\deals", 7);
    await create("C:deals", 8);

    // Matches keep the list's most-recently-updated-first order and count only what matched.
    const leases = await listChatThreadsByUserId(owner, {}, "lease");
    expect(leases.total).toBe(2);
    expect(leases.data.map((row) => row.id)).toEqual([newer.id, older.id]);
    expect(leases.data.every((row) => row.userId === owner)).toBe(true);
    expect((await listChatThreadsByUserId("chat-search-intruder", {}, "lease")).data.map((row) => row.title))
      .toEqual(["Intruder leases"]);

    const only = async (term: string) => {
      const page = await listChatThreadsByUserId(owner, {}, term);
      return [page.total, page.data.map((row) => row.id)];
    };
    expect(await only("50%")).toEqual([1, [percent.id]]);
    expect(await only("n_b")).toEqual([1, [underscore.id]]);
    expect(await only("C:\\d")).toEqual([1, [backslash.id]]);
    expect(await only("no such title")).toEqual([0, []]);

    // Without a search the list is unchanged.
    expect((await listChatThreadsByUserId(owner, {})).total).toBe(9);
    expect((await listChatThreadsByUserId(owner, {}, null)).total).toBe(9);
  });

  it("lists a contract's chats by the earliest focused user turn, owner-scoped, agreeing with the thread's focus", async () => {
    const owner = "contract-chats-owner";
    const intruder = "contract-chats-intruder";
    const lease = await createContractForUser({ userId: owner, title: "Lease" });
    const loan = await createContractForUser({ userId: owner, title: "Loan" });
    const foreign = await createContractForUser({ userId: intruder, title: "Not yours" });
    let minutesAgo = 100;
    const thread = async (
      title: string,
      turns: (string | null)[],
      userId = owner,
    ) => {
      const created = await createChatThreadForUser({ userId, title });
      for (const focus of turns)
        await appendChatMessagesToThread({ userId, threadId: created.id, messages: [
          { role: "user", content: "Question", metadata: focus ? { focusContractId: focus } : {} },
          // An assistant message naming a contract never decides the focus.
          { role: "assistant", content: "Answer", metadata: { focusContractId: loan.id } },
        ] });
      await pool.current!.query(
        "update chat_threads set updated_at = now() - $2 * interval '1 minute' where id = $1",
        [created.id, minutesAgo--],
      );
      return created;
    };
    const first = await thread("Lease: notice period", [lease.id]);
    // Started unscoped, focused later: it belongs to the contract its first focused turn named.
    const laterFocused = await thread("Lease: deposit", [null, lease.id]);
    // Refocused later: it stays with the contract it was first about.
    const refocused = await thread("Lease, then loan", [lease.id, loan.id]);
    const aboutLoan = await thread("Loan: rate", [loan.id, lease.id]);
    const unscoped = await thread("General question", [null, null]);
    const empty = await thread("Empty", []);
    // A stored focus naming another user's contract is never that contract's chat for anyone.
    const forged = await thread("Forged", [foreign.id]);
    // Another user's chat naming the owner's contract never reaches the owner's list.
    await thread("Intruder about lease", [lease.id], intruder);
    await thread("Intruder about own", [foreign.id], intruder);

    const ids = async (contractId: string, userId = owner, search: string | null = null) => {
      const page = await listChatThreadsByUserId(userId, {}, search, contractId);
      return { total: page.total, ids: page.data.map((row) => row.id) };
    };
    // Newest activity first, with the list's usual summary fields.
    expect(await ids(lease.id)).toEqual({
      total: 3,
      ids: [refocused.id, laterFocused.id, first.id],
    });
    const [summary] = (await listChatThreadsByUserId(owner, {}, null, lease.id)).data;
    expect(summary).toMatchObject({ id: refocused.id, userId: owner, title: "Lease, then loan", messageCount: 4 });
    expect(await ids(loan.id)).toEqual({ total: 1, ids: [aboutLoan.id] });

    // The list and the thread's restored focus apply one rule.
    for (const contract of [lease, loan]) {
      const listed = new Set((await ids(contract.id)).ids);
      for (const candidate of [first, laterFocused, refocused, aboutLoan, unscoped, empty, forged]) {
        const focus = await getChatThreadFocusForUser(owner, candidate.id);
        expect(listed.has(candidate.id), candidate.title).toBe(focus?.contractId === contract.id);
      }
    }

    // Another user's contract, a missing one, and the owner's contract asked for by someone else
    // all list nothing.
    expect(await ids(foreign.id)).toEqual({ total: 0, ids: [] });
    expect(await ids(crypto.randomUUID())).toEqual({ total: 0, ids: [] });
    expect(await ids(lease.id, intruder)).toEqual({ total: 0, ids: [] });

    // A title search and paging compose with the filter; the count follows both.
    expect(await ids(lease.id, owner, "deposit")).toEqual({ total: 1, ids: [laterFocused.id] });
    expect(await ids(loan.id, owner, "deposit")).toEqual({ total: 0, ids: [] });
    const second = await listChatThreadsByUserId(owner, { limit: 1, offset: 1 }, null, lease.id);
    expect([second.total, second.limit, second.offset, second.data.map((row) => row.id)])
      .toEqual([3, 1, 1, [laterFocused.id]]);

    // Without the filter the list is unchanged.
    expect((await listChatThreadsByUserId(owner, {})).total).toBe(7);

    // Deleting a chat takes it off the contract's list; deleting the contract leaves its chats.
    await deleteChatThreadForUser({ userId: owner, threadId: laterFocused.id });
    expect(await ids(lease.id)).toEqual({ total: 2, ids: [refocused.id, first.id] });
    await deleteContractForUser({ userId: owner, contractId: lease.id });
    expect(await ids(lease.id)).toEqual({ total: 0, ids: [] });
    expect((await listChatThreadsByUserId(owner, {})).total).toBe(6);
    expect(await getChatThreadFocusForUser(owner, first.id)).toEqual({ contractId: lease.id, contract: null });
  });

  it("lists a contract's chats quickly for an owner with 200 chats and 5,000 messages", async () => {
    const owner = "contract-chats-scale-owner";
    const contracts = await Promise.all(
      [1, 2, 3, 4].map((n) => createContractForUser({ userId: owner, title: `Scale ${n}` })),
    );
    // 200 threads of 25 messages: every fifth unscoped, the rest focused on one of four contracts
    // from their first user turn, and every user turn after that naming the next contract.
    await pool.current!.query(
      `with threads as (
         insert into chat_threads (user_id, title, updated_at)
         select $1, 'Scale chat ' || n, now() - n * interval '1 minute'
         from generate_series(1, 200) as n
         returning id, title
       )
       insert into chat_messages (thread_id, role, content, position, metadata_json)
       select t.id,
              case when p % 2 = 1 then 'user' else 'assistant' end,
              'Message ' || p,
              p,
              case
                when p % 2 = 0 or n % 5 = 0 then '{}'::jsonb
                else jsonb_build_object('focusContractId', ($2::text[])[1 + (n + (p > 1)::int) % 4])
              end
       from threads t
       cross join lateral (select substring(t.title from '[0-9]+$')::int as n) k
       cross join generate_series(1, 25) as p`,
      [owner, contracts.map((contract) => contract.id)],
    );
    const counted = await pool.current!.query(
      "select count(*)::int as count from chat_messages m join chat_threads t on t.id = m.thread_id where t.user_id = $1",
      [owner],
    );
    expect(counted.rows[0].count).toBe(5_000);

    const target = contracts[1]!;
    await listChatThreadsByUserId(owner, { limit: 10 }, null, target.id);
    const timings: number[] = [];
    let page: Awaited<ReturnType<typeof listChatThreadsByUserId>> | null = null;
    for (let run = 0; run < 10; run++) {
      const started = performance.now();
      page = await listChatThreadsByUserId(owner, { limit: 10 }, null, target.id);
      timings.push(performance.now() - started);
    }
    timings.sort((a, b) => a - b);
    // Threads n with n % 5 != 0 and 1 + n % 4 === 2 (n % 4 === 1): 40 threads.
    expect(page!.total).toBe(40);
    expect(page!.data).toHaveLength(10);
    expect(page!.data.every((row) => row.messageCount === 25)).toBe(true);
    // Generous enough for a busy CI runner; the measured numbers go in the pull request.
    expect(timings[5]).toBeLessThan(500);
  });

  it("pages through more than one page of chat search results with the filtered total", async () => {
    const owner = "chat-search-paging-owner";
    await pool.current!.query(
      `insert into chat_threads (user_id, title, updated_at)
       select $1, case when n % 2 = 0 then 'Paged chat ' || n else 'Unrelated ' || n end,
              now() - n * interval '1 minute'
       from generate_series(1, 110) as n`,
      [owner],
    );

    const first = await listChatThreadsByUserId(owner, { offset: 0 }, "PAGED");
    const second = await listChatThreadsByUserId(owner, { offset: 50 }, "PAGED");
    expect([first.total, first.data.length, second.total, second.data.length]).toEqual([55, 50, 55, 5]);
    const titles = [...first.data, ...second.data].map((row) => row.title);
    expect(new Set(titles).size).toBe(55);
    expect(titles[0]).toBe("Paged chat 2");
    expect(titles.at(-1)).toBe("Paged chat 110");
  });

  it("searches the owner's chat messages, owner-scoped, with the most recent match's excerpt", async () => {
    const owner = "chat-message-search-owner";
    const intruder = "chat-message-search-intruder";
    let minutesAgo = 100;
    type Stored = { role: string; content: string; metadata?: Record<string, unknown> };
    const thread = async (title: string, messages: Stored[], userId = owner) => {
      const created = await createChatThreadForUser({ userId, title });
      for (const [position, message] of messages.entries())
        await pool.current!.query(
          `insert into chat_messages (thread_id, role, content, position, metadata_json)
           values ($1, $2, $3, $4, $5::jsonb)`,
          [created.id, message.role, message.content, position, JSON.stringify(message.metadata ?? {})],
        );
      await pool.current!.query(
        "update chat_threads set updated_at = now() - $2 * interval '1 minute' where id = $1",
        [created.id, minutesAgo--],
      );
      return created;
    };
    const search = async (term: string, userId = owner, contractId: string | null = null) => {
      const page = await listChatThreadsByUserId(userId, {}, term, contractId);
      return { total: page.total, rows: page.data.map(({ id, match }) => ({ id, match })) };
    };

    const asked = await thread("Office lease", [
      { role: "user", content: "Can they raise the fee mid-term?" },
      { role: "assistant", content: "Only with notice." },
    ]);
    // Both messages match; the most recent one is reported.
    const answered = await thread("Supplier", [
      { role: "user", content: "Is the fee mid-term clause fair?" },
      { role: "assistant", content: "The supplier can raise the FEE MID-TERM with notice." },
      { role: "user", content: "Thanks" },
    ]);
    // A title match wins over a message match.
    const titled = await thread("Fee mid-term review", [
      { role: "user", content: "What does the fee mid-term clause say?" },
    ]);
    // System messages and metadata never match.
    const hidden = await thread("Secret", [
      { role: "system", content: "fee mid-term" },
      { role: "user", content: "Look it up", metadata: { note: "fee mid-term" } },
      {
        role: "assistant",
        content: "Done.",
        metadata: {
          toolActivity: [{ name: "read_contract", output: "fee mid-term" }],
          webSources: [{ title: "fee mid-term", url: "https://example.test/fee-mid-term" }],
          agentMessages: [{ role: "tool", content: [{ type: "tool-result", output: "fee mid-term" }] }],
          contractEvidence: [{ id: crypto.randomUUID(), title: "fee mid-term" }],
        },
      },
    ]);
    // Another user's chat never matches the owner's search.
    const foreign = await thread("Intruder", [{ role: "user", content: "Can they raise the fee mid-term?" }], intruder);

    expect(await search("fee MID-term")).toEqual({
      total: 3,
      rows: [
        { id: titled.id, match: { in: "title" } },
        {
          id: answered.id,
          match: { in: "message", role: "assistant", snippet: "The supplier can raise the FEE MID-TERM with notice." },
        },
        { id: asked.id, match: { in: "message", role: "user", snippet: "Can they raise the fee mid-term?" } },
      ],
    });
    expect((await search("fee mid-term")).rows.map((row) => row.id)).not.toContain(hidden.id);
    expect((await search("read_contract")).total).toBe(0);
    expect((await search("example.test")).total).toBe(0);
    expect((await search("fee mid-term", intruder)).rows).toEqual([
      { id: foreign.id, match: { in: "message", role: "user", snippet: "Can they raise the fee mid-term?" } },
    ]);

    // A search of one or two code points matches titles only.
    expect(await search("on")).toEqual({ total: 0, rows: [] });
    expect(await search("id")).toEqual({ total: 1, rows: [{ id: titled.id, match: { in: "title" } }] });
    expect((await search("Onl")).rows).toEqual([
      { id: asked.id, match: { in: "message", role: "assistant", snippet: "Only with notice." } },
    ]);

    // LIKE wildcards in a search match literally.
    const percent = await thread("Discount", [{ role: "assistant", content: "They offer 50% off." }]);
    await thread("Discount 2", [{ role: "assistant", content: "They offer 500 off." }]);
    const underscore = await thread("Plans", [{ role: "user", content: "What is plan_b?" }]);
    await thread("Plans 2", [{ role: "user", content: "What is planxb?" }]);
    const backslash = await thread("Paths", [{ role: "user", content: "Saved in C:\\deals today" }]);
    await thread("Paths 2", [{ role: "user", content: "Saved in C:deals today" }]);
    expect((await search("0% o")).rows.map((row) => row.id)).toEqual([percent.id]);
    expect((await search("n_b")).rows.map((row) => row.id)).toEqual([underscore.id]);
    expect((await search(":\\d")).rows.map((row) => row.id)).toEqual([backslash.id]);

    // An image's address or data is never searched, only the words around it.
    const imaged = await thread("Picture", [
      { role: "assistant", content: `Here it is: ![Generated image](/api/chat/threads/${crypto.randomUUID()}/images/${crypto.randomUUID()}) enjoy` },
      { role: "assistant", content: "Legacy ![Generated image](data:image/png;base64,UVpYZ2xvYmJ5) picture" },
    ]);
    expect((await search("api/chat")).total).toBe(0);
    expect((await search("UVpY")).total).toBe(0);
    expect((await search("Generated image")).total).toBe(0);
    expect((await search("enjoy")).rows).toEqual([
      { id: imaged.id, match: { in: "message", role: "assistant", snippet: "Here it is: enjoy" } },
    ]);

    // Only a bounded excerpt of a long message leaves the database, cut around its first match.
    const long = await thread("Long", [
      { role: "assistant", content: `${"Background text. ".repeat(200)}\n\nThe deposit is non-refundable.\n${" More text.".repeat(200)}` },
    ]);
    const [longMatch] = (await search("NON-REFUNDABLE")).rows;
    expect(longMatch?.id).toBe(long.id);
    const snippet = longMatch?.match?.in === "message" ? longMatch.match.snippet : "";
    expect(snippet).toContain("The deposit is non-refundable.");
    expect(snippet.startsWith("…") && snippet.endsWith("…")).toBe(true);
    expect(snippet).not.toContain("\n");
    expect([...snippet].length).toBeLessThanOrEqual(CONTRACT_SEARCH_EXCERPT_LENGTH + 2);
    // A search longer than the usual excerpt widens it just enough to hold the search.
    const longSearch = "Background text. ".repeat(10).trim();
    const [wide] = (await search(longSearch)).rows;
    const wideSnippet = wide?.match?.in === "message" ? wide.match.snippet : "";
    expect(wideSnippet).toContain(longSearch);
    expect([...wideSnippet].length).toBeLessThanOrEqual([...longSearch].length + 2);

    // A contract filter composes with a message search.
    const lease = await createContractForUser({ userId: owner, title: "Lease" });
    const aboutLease = await thread("About the lease", [
      { role: "user", content: "Does the fee mid-term clause apply?", metadata: { focusContractId: lease.id } },
      { role: "assistant", content: "Yes, it does." },
    ]);
    expect(await search("fee mid-term", owner, lease.id)).toEqual({
      total: 1,
      rows: [
        { id: aboutLease.id, match: { in: "message", role: "user", snippet: "Does the fee mid-term clause apply?" } },
      ],
    });
    expect((await search("fee mid-term")).total).toBe(4);
    expect(await search("fee mid-term", intruder, lease.id)).toEqual({ total: 0, rows: [] });

    // Paging keeps each row's match, and an unsearched list carries none.
    const second = await listChatThreadsByUserId(owner, { limit: 1, offset: 1 }, "fee mid-term");
    expect([second.total, second.data.map(({ id, match }) => ({ id, match }))]).toEqual([
      4,
      [{ id: titled.id, match: { in: "title" } }],
    ]);
    const unsearched = await listChatThreadsByUserId(owner, {});
    expect(unsearched.data.length).toBeGreaterThan(0);
    expect(unsearched.data.every((row) => !("match" in row))).toBe(true);
  });

  it("searches messages quickly for an owner with 200 chats of 20 messages", async () => {
    const owner = "chat-message-search-scale-owner";
    // 200 threads of 20 messages of a few hundred characters each; one message in one thread holds
    // the needle, and every assistant message holds a common phrase.
    await pool.current!.query(
      `with threads as (
         insert into chat_threads (user_id, title, updated_at)
         select $1, 'Scale chat ' || n, now() - n * interval '1 minute'
         from generate_series(1, 200) as n
         returning id, title
       )
       insert into chat_messages (thread_id, role, content, position, metadata_json)
       select t.id,
              case when p % 2 = 1 then 'user' else 'assistant' end,
              case
                when p % 2 = 1 then 'Question ' || p || ' about clause ' || k.n || ': can the supplier change the service levels or the price during the term, and what notice must they give?'
                  || case when k.n = 137 and p = 7 then ' Mention zqneedle here.' else '' end
                else 'Answer ' || p || '. ' || repeat('Under clause ' || k.n || ', the supplier may change the service levels with thirty days written notice to the client. ', 5)
                  || 'This is not legal advice.'
              end,
              p,
              '{}'::jsonb
       from threads t
       cross join lateral (select substring(t.title from '[0-9]+$')::int as n) k
       cross join generate_series(1, 20) as p`,
      [owner],
    );
    const counted = await pool.current!.query(
      `select count(*)::int as count, avg(char_length(m.content))::int as average
       from chat_messages m join chat_threads t on t.id = m.thread_id where t.user_id = $1`,
      [owner],
    );
    expect(counted.rows[0].count).toBe(4_000);

    const measure = async (term: string) => {
      await listChatThreadsByUserId(owner, {}, term);
      const timings: number[] = [];
      let page: Awaited<ReturnType<typeof listChatThreadsByUserId>> | null = null;
      for (let run = 0; run < 10; run++) {
        const started = performance.now();
        page = await listChatThreadsByUserId(owner, {}, term);
        timings.push(performance.now() - started);
      }
      timings.sort((a, b) => a - b);
      return { page: page!, median: timings[5]!, max: timings.at(-1)! };
    };
    // Title-only (two code points) against message searches: a rare word, a word in no message (a
    // full scan), and a phrase every chat holds.
    const titleOnly = await measure("ch");
    const rare = await measure("zqneedle");
    const none = await measure("no such words anywhere");
    const common = await measure("not legal advice");
    expect(titleOnly.page.total).toBe(200);
    expect(rare.page.total).toBe(1);
    expect(rare.page.data[0]).toMatchObject({ title: "Scale chat 137", match: { in: "message", role: "user" } });
    expect(none.page.total).toBe(0);
    expect(common.page.total).toBe(200);
    expect(common.page.data).toHaveLength(50);
    expect(common.page.data.every((row) => row.match?.in === "message" && row.match.role === "assistant")).toBe(true);
    // The measured numbers go in the pull request.
    console.info(
      `chat search over 200 chats x 20 messages (average ${counted.rows[0].average} characters), median/max ms: ` +
        `title-only ${titleOnly.median.toFixed(1)}/${titleOnly.max.toFixed(1)}, ` +
        `rare word ${rare.median.toFixed(1)}/${rare.max.toFixed(1)}, ` +
        `no match ${none.median.toFixed(1)}/${none.max.toFixed(1)}, ` +
        `every chat ${common.median.toFixed(1)}/${common.max.toFixed(1)}`,
    );
    // Generous enough for a busy CI runner.
    for (const { median } of [titleOnly, rare, none, common]) expect(median).toBeLessThan(1000);
  });

  it("exposes contract text to chat tools for the owner only", async () => {
    const created = await createContractForUser({
      userId: "chat-owner",
      title: "NDA",
    });
    await pool.current!.query(
      "update contracts set text_content = $1 where id = $2",
      ["Clause 1. Confidential.", created.id],
    );
    expect(
      (await listContractsForChat("chat-owner")).contracts.map((row) => [
        row.id,
        row.title,
        row.characterCount,
      ]),
    ).toEqual([[created.id, "NDA", 23]]);
    expect((await getContractTextForUser("chat-owner", created.id))?.text).toBe(
      "Clause 1. Confidential.",
    );
    expect(await getContractTextForUser("intruder", created.id)).toBeNull();
    expect(await listContractsForChat("intruder")).toEqual({
      contracts: [],
      nextOffset: null,
    });
  });

  it("discovers contracts beyond 50 and searches all titles within the owner scope", async () => {
    const userId = "chat-pagination-owner";
    const oldest = await createContractForUser({
      userId,
      title: "Legacy 100%_NDA",
    });
    for (let index = 0; index < 50; index++) {
      await createContractForUser({ userId, title: `Recent ${index}` });
    }
    await pool.current!.query(
      "update contracts set updated_at = '2020-01-01' where id = $1",
      [oldest.id],
    );
    const first = await listContractsForChat(userId);
    expect(first.contracts).toHaveLength(50);
    expect(first.nextOffset).toBe(50);
    expect(first.contracts.some(({ id }) => id === oldest.id)).toBe(false);
    const second = await listContractsForChat(userId, {
      offset: first.nextOffset!,
    });
    expect(second.contracts.map(({ id }) => id)).toEqual([oldest.id]);
    expect(second.nextOffset).toBeNull();
    const found = await listContractsForChat(userId, { query: "100%_nda" });
    expect(found.contracts.map(({ id }) => id)).toEqual([oldest.id]);
    expect(
      await listContractsForChat("intruder", { query: "100%_nda" }),
    ).toEqual({ contracts: [], nextOffset: null });
  });

  it("moves inline images out of mixed prose replies into attachments", async () => {
    const thread = await createChatThreadForUser({
      userId: "owner",
      title: "Images",
    });
    const png = Buffer.from("tool image").toString("base64");
    const [, stored] = await appendChatMessagesToThread({
      userId: "owner",
      threadId: thread.id,
      messages: [
        { role: "user", content: "Draw it" },
        {
          role: "assistant",
          content: `![Generated image](data:image/png;base64,${png})\n\nHere is the diagram you asked for.`,
        },
      ],
    });
    expect(stored!.content).toMatch(
      /^!\[Generated image\]\(\/api\/chat\/threads\/[a-f0-9-]+\/images\/[a-f0-9-]+\)\n\nHere is the diagram you asked for\.$/,
    );
    const imageId = stored!.content.match(/images\/([a-f0-9-]+)/)![1]!;
    expect(
      (await getChatImageForUser("owner", thread.id, imageId))?.toString(),
    ).toBe("tool image");
    expect(
      (await getChatThreadByIdForUser("owner", thread.id))?.messages.at(-1)
        ?.content,
    ).toBe(stored!.content);
  });
  // Retry-After is the wait until the limiting window resets plus 0-15 s of jitter; resetAt has none.
  function expectRejection(
    result: AdmissionResult,
    reason: "busy" | "hourly" | "daily",
    maxWaitSeconds: number,
  ) {
    expect(result).toMatchObject({ reason, resetAt: expect.any(String) });
    if (!("retryAfter" in result)) throw new Error("expected a rejection");
    const wait = (Date.parse(result.resetAt) - Date.now()) / 1000;
    expect(wait).toBeGreaterThan(-1);
    expect(wait).toBeLessThanOrEqual(maxWaitSeconds);
    expect(Number.isInteger(result.retryAfter)).toBe(true);
    expect(result.retryAfter).toBeGreaterThanOrEqual(
      Math.max(1, Math.floor(wait)),
    );
    expect(result.retryAfter).toBeLessThanOrEqual(Math.ceil(wait) + 16);
    return result;
  }

  it("enforces shared admission atomically and retains hourly usage after release", async () => {
    await pool.current!.query("TRUNCATE chat_admissions, chat_request_budgets");
    const input = {
      principal: "anonymous",
      hourlyLimit: 2,
      concurrency: 1,
      globalDailyLimit: 10,
      globalConcurrency: 8,
    };
    const claims = await Promise.all(
      Array.from({ length: 5 }, () => claimChatAdmission(input)),
    );
    const accepted = claims.filter((c) => "release" in c);
    expect(accepted).toHaveLength(1);
    const rejected = claims.filter((c) => "retryAfter" in c);
    expect(rejected).toHaveLength(4);
    for (const rejection of rejected) expectRejection(rejection, "busy", 30);
    await accepted[0]!.release();
    const second = await claimChatAdmission(input);
    expect(second).toHaveProperty("release");
    if ("release" in second) await second.release();
    const hourly = expectRejection(
      await claimChatAdmission(input),
      "hourly",
      3600,
    );
    expect(Date.parse(hourly.resetAt) % 1000).toBe(0);
    expect(hourly.quota).toMatchObject({
      used: 2,
      remaining: 0,
      resetAt: hourly.resetAt,
    });
  });

  it("enforces global concurrency and daily limits across different principals", async () => {
    await pool.current!.query("TRUNCATE chat_admissions, chat_request_budgets");
    const input = {
      hourlyLimit: 10,
      concurrency: 2,
      globalDailyLimit: 2,
      globalConcurrency: 1,
    };
    const first = await claimChatAdmission({ ...input, principal: "one" });
    expectRejection(
      await claimChatAdmission({ ...input, principal: "two" }),
      "busy",
      30,
    );
    if ("release" in first) await first.release();
    const second = await claimChatAdmission({ ...input, principal: "two" });
    if ("release" in second) await second.release();
    const daily = expectRejection(
      await claimChatAdmission({ ...input, principal: "three" }),
      "daily",
      86400,
    );
    const today = new Date();
    expect(daily.resetAt).toBe(
      new Date(
        Date.UTC(
          today.getUTCFullYear(),
          today.getUTCMonth(),
          today.getUTCDate() + 1,
        ),
      ).toISOString(),
    );
  });

  it("asks a busy caller to wait only until its earliest slot expires", async () => {
    await pool.current!.query("TRUNCATE chat_admissions, chat_request_budgets");
    const input = {
      principal: "abandoned",
      hourlyLimit: 10,
      concurrency: 1,
      globalDailyLimit: 20,
      globalConcurrency: 8,
    };
    const held = await claimChatAdmission(input);
    await pool.current!.query(
      "UPDATE chat_admissions SET expires_at = now() + interval '5 seconds'",
    );
    expectRejection(await claimChatAdmission(input), "busy", 5);
    if ("release" in held) await held.release();
  });

  it("reports the quota claims enforce without locking, pruning, or writing", async () => {
    await pool.current!.query("TRUNCATE chat_admissions, chat_request_budgets");
    const userId = "quota-owner";
    const limits = admissionLimits(userId);
    const granted = async () => {
      const result = await claimChatAdmission(limits);
      if (!("release" in result)) throw new Error("expected admission");
      return result;
    };
    const tables = async () =>
      (
        await pool.current!.query(
          `SELECT (SELECT json_agg(a ORDER BY a.token) FROM chat_admissions a) AS admissions,
            (SELECT json_agg(b ORDER BY b.bucket, b.window_start) FROM chat_request_budgets b) AS budgets`,
        )
      ).rows[0];

    const idle = await getInferenceQuota(userId);
    expect(idle).toEqual({
      account: {
        limit: 30,
        used: 0,
        remaining: 30,
        resetAt: expect.any(String),
        concurrency: { limit: 2, inUse: 0 },
      },
      service: "ok",
    });
    expect(await tables()).toEqual({ admissions: null, budgets: null });

    const first = await granted();
    const second = await granted();
    expect(second.quota).toMatchObject({
      used: 2,
      remaining: 28,
      concurrency: { inUse: 2 },
    });
    expect((await getInferenceQuota(userId)).account).toEqual(second.quota);
    const busy = expectRejection(await claimChatAdmission(limits), "busy", 30);
    expect(busy.quota).toEqual(second.quota);

    await first.release();
    expect((await getInferenceQuota(userId)).account).toMatchObject({
      used: 2,
      remaining: 28,
      concurrency: { inUse: 1 },
    });
    const third = await granted();
    expect((await getInferenceQuota(userId)).account).toEqual(third.quota);
    await second.release();
    await third.release();
    expect((await getInferenceQuota(userId)).account).toMatchObject({
      used: 3,
      remaining: 27,
      concurrency: { inUse: 0 },
    });

    // Claims prune expired slots and old windows under the admission lock; a report does neither
    // and must not wait for that lock.
    await pool.current!.query(
      "INSERT INTO chat_admissions(token, principal, expires_at) VALUES (gen_random_uuid(), $1, now() - interval '1 second')",
      [limits.principal],
    );
    await pool.current!.query(
      "INSERT INTO chat_request_budgets(bucket, window_start, requests) VALUES ($1, date_trunc('hour', now()) - interval '3 days', 9)",
      [limits.principal],
    );
    const before = await tables();
    const holder = await pool.current!.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(736194822)");
      expect((await getInferenceQuota(userId)).account).toMatchObject({
        used: 3,
        concurrency: { inUse: 0 },
      });
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect(await tables()).toEqual(before);

    await pool.current!.query(
      "UPDATE chat_request_budgets SET requests = $2 WHERE bucket = $1 AND window_start = date_trunc('hour', now())",
      [limits.principal, limits.hourlyLimit],
    );
    expect((await getInferenceQuota(userId)).account).toMatchObject({
      used: 30,
      remaining: 0,
    });
    expect(
      expectRejection(await claimChatAdmission(limits), "hourly", 3600).quota,
    ).toEqual((await getInferenceQuota(userId)).account);

    // Service-wide state surfaces only as a coarse status.
    await pool.current!.query(
      "INSERT INTO chat_admissions(token, principal, expires_at) SELECT gen_random_uuid(), 'other-' || n, now() + interval '1 minute' FROM generate_series(1, $1) n",
      [limits.globalConcurrency],
    );
    expect((await getInferenceQuota(userId)).service).toBe("busy");
    await pool.current!.query(
      "UPDATE chat_request_budgets SET requests = $1 WHERE bucket = 'global' AND window_start = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
      [limits.globalDailyLimit],
    );
    expect(await getInferenceQuota(userId)).toMatchObject({
      account: { used: 30, concurrency: { inUse: 0 } },
      service: "exhausted",
    });
  });

  it("expires abandoned admission without letting stale release cancel a new claim", async () => {
    await pool.current!.query("TRUNCATE chat_admissions, chat_request_budgets");
    const input = {
      principal: "expired",
      hourlyLimit: 10,
      concurrency: 1,
      globalDailyLimit: 20,
      globalConcurrency: 2,
    };
    const old = await claimChatAdmission(input);
    await pool.current!.query(
      "UPDATE chat_admissions SET expires_at = now() - interval '1 second'",
    );
    const next = await claimChatAdmission(input);
    if ("release" in old) await old.release();
    expect(
      (await pool.current!.query("SELECT * FROM chat_admissions")).rowCount,
    ).toBe(1);
    if ("release" in next) await next.release();
  });

  it("claims deletion rows exclusively, defers failures, and rejects stale acknowledgments", async () => {
    await pool.current!.query("TRUNCATE storage_deletions CASCADE");
    await pool.current!.query(
      "INSERT INTO storage_deletions(storage_key) SELECT 'test-' || n FROM generate_series(1,5) n",
    );
    const batches = await Promise.all([
      claimStorageDeletions(3),
      claimStorageDeletions(3),
    ]);
    const claimed = batches.flat();
    expect(claimed).toHaveLength(5);
    expect(new Set(claimed.map((r) => r.id)).size).toBe(5);
    expect(await claimStorageDeletions()).toEqual([]);
    const failed = claimed[0]!;
    await deferStorageDeletion(failed.id, failed.token);
    const state = (
      await pool.current!.query(
        "SELECT attempts, available_at > now() AS deferred FROM storage_deletions WHERE id = $1",
        [failed.id],
      )
    ).rows[0];
    expect(state).toEqual({ attempts: 1, deferred: true });
    await pool.current!.query(
      "UPDATE storage_deletions SET available_at = now() - interval '1 second' WHERE id = $1",
      [failed.id],
    );
    const retry = (await claimStorageDeletions())[0]!;
    expect(retry.id).toBe(failed.id);
    await completeStorageDeletion(failed.id, failed.token);
    expect(
      (
        await pool.current!.query(
          "SELECT id FROM storage_deletions WHERE id = $1",
          [failed.id],
        )
      ).rowCount,
    ).toBe(1);
    await completeStorageDeletion(retry.id, retry.token);
    expect(
      (
        await pool.current!.query(
          "SELECT id FROM storage_deletions WHERE id = $1",
          [failed.id],
        )
      ).rowCount,
    ).toBe(0);
  });

  it("saves an upload only into a contract without text and leaves an analysed contract untouched", async () => {
    const upload = (contractId: string, text: string, storageKey = `write-once-${crypto.randomUUID()}`) => ({
      userId: "owner", contractId, projectId: null, title: "Test", fileName: "lease.txt", storageKey,
      bucket: "test", contentType: "text/plain", sizeBytes: text.length, extractionMethod: null,
      extractionConfidence: null, text, extractionWarning: null,
    });
    const files = async (contractId: string) =>
      (await pool.current!.query("SELECT storage_key FROM contract_files WHERE contract_id = $1", [contractId])).rows;
    const intentExists = async (id: string) =>
      (await pool.current!.query("SELECT 1 FROM storage_deletions WHERE id = $1", [id])).rowCount;
    const state = async (contractId: string) =>
      (
        await pool.current!.query(
          `SELECT text_content, status, updated_at, extraction_warning,
             (SELECT count(*)::integer FROM analyses WHERE contract_id = $1) AS analyses
           FROM contracts WHERE id = $1`,
          [contractId],
        )
      ).rows[0];

    // Empty and whitespace-only contracts take an upload as before.
    const empty = await contract();
    expect(await getContractMetaForUser("owner", empty.id)).toMatchObject({ hasText: false });
    expect(await saveContractUploadForUser(upload(empty.id, "First lease."))).toBe("saved");
    expect((await getContractTextForUser("owner", empty.id))?.text).toBe("First lease.");
    expect(await getContractMetaForUser("owner", empty.id)).toMatchObject({ hasText: true });
    const blank = await contract();
    await pool.current!.query("UPDATE contracts SET text_content = $1 WHERE id = $2", [" \n\t ", blank.id]);
    expect(await getContractMetaForUser("owner", blank.id)).toMatchObject({ hasText: false });
    expect(await saveContractUploadForUser(upload(blank.id, "Blank lease."))).toBe("saved");
    expect((await getContractTextForUser("owner", blank.id))?.text).toBe("Blank lease.");

    // An analysed contract refuses a second upload and keeps everything it had.
    const analysed = await contract();
    await saveContractUploadForUser({ ...upload(analysed.id, "Original lease."), extractionWarning: "Verify page 2" });
    const snapshot = await getContractWithLatestAnalysisForUser("owner", analysed.id);
    await createAnalysisForContract({
      userId: "owner", contractId: analysed.id, expectedRevision: snapshot!.revision, riskBadge: "LOW",
      resultJson: { summary: "Fine" }, llmProvider: "test", llmModel: "test",
    });
    const before = await state(analysed.id);
    const beforeFiles = await files(analysed.id);
    const storageKey = `write-once-${crypto.randomUUID()}`;
    const intent = await createUploadCleanupIntent(storageKey);
    expect(
      await saveContractUploadForUser({ ...upload(analysed.id, "Replacement lease.", storageKey), storageIntentId: intent }),
    ).toBe("has_text");
    expect(await state(analysed.id)).toEqual(before);
    expect(before).toMatchObject({ text_content: "Original lease.", status: "ANALYZED", analyses: 1 });
    expect(await files(analysed.id)).toEqual(beforeFiles);
    // The intent is left for the cleanup outbox, which deletes the refused file.
    expect(await intentExists(intent)).toBe(1);

    // Another owner's contract is not found, whether or not it has text.
    expect(await getContractMetaForUser("intruder", analysed.id)).toBeNull();
    expect(
      await saveContractUploadForUser({ ...upload(analysed.id, "Stolen."), userId: "intruder" }),
    ).toBe("not_found");
    const unfilled = await contract();
    expect(
      await saveContractUploadForUser({ ...upload(unfilled.id, "Stolen."), userId: "intruder" }),
    ).toBe("not_found");
    expect((await getContractTextForUser("owner", unfilled.id))?.text).toBeNull();
    expect(await files(unfilled.id)).toEqual([]);
  });

  it("lets only one of two concurrent uploads fill an empty contract", async () => {
    const item = await contract();
    const upload = (text: string) =>
      saveContractUploadForUser({
        userId: "owner", contractId: item.id, projectId: null, title: "Test", fileName: "lease.txt",
        storageKey: `race-${crypto.randomUUID()}`, bucket: "test", contentType: "text/plain",
        sizeBytes: text.length, extractionMethod: null, extractionConfidence: null, text,
      });
    const results = await Promise.all([upload("First racer."), upload("Second racer.")]);
    expect([...results].sort()).toEqual(["has_text", "saved"]);
    const winner = results[0] === "saved" ? "First racer." : "Second racer.";
    expect((await getContractTextForUser("owner", item.id))?.text).toBe(winner);
    expect(
      (await pool.current!.query("SELECT 1 FROM contract_files WHERE contract_id = $1", [item.id])).rowCount,
    ).toBe(1);
  });

  it("consumes upload intents with persistence and rolls back writes if cleanup already claimed them", async () => {
    await pool.current!.query("TRUNCATE storage_deletions CASCADE");
    const item = await contract();
    const input = {
      userId: "owner",
      contractId: item.id,
      projectId: null,
      title: "Intent",
      fileName: "test.txt",
      storageKey: "uploads/intent",
      bucket: "local",
      contentType: "text/plain",
      sizeBytes: 5,
      text: "saved",
      extractionMethod: "plain_text",
      extractionConfidence: 100,
    };
    const intent = await createUploadCleanupIntent(input.storageKey);
    expect(await claimStorageDeletions()).toEqual([]);
    expect(
      await saveContractUploadForUser({ ...input, storageIntentId: intent }),
    ).toBe("saved");
    expect(
      (
        await pool.current!.query(
          "SELECT id FROM storage_deletions WHERE id = $1",
          [intent],
        )
      ).rowCount,
    ).toBe(0);
    const conflicted = await createUploadCleanupIntent("uploads/conflict");
    await pool.current!.query(
      "UPDATE storage_deletions SET available_at = now() WHERE id = $1",
      [conflicted],
    );
    await claimStorageDeletions();
    const empty = await contract();
    await expect(
      saveContractUploadForUser({
        ...input,
        contractId: empty.id,
        text: "must rollback",
        storageKey: "uploads/conflict",
        storageIntentId: conflicted,
      }),
    ).rejects.toThrow(/cleanup/);
    expect((await getContractTextForUser("owner", item.id))?.text).toBe(
      "saved",
    );
    expect((await getContractTextForUser("owner", empty.id))?.text).toBeNull();
    expect(
      (
        await pool.current!.query(
          "SELECT id FROM contract_files WHERE storage_key = 'uploads/conflict'",
        )
      ).rowCount,
    ).toBe(0);
  });

  it("binds direct-upload intents to the owner's target and keeps them for cleanup", async () => {
    const item = await contract();
    const project = await createProjectForUser({ userId: "owner", title: "Direct" });
    const pathname = `uploads/${crypto.randomUUID()}`;
    const cleanupKey = `blob:${pathname}`;
    const target = { kind: "contract", id: item.id } as const;
    const intents = async (key: string) =>
      (
        await pool.current!.query<{ id: string; due: boolean }>(
          "SELECT id, available_at > now() + interval '59 minutes' AS due FROM storage_deletions WHERE storage_key = $1",
          [key],
        )
      ).rows;

    expect(
      await createDirectUploadIntent({ userId: "intruder", pathname, cleanupKey, target }),
    ).toBeNull();
    expect(await intents(cleanupKey)).toEqual([]);

    const created = await createDirectUploadIntent({ userId: "owner", pathname, cleanupKey, target });
    if (!created || created === "conflict") throw new Error("expected an intent");
    // Not due for an hour, so the outbox removes an abandoned upload only after that.
    expect(await intents(cleanupKey)).toEqual([{ id: created.id, due: true }]);

    // A second token for an unclaimed pathname would add an intent that outlives the first claim.
    expect(
      await createDirectUploadIntent({
        userId: "owner", pathname, cleanupKey, target: { kind: "project", id: project.id },
      }),
    ).toBe("conflict");
    expect(await intents(cleanupKey)).toHaveLength(1);

    expect(await findDirectUploadIntent({ userId: "owner", pathname, target })).toBe(created.id);
    expect(await findDirectUploadIntent({ userId: "intruder", pathname, target })).toBeNull();
    expect(
      await findDirectUploadIntent({ userId: "owner", pathname, target: { kind: "project", id: project.id } }),
    ).toBeNull();
    expect(
      await findDirectUploadIntent({ userId: "owner", pathname: `uploads/${crypto.randomUUID()}`, target }),
    ).toBeNull();
    await pool.current!.query(
      "UPDATE storage_deletions SET lease_token = gen_random_uuid() WHERE id = $1",
      [created.id],
    );
    expect(await findDirectUploadIntent({ userId: "owner", pathname, target })).toBeNull();
    await pool.current!.query(
      "UPDATE storage_deletions SET lease_token = NULL WHERE id = $1",
      [created.id],
    );

    expect(
      await saveContractUploadForUser({
        userId: "owner",
        contractId: item.id,
        projectId: null,
        title: "Direct",
        fileName: "scan.pdf",
        storageKey: `https://store.private.blob.vercel-storage.com/${pathname}`,
        storageIntentId: created.id,
        bucket: "vercel-blob",
        contentType: "application/pdf",
        sizeBytes: 9 * 1024 * 1024,
        text: "finalized",
        extractionMethod: "pdf_parse",
        extractionConfidence: 100,
      }),
    ).toBe("saved");
    expect(await intents(cleanupKey)).toEqual([]);
    expect(await findDirectUploadIntent({ userId: "owner", pathname, target })).toBeNull();
    expect(
      (await pool.current!.query("SELECT 1 FROM direct_uploads WHERE pathname = $1", [pathname])).rowCount,
    ).toBe(0);

    // Deleting the target drops the binding but keeps the intent, so the blob is still removed.
    const projectPathname = `uploads/${crypto.randomUUID()}`;
    const projectTarget = { kind: "project", id: project.id } as const;
    const pending = await createDirectUploadIntent({
      userId: "owner", pathname: projectPathname, cleanupKey: `blob:${projectPathname}`, target: projectTarget,
    });
    if (!pending || pending === "conflict") throw new Error("expected an intent");
    await deleteProjectForUser({ userId: "owner", projectId: project.id });
    expect(await intents(`blob:${projectPathname}`)).toEqual([{ id: pending.id, due: true }]);
    expect(
      (await pool.current!.query("SELECT 1 FROM direct_uploads WHERE pathname = $1", [projectPathname])).rowCount,
    ).toBe(0);
    expect(
      await createDirectUploadIntent({
        userId: "owner", pathname: `uploads/${crypto.randomUUID()}`, cleanupKey: "blob:x", target: projectTarget,
      }),
    ).toBeNull();
  });

  it("uses code point offsets for SQL windows without splitting supplementary characters", async () => {
    const item = await contract();
    await pool.current!.query(
      "UPDATE contracts SET text_content = repeat('😀', 12000) || 'tail' WHERE id = $1",
      [item.id],
    );
    const first = await getContractWindowForUser("owner", item.id, 0);
    expect(first?.characterCount).toBe(12004);
    expect(first?.text).toBe("😀".repeat(12000));
    expect(
      (await getContractWindowForUser("owner", item.id, 12000))?.text,
    ).toBe("tail");
    expect(await getContractWindowForUser("intruder", item.id, 0)).toBeNull();
  });

  it("atomic setting patches preserve fields omitted by concurrent callers", async () => {
    await Promise.all([
      upsertUserSettings({
        userId: "settings-owner",
        primaryModel: "model-test",
      }),
      upsertUserSettings({
        userId: "settings-owner",
        personality: "signloop-assistant",
      }),
    ]);
    expect(await getUserSettingsByUserId("settings-owner")).toMatchObject({
      primaryModel: "model-test",
      personality: "signloop-assistant",
    });
  });

  it("applies each pending migration once when two runners race, without holding the lock afterwards", async () => {
    const db = pool.current!;
    const lockQuery =
      "SELECT count(*)::integer AS count FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND classid = 0 AND objid = 736194821";
    await db.query("DROP SCHEMA IF EXISTS migration_race CASCADE");
    await db.query("CREATE SCHEMA migration_race");
    const gate = await db.connect();
    const runners = [await db.connect(), await db.connect()];
    let running: Promise<unknown> | undefined;
    try {
      for (const runner of runners)
        await runner.query("SET search_path TO migration_race");
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock(736194821)");
      // Both runners queue behind the gate, so both read an empty applied set and every file
      // must be skipped by whichever runner reaches it second.
      running = Promise.all(runners.map((runner) => runMigrations(runner)));
      await vi.waitFor(
        async () =>
          expect(
            (await db.query(`${lockQuery} AND NOT granted`)).rows[0].count,
          ).toBe(2),
        { timeout: 5_000 },
      );
      await gate.query("COMMIT");
      await running;
      const [raced, expected] = await Promise.all([
        db.query(
          "SELECT filename FROM migration_race.schema_migrations ORDER BY filename",
        ),
        db.query("SELECT filename FROM public.schema_migrations ORDER BY filename"),
      ]);
      expect(raced.rows).toEqual(expected.rows);
      expect((await db.query(lockQuery)).rows[0].count).toBe(0);
    } finally {
      await gate.query("ROLLBACK").catch(() => {});
      await running?.catch(() => {});
      gate.release();
      for (const runner of runners) runner.release(true);
      await db.query("DROP SCHEMA IF EXISTS migration_race CASCADE");
    }
  });

  it("deletes every row an account owns and queues its stored objects, leaving other accounts intact", async () => {
    async function seed() {
      const userId = await resolveWorkOSUserId({ id: `user_${crypto.randomUUID()}` });
      const { principal } = admissionLimits(userId);
      const project = await createProjectForUser({ userId, title: "Lease" });
      const contextKey = `account-context-${crypto.randomUUID()}`;
      await addContextDocumentToProject({
        userId, projectId: project.id, title: "Brief", documentType: "other", storageKey: contextKey,
        bucket: "test", originalFilename: "brief.txt", contentType: "text/plain", sizeBytes: 5,
        extractedText: "Brief", wordCount: 1,
      });
      const contracts = [
        await createContractForUser({ userId, title: "In project", projectId: project.id }),
        await createContractForUser({ userId, title: "Loose" }),
      ];
      const fileKeys: string[] = [];
      for (const item of contracts) {
        const storageKey = `account-file-${crypto.randomUUID()}`;
        fileKeys.push(storageKey);
        await saveContractUploadForUser({
          userId, contractId: item.id, projectId: item.projectId, title: item.title,
          fileName: "agreement.txt", storageKey, bucket: "test", contentType: "text/plain",
          sizeBytes: 12, extractionMethod: null, extractionConfidence: null, text: "Clause text.",
        });
        const snapshot = await getContractWithLatestAnalysisForUser(userId, item.id);
        await createAnalysisForContract({
          userId, contractId: item.id, expectedRevision: snapshot!.revision, riskBadge: "LOW",
          resultJson: result, llmProvider: "test", llmModel: "test",
        });
        expect(await saveContractNotesForUser(userId, item.id, { acceptanceReasons: "Fair", openQuestions: "Deposit?" }, null))
          .toMatchObject({ status: "saved" });
        await pool.current!.query(
          `INSERT INTO clarify_decisions(contract_id, user_id, item_key, source_revision, state, item_label)
           VALUES ($1, $2, 'v1:unstated:term', $3, 'accepted', 'Term')`,
          [item.id, userId, `sha256:${"a".repeat(64)}`],
        );
      }
      // A legacy file row: no contract, and its object key in blob_path.
      const legacyKey = `account-legacy-${crypto.randomUUID()}`;
      await pool.current!.query(
        "INSERT INTO contract_files(user_id, file_name, blob_path) VALUES ($1, 'old.pdf', $2)",
        [userId, legacyKey],
      );
      const thread = await createChatThreadForUser({ userId });
      await appendChatMessagesToThread({ userId, threadId: thread.id, messages: [
        { role: "user", content: "Summarize" },
        { role: "assistant", content: "Summary" },
      ] });
      expect(await saveChatThreadPlanForUser({
        userId, threadId: thread.id, items: [{ text: "Summarize the notes", status: "done" }],
      })).toMatchObject({ status: "saved" });
      const document = { id: crypto.randomUUID(), name: "notes.txt", mediaType: "text/plain", size: 5, text: "Notes" };
      await saveChatFileForUser({ userId, threadId: thread.id, file: document, data: Buffer.from(document.text) });
      await pool.current!.query(
        "INSERT INTO chat_attachments(thread_id, image_data) VALUES ($1, $2)",
        [thread.id, Buffer.from("png")],
      );
      await upsertUserSettings({ userId, personality: "bare-llm" });
      await seedCalendar(userId, crypto.randomUUID());
      expect(await claimGenerationOperation(userId, "contract", contracts[0]!.id, 60)).toBeTypeOf("function");
      expect(await claimGenerationOperation(userId, "chat", thread.id, 60)).toBeTypeOf("function");
      // A unified turn in its own chat, with a row in every table migrations 044-047 add. Its private
      // text is the owner ID, so the sweep below finds any copy the deletion leaves.
      const turnThread = await createChatThreadForUser({ userId });
      const turn = await seedTurnData(pool.current!, { userId, threadId: turnThread.id }, userId);
      // Acceptance holds this lease. A later short turn cannot start alongside a live task.
      const runs = await seedChatRuns(thread.id, crypto.randomUUID());
      await pool.current!.query(
        "INSERT INTO chat_admissions(token, principal, expires_at) VALUES ($1, $2, now() + interval '1 minute')",
        [crypto.randomUUID(), principal],
      );
      await pool.current!.query(
        "INSERT INTO chat_request_budgets(bucket, window_start, requests) VALUES ($1, date_trunc('hour', now()), 1)",
        [principal],
      );
      return {
        userId, principal, projectIds: [project.id], threadIds: [thread.id], runs,
        contractIds: contracts.map((item) => item.id),
        storageKeys: [contextKey, ...fileKeys, legacyKey, turn.objectKey],
        turn: { owner: { userId, threadId: turnThread.id }, runId: turn.run.id },
      };
    }
    type Account = Awaited<ReturnType<typeof seed>>;

    async function count(table: string, where: string, values: unknown[]) {
      const { rows } = await pool.current!.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM ${table} WHERE ${where}`, values,
      );
      return rows[0]!.count;
    }
    const rowsOf = async (account: Account) => ({
      projects: await count("projects", "user_id = $1", [account.userId]),
      contracts: await count("contracts", "user_id = $1", [account.userId]),
      contractsById: await count("contracts", "id = ANY($1::uuid[])", [account.contractIds]),
      analyses: await count("analyses", "contract_id = ANY($1::uuid[])", [account.contractIds]),
      contractFiles: await count("contract_files", "user_id = $1", [account.userId]),
      contractNotes: await count("contract_notes", "contract_id = ANY($1::uuid[])", [account.contractIds]),
      clarifyDecisions: await count("clarify_decisions", "contract_id = ANY($1::uuid[])", [account.contractIds]),
      contextDocuments: await count("context_documents", "project_id = ANY($1::uuid[])", [account.projectIds]),
      threads: await count("chat_threads", "user_id = $1", [account.userId]),
      plans: await count("chat_threads", "user_id = $1 AND plan_json IS NOT NULL", [account.userId]),
      messages: await count("chat_messages", "thread_id = ANY($1::uuid[])", [account.threadIds]),
      attachments: await count("chat_attachments", "thread_id = ANY($1::uuid[])", [account.threadIds]),
      chatFiles: await count("chat_files", "thread_id = ANY($1::uuid[])", [account.threadIds]),
      ...(await chatRunRows(account.runs.runIds)),
      ...(await countTurnData(pool.current!, account.turn.owner, account.turn.runId)),
      settings: await count("user_settings", "user_id = $1", [account.userId]),
      calendarConnections: await count("calendar_connections", "user_id = $1", [account.userId]),
      calendarConsents: await count("calendar_oauth_states", "user_id = $1", [account.userId]),
      leases: await count("generation_operations", "entity_key LIKE '%:' || $1 || ':%'", [account.userId]),
      admissions: await count("chat_admissions", "principal = $1", [account.principal]),
      budgets: await count("chat_request_budgets", "bucket = $1", [account.principal]),
      identities: await count("auth_identities", "user_id = $1", [account.userId]),
      users: await count("application_users", "id = $1", [account.userId]),
    });
    const queued = async (account: Account) =>
      (await pool.current!.query<{ storage_key: string }>(
        "SELECT DISTINCT storage_key FROM storage_deletions WHERE storage_key = ANY($1)",
        [account.storageKeys],
      )).rows.map((row) => row.storage_key).sort();

    const deleted = await seed();
    const kept = await seed();
    const keptBefore = await rowsOf(kept);
    expect(Object.values(keptBefore).every((rows) => rows > 0)).toBe(true);
    expect(await queued(deleted)).toEqual([]);

    // Deleting one chat takes its tasks and every task ledger with it, and only its owner can.
    const doomedThread = await createChatThreadForUser({ userId: deleted.userId });
    const doomedRuns = await seedChatRuns(doomedThread.id, crypto.randomUUID());
    expect(Object.values(await chatRunRows(doomedRuns.runIds)).every((rows) => rows > 0)).toBe(true);
    expect(await deleteChatThreadForUser({ userId: kept.userId, threadId: doomedThread.id })).toBe(false);
    expect(Object.values(await chatRunRows(doomedRuns.runIds)).every((rows) => rows > 0)).toBe(true);
    expect(await deleteChatThreadForUser({ userId: deleted.userId, threadId: doomedThread.id })).toBe(true);
    expect(Object.values(await chatRunRows(doomedRuns.runIds)).every((rows) => rows === 0)).toBe(true);
    expect(await count("chat_files", "id = $1", [doomedRuns.versionIds[1]])).toBe(0);
    const deletedBefore = await rowsOf(deleted);
    expect(Object.values(deletedBefore).every((rows) => rows > 0)).toBe(true);

    // Data first: the login mapping stays until WorkOS has deleted the user. A worker still
    // writing the active task when the deletion starts is waited for, and its writes are swept.
    const worker = await pool.current!.connect();
    try {
      await worker.query("BEGIN");
      await worker.query(
        "UPDATE chat_runs SET last_message = 'Late progress', event_seq = event_seq + 1 WHERE id = $1 AND lease_generation = 1",
        [deleted.runs.activeRunId],
      );
      await worker.query(
        "INSERT INTO chat_run_events(run_id, seq, state_version, status, message) VALUES ($1, 2, 1, 'working', 'Late progress')",
        [deleted.runs.activeRunId],
      );
      const deletion = deleteAccountForUser(deleted.userId, { keepLogin: true });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await worker.query("COMMIT");
      await deletion;
    } finally {
      worker.release();
    }
    const { identities, users, ...data } = await rowsOf(deleted);
    expect({ identities, users }).toEqual({ identities: 1, users: 1 });
    expect(Object.values(data).every((rows) => rows === 0)).toBe(true);

    // A worker that outlived the deletion matches no task and cannot write one back.
    expect((await pool.current!.query(
      "UPDATE chat_runs SET status = 'verifying' WHERE id = $1 AND lease_generation = 1",
      [deleted.runs.activeRunId],
    )).rowCount).toBe(0);
    // 23503: the foreign key, not another constraint, refuses them.
    await expect(pool.current!.query(
      "INSERT INTO chat_run_events(run_id, seq, state_version, status, message) VALUES ($1, 3, 1, 'working', 'Too late')",
      [deleted.runs.activeRunId],
    )).rejects.toMatchObject({ code: "23503" });
    await expect(pool.current!.query(
      `INSERT INTO chat_runs(thread_id, turn_id, input_json, input_digest, budget_minutes, status)
       VALUES ($1, gen_random_uuid(), '{}', $2, 30, 'queued')`,
      [deleted.threadIds[0], "f".repeat(64)],
    )).rejects.toMatchObject({ code: "23503" });

    // A write already under way when the final deletion starts is waited for and swept.
    const late = await pool.current!.connect();
    let lateContractId: string;
    try {
      await late.query("BEGIN");
      await late.query("SELECT id FROM application_users WHERE id = $1 FOR SHARE", [deleted.userId]);
      lateContractId = (await late.query<{ id: string }>(
        "INSERT INTO contracts(user_id, title) VALUES ($1, 'Late') RETURNING id", [deleted.userId],
      )).rows[0]!.id;
      const deletion = deleteAccountForUser(deleted.userId);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await late.query("COMMIT");
      await deletion;
    } finally {
      late.release();
    }
    expect(await count("contracts", "id = $1", [lateContractId])).toBe(0);
    // A request that resolved the owner before the deletion cannot recreate data after it.
    await expect(createContractForUser({ userId: deleted.userId, title: "After" })).rejects.toThrow();
    await expect(createProjectForUser({ userId: deleted.userId, title: "After" })).rejects.toThrow();
    await expect(createChatThreadForUser({ userId: deleted.userId })).rejects.toThrow();
    await expect(upsertUserSettings({ userId: deleted.userId, personality: "bare-llm" })).rejects.toThrow();

    const remaining = await rowsOf(deleted);
    expect(remaining).toEqual(Object.fromEntries(Object.keys(remaining).map((key) => [key, 0])));
    // No text column anywhere holds the owner ID any more.
    const { rows: columns } = await pool.current!.query<{ table_name: string; column_name: string }>(
      `SELECT c.table_name, c.column_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.data_type IN ('text', 'character varying')`,
    );
    expect(columns.length).toBeGreaterThan(10);
    for (const table of ["chat_browser_copies", "chat_turn_bodies", "chat_turn_inbox", "chat_thread_queue", "chat_python_cells", "push_subscriptions"])
      expect(columns.some((col) => col.table_name === table), table).toBe(true);
    for (const { table_name, column_name } of columns) {
      expect(await count(`"${table_name}"`, `"${column_name}" = $1`, [deleted.userId]), `${table_name}.${column_name}`).toBe(0);
    }
    expect(await queued(deleted)).toEqual([...deleted.storageKeys].sort());

    expect(await rowsOf(kept)).toEqual(keptBefore);
    expect(await queued(kept)).toEqual([]);

    // Idempotent: a repeat finds nothing left and succeeds.
    await expect(deleteAccountForUser(deleted.userId)).resolves.toBeUndefined();
    expect(await rowsOf(kept)).toEqual(keptBefore);
  });

  it("exports exactly one account's rows and files, without operational rows or storage keys", async () => {
    const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), "signloop-export-"));
    vi.stubEnv("LOCAL_STORAGE_PATH", storageRoot);
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
    async function store(prefix: string, bytes: Buffer) {
      const storageKey = `${prefix}-${crypto.randomUUID()}`;
      await fs.writeFile(path.join(storageRoot, storageKey), bytes);
      return storageKey;
    }
    async function seed() {
      const userId = await resolveWorkOSUserId({ id: `user_${crypto.randomUUID()}` });
      const { principal } = admissionLimits(userId);
      const tag = crypto.randomUUID();
      const project = await createProjectForUser({ userId, title: `Project ${tag}` });
      const contextBytes = Buffer.from(`Context ${tag}`);
      const contextKey = await store("export-context", contextBytes);
      const contextDocument = await addContextDocumentToProject({
        userId, projectId: project.id, title: "Brief", documentType: "other", storageKey: contextKey,
        bucket: "test", originalFilename: "../brief.txt", contentType: "text/plain",
        sizeBytes: contextBytes.length, extractedText: "Brief", wordCount: 1,
      });
      const contract = await createContractForUser({ userId, title: "Lease", projectId: project.id });
      await setContractJurisdictionForUser({ userId, contractId: contract.id, jurisdiction: `Ontario ${tag}` });
      await pool.current!.query(
        "UPDATE contracts SET confirmed_party = $2, party_confirmed_at = now() WHERE id = $1",
        [contract.id, `Studio ${tag}`],
      );
      const uploads: Buffer[] = [];
      // Two uploads with one name: both originals are exported, the second renamed. Uploads are
      // write-once now, so clearing the text stands in for a contract re-uploaded before that.
      for (const text of ["First lease.", "Second lease."]) {
        const bytes = Buffer.from(text);
        uploads.push(bytes);
        await pool.current!.query("UPDATE contracts SET text_content = NULL WHERE id = $1", [contract.id]);
        await saveContractUploadForUser({
          userId, contractId: contract.id, projectId: project.id, title: "Lease", fileName: "lease.txt",
          storageKey: await store("export-file", bytes), bucket: "test", contentType: "text/plain",
          sizeBytes: bytes.length, extractionMethod: null, extractionConfidence: null, text,
        });
      }
      const snapshot = await getContractWithLatestAnalysisForUser(userId, contract.id);
      await createAnalysisForContract({
        userId, contractId: contract.id, expectedRevision: snapshot!.revision, riskBadge: "LOW",
        resultJson: { summary: `Analysis ${tag}` }, llmProvider: "test", llmModel: "test",
      });
      const notes = { acceptanceReasons: `Accept ${tag}`, openQuestions: `Ask ${tag}` };
      expect(await saveContractNotesForUser(userId, contract.id, notes, null)).toMatchObject({ status: "saved" });
      await pool.current!.query(
        `INSERT INTO clarify_decisions(contract_id, user_id, item_key, source_revision, state, reason, item_label)
         VALUES ($1, $2, 'v1:unstated:term', $3, 'accepted', $4, 'Term')`,
        [contract.id, userId, `sha256:${"a".repeat(64)}`, `Decided ${tag}`],
      );
      // A contract without notes exports null.
      const unnoted = await createContractForUser({ userId, title: "Unnoted" });
      const thread = await createChatThreadForUser({ userId, title: "Questions" });
      const webSources = [{ number: 1, title: "Source", url: "https://source.test" }];
      const turn = await appendChatMessagesToThread({ userId, threadId: thread.id, messages: [
        { role: "user", content: "Draw it" },
        {
          role: "assistant",
          content: `![Generated image](data:image/png;base64,${png.toString("base64")})`,
          metadata: { agentMessages: [{ role: "assistant", content: [{ type: "text", text: "private replay" }] }], webSources },
        },
      ] });
      expect(await saveChatThreadPlanForUser({
        userId, threadId: thread.id, items: [{ text: `Plan ${tag}`, status: "in_progress" }],
      })).toMatchObject({ status: "saved" });
      const chatBytes = Buffer.from(`Notes ${tag}`);
      const chatFile = { id: crypto.randomUUID(), name: "notes.txt", mediaType: "text/plain", size: chatBytes.length, text: "Notes" };
      await saveChatFileForUser({ userId, threadId: thread.id, file: chatFile, data: chatBytes });
      const runs = await seedChatRuns(thread.id, tag, { user: turn[0]!.id, assistant: turn[1]!.id });
      await upsertUserSettings({ userId, personality: "bare-llm" });
      const calendar = await seedCalendar(userId, tag);
      expect(await claimGenerationOperation(userId, "contract", contract.id, 60)).toBeTypeOf("function");
      await pool.current!.query(
        "INSERT INTO chat_admissions(token, principal, expires_at) VALUES ($1, $2, now() + interval '1 minute')",
        [crypto.randomUUID(), principal],
      );
      return { userId, principal, tag, project, contextDocument, contextBytes, contract, unnoted, notes, uploads, thread, chatFile, chatBytes, webSources, turn, runs, calendar };
    }

    try {
      const owner = await seed();
      const other = await seed();
      const data = await getAccountExportForUser(owner.userId);

      expect(data.projects.map((row) => row.id)).toEqual([owner.project.id]);
      expect(data.contextDocuments.map((row) => row.id)).toEqual([owner.contextDocument.id]);
      expect(data.contracts.map((row) => [row.id, row.textContent])).toEqual([
        [owner.contract.id, "Second lease."],
        [owner.unnoted.id, null],
      ]);
      expect(data.contracts[0]).toMatchObject({ confirmedJurisdiction: `Ontario ${owner.tag}` });
      expect(data.contracts[0]!.jurisdictionConfirmedAt).toBeTruthy();
      expect(data.contracts[0]).toMatchObject({ confirmedParty: `Studio ${owner.tag}` });
      expect(data.contracts[0]!.partyConfirmedAt).toBeTruthy();
      expect(data.contracts[1]).toMatchObject({ confirmedParty: null, partyConfirmedAt: null });
      expect(data.contractFiles.map((row) => row.contractId)).toEqual([owner.contract.id, owner.contract.id]);
      expect(data.contractNotes).toEqual([
        { contractId: owner.contract.id, ...owner.notes, createdAt: expect.any(Date), updatedAt: expect.any(Date) },
      ]);
      expect(data.clarifyDecisions.map((row) => [row.contractId, row.reason])).toEqual([
        [owner.contract.id, `Decided ${owner.tag}`],
      ]);
      expect(data.analyses.map((row) => [row.contractId, row.resultJson])).toEqual([
        [owner.contract.id, { summary: `Analysis ${owner.tag}` }],
      ]);
      expect(data.chatThreads.map((row) => row.id)).toEqual([owner.thread.id]);
      expect(data.chatThreads.map((row) => row.plan?.items)).toEqual([
        [{ text: `Plan ${owner.tag}`, status: "in_progress" }],
      ]);
      expect(data.chatMessages.map((row) => row.role)).toEqual(["user", "assistant"]);
      expect(data.chatMessages[1]!.webSources).toEqual(owner.webSources);
      expect(data.chatMessages[1]).not.toHaveProperty("agentMessages");
      // The published draft version is also the chat's download.
      expect(data.chatFiles.map((row) => [row.id, row.sizeBytes])).toEqual([
        [owner.chatFile.id, owner.chatBytes.length],
        [owner.runs.versionIds[1], owner.runs.drafts[1]!.length],
      ]);
      expect(data.chatImages).toHaveLength(1);
      expect(data.settings).toMatchObject({ personality: "bare-llm", primaryModel: null });
      // The connected account and its permission only: no connection id, scope, tokens or consent.
      expect(data.calendarConnection).toEqual({ email: owner.calendar.email, canSend: true, connectedAt: expect.any(Date) });

      // Tasks: the request, goal, owner instructions, progress, decided changes, captured sources
      // and every draft version, in task order.
      // Its check history, blockers and optional ideas export by name only (WP2).
      const { requestFile, requirements, checks, assumptions, checkHistory } = owner.runs;
      expect(data.chatRuns).toEqual([
        {
          id: owner.runs.completedRunId, threadId: owner.thread.id, status: "completed",
          statusMessage: `Verified ${owner.tag}`, budgetMinutes: 30, goalVersion: 2,
          requestText: `Compare ${owner.tag}`,
          requestFiles: [{ id: requestFile.id, name: requestFile.name, mediaType: requestFile.mediaType, size: requestFile.size }],
          requirements, checks, assumptions, ...checkHistory,
          userMessageId: owner.turn[0]!.id, assistantMessageId: owner.turn[1]!.id,
          createdAt: expect.any(Date), startedAt: expect.any(Date), deadlineAt: expect.any(Date), completedAt: expect.any(Date),
        },
        {
          id: owner.runs.activeRunId, threadId: owner.thread.id, status: "working",
          statusMessage: `Working ${owner.tag}`, budgetMinutes: 60, goalVersion: 1,
          requestText: `Follow up ${owner.tag}`, requestFiles: [], requirements: [], checks: [],
          records: [], invalidations: [], blockers: [], assumptions: [], improvements: [],
          userMessageId: null, assistantMessageId: null,
          createdAt: expect.any(Date), startedAt: expect.any(Date), deadlineAt: expect.any(Date), completedAt: null,
        },
      ]);
      expect(data.chatRunInstructions.map((row) => [row.runId, row.kind, row.text])).toEqual([
        [owner.runs.completedRunId, "steer", `Amend ${owner.tag}`],
        [owner.runs.completedRunId, "approval", null],
      ]);
      expect(data.chatRunProgress.map((row) => [row.runId, row.status, row.message])).toEqual([
        [owner.runs.completedRunId, "working", `Reading ${owner.tag}`],
        [owner.runs.completedRunId, "completed", `Verified ${owner.tag}`],
        [owner.runs.activeRunId, "working", `Working ${owner.tag}`],
      ]);
      expect(data.chatRunActions.map((row) => [row.id, row.tool, row.effect, row.state, row.receiptSummary])).toEqual([
        [owner.runs.localActionId, "save_notes", "local", "succeeded", `Saved note ${owner.tag}`],
        [owner.runs.deniedActionId, "send_email", "external", "denied", null],
      ]);
      expect(data.chatRunActions[0]).toMatchObject({
        proposal:{kind:"contract",contractTitle:"Agreement "+owner.tag,operationId:owner.runs.localActionId,
          input:{acceptanceReasons:"Reviewed "+owner.tag}}, approved:true, decidedAt:expect.any(Date),
      });
      expect(data.chatRunActions[1]).toMatchObject({proposal:null,approved:null,decidedAt:null});
      // A browser capture adds what the page showed and its screenshot's size and digest, never the bytes.
      // A browser session capture also exports its session id, observed address and steps.
      const { capture, captureId, sessionActionId, sessionCapture, sessionCaptureId } = owner.runs;
      const screenshotDigest = createHash("sha256").update(capture.screenshot).digest("hex");
      const sessionScreenshotDigest = createHash("sha256").update(sessionCapture.screenshot).digest("hex");
      expect(data.chatRunSources).toEqual([
        {
          runId: owner.runs.completedRunId, id: owner.runs.sourceId, url: `https://vendor.test/${owner.tag}`,
          title: `Pricing ${owner.tag}`, httpStatus: 200, passage: owner.runs.passage,
          digest: createHash("sha256").update(owner.runs.passage).digest("hex"), capturedAt: expect.any(Date),
        },
        {
          runId: owner.runs.completedRunId, id: captureId, url: `https://vendor.test/${owner.tag}/annual`,
          title: `Annual pricing ${owner.tag}`, httpStatus: 200, passage: capture.passage,
          digest: createHash("sha256").update(capture.passage).digest("hex"), capturedAt: expect.any(Date),
          browserState: capture.browserState,
          screenshot: { sizeBytes: capture.screenshot.length, digest: screenshotDigest },
        },
        // A page a researcher read is a source like any other; the delegation itself is a read.
        {
          runId: owner.runs.completedRunId, id: owner.runs.research.sourceId,
          url: `https://research.test/${owner.tag}/pricing`, title: `Research pricing ${owner.tag}`, httpStatus: 200,
          passage: owner.runs.research.passage,
          digest: createHash("sha256").update(owner.runs.research.passage).digest("hex"), capturedAt: expect.any(Date),
        },
        {
          runId: owner.runs.completedRunId, id: sessionCaptureId, url: sessionCapture.url,
          title: sessionCapture.title, httpStatus: 200, passage: sessionCapture.passage,
          digest: createHash("sha256").update(sessionCapture.passage).digest("hex"), capturedAt: expect.any(Date),
          browserState: sessionCapture.browserState,
          screenshot: { sizeBytes: sessionCapture.screenshot.length, digest: sessionScreenshotDigest },
          browserSession: sessionActionId,
          browserLocation: sessionCapture.browserLocation,
          browserSteps: sessionCapture.browserSteps,
        },
      ]);
      // Screenshot bytes are read only through the owner's task, and only for a browser capture.
      const shot = await getChatRunScreenshotForUser(owner.userId, owner.runs.completedRunId, captureId);
      expect(shot).toEqual({ data: capture.screenshot, digest: screenshotDigest });
      expect(isVerifiedChatRunScreenshot(shot!.data, shot!.digest)).toBe(true);
      const sessionShot = await getChatRunScreenshotForUser(owner.userId, owner.runs.completedRunId, sessionCaptureId);
      expect(sessionShot).toEqual({ data: sessionCapture.screenshot, digest: sessionScreenshotDigest });
      expect(isVerifiedChatRunScreenshot(sessionShot!.data, sessionShot!.digest)).toBe(true);
      expect(await getChatRunScreenshotForUser(other.userId, owner.runs.completedRunId, sessionCaptureId)).toBeNull();
      expect(await getChatRunScreenshotForUser(owner.userId, owner.runs.completedRunId, captureId, owner.thread.id))
        .toEqual(shot);
      expect(await getChatRunScreenshotForUser(other.userId, owner.runs.completedRunId, captureId)).toBeNull();
      expect(await getChatRunScreenshotForUser(other.userId, other.runs.completedRunId, captureId)).toBeNull();
      expect(await getChatRunScreenshotForUser(owner.userId, owner.runs.activeRunId, captureId)).toBeNull();
      expect(await getChatRunScreenshotForUser(owner.userId, owner.runs.completedRunId, owner.runs.sourceId)).toBeNull();
      expect(await getChatRunScreenshotForUser(owner.userId, owner.runs.completedRunId, captureId, other.thread.id))
        .toBeNull();
      expect(await getChatRunScreenshotForUser(owner.userId, other.runs.completedRunId, other.runs.captureId)).toBeNull();
      expect((await getChatRunScreenshotForUser(other.userId, other.runs.completedRunId, other.runs.captureId))?.data)
        .toEqual(other.runs.capture.screenshot);
      expect(data.chatRunFiles.map((row) => [row.id, row.fileId, row.revision, row.filename, row.sizeBytes, row.digest, row.published])).toEqual(
        owner.runs.drafts.map((bytes, index) => [
          owner.runs.versionIds[index], owner.runs.fileId, index + 1, "draft.txt", bytes.length,
          createHash("sha256").update(bytes).digest("hex"), index === 1,
        ]),
      );
      // Draft bytes are read only through the owner's chat and task.
      const [versionId] = owner.runs.versionIds;
      expect(await getChatRunFileForUser(owner.userId, owner.thread.id, owner.runs.completedRunId, versionId!)).toEqual(owner.runs.drafts[0]);
      expect(await getChatRunFileForUser(other.userId, owner.thread.id, owner.runs.completedRunId, versionId!)).toBeNull();
      expect(await getChatRunFileForUser(owner.userId, owner.thread.id, owner.runs.activeRunId, versionId!)).toBeNull();
      expect(await getChatRunFileForUser(owner.userId, other.thread.id, owner.runs.completedRunId, versionId!)).toBeNull();

      const exportedText = JSON.stringify(data);
      for (const id of [
        other.userId, other.tag, other.project.id, other.contract.id, other.unnoted.id, other.thread.id, other.chatFile.id,
        ...other.runs.runIds, ...other.runs.versionIds, other.runs.sourceId, other.runs.captureId,
        other.runs.sessionActionId, other.runs.sessionCaptureId,
        other.runs.research.sourceId,
        createHash("sha256").update(other.runs.capture.screenshot).digest("hex"),
        createHash("sha256").update(other.runs.sessionCapture.screenshot).digest("hex"),
        owner.runs.frozenMarker, other.runs.frozenMarker,
        other.calendar.email, other.calendar.connectionId, owner.calendar.connectionId,
        // A delegation and its researchers' IDs stay private to the task.
        owner.runs.research.delegationId, ...owner.runs.research.childIds,
      ]) {
        expect(exportedText).not.toContain(id);
      }
      expect(exportedText).not.toContain(capture.screenshot.toString("base64"));
      expect(exportedText).not.toContain(capture.screenshot.toString("hex"));
      expect(exportedText).not.toContain(sessionCapture.screenshot.toString("base64"));
      expect(exportedText).not.toContain(sessionCapture.screenshot.toString("hex"));
      // Leases, admissions and the login mapping are never read.
      expect(exportedText).not.toContain(owner.principal);
      expect(exportedText).not.toContain(owner.userId);
      expect(exportedText).not.toContain("private replay");
      // Nor are a task's private checkpoint, candidates, signatures, tokens, tool inputs and results,
      // attempts, usage, internal commands or dispatch and lease state.
      expect(exportedText).not.toContain("-secret-");
      const { rows: [operational] } = await pool.current!.query<{ values: string[] }>(
        `SELECT array_agg(v) AS values FROM chat_runs r,
           LATERAL unnest(ARRAY[r.turn_id::text, r.dispatch_key::text, r.slot_token::text, r.input_digest]) AS v
         WHERE r.id = ANY($1::uuid[]) AND v IS NOT NULL`,
        [owner.runs.runIds],
      );
      expect(operational!.values.length).toBeGreaterThanOrEqual(7);
      for (const value of operational!.values) expect(exportedText).not.toContain(value);

      // The archive built from it holds every original file byte-for-byte, and no storage keys.
      const entries = await unzip(createAccountExport({ userId: owner.userId, data, exportedAt: new Date() }));
      const root = "signloop-export";
      const contractsJson = json(entries, `${root}/contracts.json`) as Array<{
        id: string;
        files: Array<{ path: string }>;
        notes: Record<string, unknown> | null;
        decisions: Array<Record<string, unknown>>;
      }>;
      expect(contractsJson.map((row) => [row.id, row.notes])).toEqual([
        [owner.contract.id, { ...owner.notes, createdAt: expect.any(String), updatedAt: expect.any(String) }],
        [owner.unnoted.id, null],
      ]);
      expect(contractsJson.map((row) => row.decisions.map((decision) => decision.reason))).toEqual([
        [`Decided ${owner.tag}`],
        [],
      ]);
      const chatsJson = json(entries, `${root}/chats.json`) as Array<{
        id: string;
        plan: { items: unknown[]; updatedAt: string } | null;
      }>;
      expect(chatsJson.map((row) => [row.id, row.plan?.items])).toEqual([
        [owner.thread.id, [{ text: `Plan ${owner.tag}`, status: "in_progress" }]],
      ]);
      expect(json(entries, `${root}/calendar.json`)).toEqual({
        email: owner.calendar.email, canSend: true, connectedAt: expect.any(String),
      });
      expect(contractsJson[0]!.files.map((file) => file.path)).toEqual([
        `files/contracts/${owner.contract.id}/lease.txt`,
        `files/contracts/${owner.contract.id}/lease (2).txt`,
      ]);
      expect(entries.get(`${root}/files/contracts/${owner.contract.id}/lease.txt`)).toEqual(owner.uploads[0]);
      expect(entries.get(`${root}/files/contracts/${owner.contract.id}/lease (2).txt`)).toEqual(owner.uploads[1]);
      expect(entries.get(`${root}/files/projects/${owner.project.id}/_brief.txt`)).toEqual(owner.contextBytes);
      expect(entries.get(`${root}/files/chats/${owner.thread.id}/notes.txt`)).toEqual(owner.chatBytes);
      expect(entries.get(`${root}/files/chats/${owner.thread.id}/${data.chatImages[0]!.id}.png`)).toEqual(png);
      const tasksJson = (chatsJson[0] as unknown as {
        tasks: Array<{
          id: string;
          request: { text: string | null; files: unknown[] };
          instructions: unknown[];
          progress: unknown[];
          actions: unknown[];
          sources: Array<{
            id: string;
            passage: string;
            browserState?: string;
            screenshot?: { path: string; sizeBytes: number; digest: string };
            browserSession?: string;
            browserLocation?: string;
            browserSteps?: Array<{ label: string; url?: string }>;
          }>;
          files: Array<{ id: string; path: string; published: boolean }>;
        }>;
      }).tasks;
      expect(tasksJson.map((task) => [task.id, task.request.text, task.instructions.length, task.progress.length, task.actions.length])).toEqual([
        [owner.runs.completedRunId, `Compare ${owner.tag}`, 2, 2, 2],
        [owner.runs.activeRunId, `Follow up ${owner.tag}`, 0, 1, 0],
      ]);
      expect(tasksJson[0]).toMatchObject(owner.runs.checkHistory);
      expect(tasksJson[1]).toMatchObject({ records: [], invalidations: [], blockers: [], improvements: [] });
      const taskFolder = `files/chats/${owner.thread.id}/tasks/${owner.runs.completedRunId}`;
      expect(tasksJson[0]!.sources).toEqual([
        expect.objectContaining({ id: owner.runs.sourceId }),
        expect.objectContaining({
          id: captureId,
          browserState: capture.browserState,
          screenshot: {
            path: `${taskFolder}/screenshots/${captureId}.png`,
            sizeBytes: capture.screenshot.length,
            digest: screenshotDigest,
          },
        }),
        expect.objectContaining({ id: owner.runs.research.sourceId }),
        expect.objectContaining({
          id: sessionCaptureId,
          browserState: sessionCapture.browserState,
          browserSession: sessionActionId,
          browserLocation: sessionCapture.browserLocation,
          browserSteps: sessionCapture.browserSteps,
          screenshot: {
            path: `${taskFolder}/screenshots/${sessionCaptureId}.png`,
            sizeBytes: sessionCapture.screenshot.length,
            digest: sessionScreenshotDigest,
          },
        }),
      ]);
      expect(tasksJson[0]!.sources.map((source) => [source.id, source.passage])).toEqual([
        [owner.runs.sourceId, owner.runs.passage],
        [captureId, capture.passage],
        [owner.runs.research.sourceId, owner.runs.research.passage],
        [sessionCaptureId, sessionCapture.passage],
      ]);
      for (const passageOnly of [tasksJson[0]!.sources[0], tasksJson[0]!.sources[2]]) {
        expect(passageOnly).not.toHaveProperty("browserState");
        expect(passageOnly).not.toHaveProperty("screenshot");
        expect(passageOnly).not.toHaveProperty("browserSession");
        expect(passageOnly).not.toHaveProperty("browserLocation");
        expect(passageOnly).not.toHaveProperty("browserSteps");
      }
      for (const key of ["browserSession", "browserLocation", "browserSteps"]) {
        expect(tasksJson[0]!.sources[1]).not.toHaveProperty(key);
      }
      expect(entries.get(`${root}/${taskFolder}/screenshots/${captureId}.png`)).toEqual(capture.screenshot);
      expect(entries.get(`${root}/${taskFolder}/screenshots/${sessionCaptureId}.png`)).toEqual(sessionCapture.screenshot);
      expect(entries.get(`${root}/files/chats/${other.thread.id}/tasks/${other.runs.completedRunId}/screenshots/${other.runs.captureId}.png`))
        .toBeUndefined();
      expect(entries.get(`${root}/files/chats/${other.thread.id}/tasks/${other.runs.completedRunId}/screenshots/${other.runs.sessionCaptureId}.png`))
        .toBeUndefined();
      expect(tasksJson[0]!.files.map((file) => [file.id, file.path, file.published])).toEqual([
        [owner.runs.versionIds[0], `${taskFolder}/draft.txt`, false],
        [owner.runs.versionIds[1], `${taskFolder}/draft (2).txt`, true],
      ]);
      expect(entries.get(`${root}/${taskFolder}/draft.txt`)).toEqual(owner.runs.drafts[0]);
      expect(entries.get(`${root}/${taskFolder}/draft (2).txt`)).toEqual(owner.runs.drafts[1]);
      expect(entries.get(`${root}/files/chats/${owner.thread.id}/draft.txt`)).toEqual(owner.runs.drafts[1]);
      const archiveText = [...entries.values()].map((entry) => entry.toString("latin1")).join("\n");
      expect(archiveText).not.toContain("export-file-");
      expect(archiveText).not.toContain("export-context-");
      expect(archiveText).not.toContain(other.userId);
      expect(archiveText).not.toContain(other.tag);
      expect(archiveText).not.toContain("-secret-");
      expect(archiveText).not.toContain(owner.runs.frozenMarker);
      expect(archiveText).not.toContain(other.runs.frozenMarker);
      expect(entries.get(`${root}/README.txt`)!.toString()).not.toContain("could not be found");

      // An account with nothing in it exports empty collections.
      const empty = await getAccountExportForUser(await resolveWorkOSUserId({ id: `user_${crypto.randomUUID()}` }));
      expect(empty).toEqual({
        contracts: [], contractFiles: [], contractNotes: [], clarifyDecisions: [], analyses: [], projects: [], contextDocuments: [],
        chatThreads: [], chatMessages: [], chatFiles: [], chatImages: [],
        chatRuns: [], chatRunInstructions: [], chatRunProgress: [], chatRunActions: [], chatRunJobs: [], chatRunSources: [], chatRunFiles: [],
        settings: null,
      });
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(storageRoot, { recursive: true, force: true });
    }
  });

  describe("migration 028", () => {
    const upload = (userId: string, contractId: string, text: string) => ({
      userId,
      contractId,
      projectId: null,
      title: "Upload",
      fileName: "agreement.txt",
      storageKey: `migration-028-${contractId}`,
      bucket: "test",
      contentType: "text/plain",
      sizeBytes: Buffer.byteLength(text),
      extractionMethod: "plain_text" as const,
      extractionConfidence: null,
      text,
    });

    it("counts recorded migrations in one plain query, treating a missing table as none applied", async () => {
      const files = await listMigrationFiles();
      expect(files).toContain("028_performance_optimizations.sql");
      expect(files).toEqual([...files].sort());
      const count = (table: string) =>
        countAppliedMigrations(
          (names) =>
            pool.current!.query(
              `SELECT count(*)::integer AS applied_count FROM ${table} WHERE filename = ANY($1::text[])`,
              [names],
            ),
          files,
        );
      expect(await count("schema_migrations")).toBe(files.length);
      expect(await count("schema_migrations_not_created")).toBe(0);
      await expect(
        countAppliedMigrations(
          () => pool.current!.query("SELECT count(*)::integer AS applied_count FROM schema_migrations WHERE no_such_column"),
          files,
        ),
      ).rejects.toMatchObject({ code: "42703" });
    });

    it("claims in the database exactly when admissionRejection finds no limit reached", async () => {
      await pool.current!.query("TRUNCATE chat_admissions, chat_request_budgets");
      const principal = "parity-principal";
      // Two live slots of the caller's, three of another principal's, one expired slot of the
      // caller's, and budgets of 7 requests today and 4 this hour.
      await pool.current!.query(
        `INSERT INTO chat_admissions(token, principal, expires_at)
         SELECT gen_random_uuid(), s.p, now() + interval '1 minute' * s.n
         FROM (VALUES ($1::text, 1), ($1::text, 2), ('parity-other', 3), ('parity-other', 4), ('parity-other', 5)) AS s(p, n)`,
        [principal],
      );
      await pool.current!.query(
        "INSERT INTO chat_admissions(token, principal, expires_at) VALUES (gen_random_uuid(), $1, now() - interval '1 second')",
        [principal],
      );
      await pool.current!.query(
        `INSERT INTO chat_request_budgets(bucket, window_start, requests) VALUES
           ('global', date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 7),
           ($1, date_trunc('hour', now()), 4)`,
        [principal],
      );

      const client = await pool.current!.connect();
      let admittedCount = 0;
      try {
        for (const hourlyLimit of [4, 5])
          for (const concurrency of [2, 3])
            for (const globalDailyLimit of [7, 8])
              for (const globalConcurrency of [5, 6]) {
                const limits = { principal, hourlyLimit, concurrency, globalDailyLimit, globalConcurrency };
                const token = crypto.randomUUID();
                await client.query("BEGIN");
                try {
                  const { rows } = await client.query(
                    `SELECT admitted, active, own, daily, hourly, db_now AS "dbNow",
                       hour_resets_at AS "hourResetsAt", day_resets_at AS "dayResetsAt",
                       own_slot_frees_at AS "ownSlotFreesAt", any_slot_frees_at AS "anySlotFreesAt"
                     FROM claim_chat_admission($1, $2, $3, $4, $5, $6)`,
                    [principal, token, hourlyLimit, concurrency, globalDailyLimit, globalConcurrency],
                  );
                  expect(rows).toHaveLength(1);
                  const { admitted, ...state } = rows[0];
                  // The state is read after pruning, before the claim.
                  expect(state).toMatchObject({ active: 5, own: 2, daily: 7, hourly: 4 });
                  expect(typeof state.dbNow).toBe("number");
                  expect(state.ownSlotFreesAt).toBeGreaterThan(state.dbNow);
                  expect(state.anySlotFreesAt).toBeLessThanOrEqual(state.ownSlotFreesAt);
                  expect(admitted, JSON.stringify(limits)).toBe(admissionRejection(state, limits) === null);
                  if (admitted) admittedCount++;
                  const { rows: claimed } = await client.query(
                    `SELECT (SELECT count(*)::integer FROM chat_admissions WHERE token = $1) AS slots,
                       (SELECT count(*)::integer FROM chat_admissions WHERE expires_at <= now()) AS expired,
                       (SELECT requests FROM chat_request_budgets WHERE bucket = $2 AND window_start = date_trunc('hour', now())) AS hourly,
                       (SELECT requests FROM chat_request_budgets
                        WHERE bucket = 'global' AND window_start = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS daily`,
                    [token, principal],
                  );
                  expect(claimed[0]).toEqual(
                    admitted
                      ? { slots: 1, expired: 0, hourly: 5, daily: 8 }
                      : { slots: 0, expired: 0, hourly: 4, daily: 7 },
                  );
                } finally {
                  await client.query("ROLLBACK");
                }
              }
      } finally {
        client.release();
      }
      // Only the grid's last corner is under every limit.
      expect(admittedCount).toBe(1);

      // Through the application, a refused claim reports the same quota a report reads, and a
      // granted one reports it including itself.
      const refused = await claimChatAdmission({ principal, hourlyLimit: 4, concurrency: 3, globalDailyLimit: 8, globalConcurrency: 6 });
      expect(refused).toMatchObject({ reason: "hourly", quota: { used: 4, concurrency: { inUse: 2 } } });
      const granted = await claimChatAdmission({ principal, hourlyLimit: 5, concurrency: 3, globalDailyLimit: 8, globalConcurrency: 6 });
      if (!("release" in granted)) throw new Error("expected admission");
      expect(granted.quota).toMatchObject({ used: 5, remaining: 0, concurrency: { inUse: 3 } });
      await granted.release();
      expect(
        (await pool.current!.query("SELECT count(*)::integer AS n FROM chat_admissions WHERE principal = $1", [principal])).rows[0].n,
      ).toBe(2);
      await pool.current!.query("TRUNCATE chat_admissions, chat_request_budgets");
    });

    it("stores each contract text's revision exactly as the source revision computes it", async () => {
      const userId = "revision-store-owner";
      const item = await createContractForUser({ userId, title: "Revision" });
      const row = async () =>
        (
          await pool.current!.query(
            `SELECT text_revision AS stored,
               'sha256:' || encode(digest(convert_to(coalesce(text_content, ''), 'UTF8'), 'sha256'), 'hex') AS computed
             FROM contracts WHERE id = $1`,
            [item.id],
          )
        ).rows[0] as { stored: string | null; computed: string };
      const served = async () =>
        (await getContractSourceForUser({ userId, contractId: item.id, offset: 0, revision: null }))!.revision;

      const text = "Café ☕ — naïve clause 😀 with ﬁ ligatures,\r\nand a second line.";
      expect(await saveContractUploadForUser(upload(userId, item.id, text))).toBe("saved");
      expect(await row()).toEqual({ stored: contractSourceRevision(text), computed: contractSourceRevision(text) });
      expect(await served()).toBe(contractSourceRevision(text));
      expect((await getContractTextForUser(userId, item.id))?.revision).toBe(contractSourceRevision(text));

      // Any writer keeps it current, and it cannot be written on its own.
      await pool.current!.query("UPDATE contracts SET text_content = $1 WHERE id = $2", ["Other text", item.id]);
      expect((await row()).stored).toBe(contractSourceRevision("Other text"));
      await pool.current!.query("UPDATE contracts SET text_revision = 'sha256:forged' WHERE id = $1", [item.id]);
      expect((await row()).stored).toBe(contractSourceRevision("Other text"));
      await pool.current!.query("UPDATE contracts SET text_content = '' WHERE id = $1", [item.id]);
      expect(await row()).toEqual({ stored: contractSourceRevision(""), computed: contractSourceRevision("") });

      // No text has no stored revision; readers still report the empty text's.
      await pool.current!.query("UPDATE contracts SET text_content = NULL WHERE id = $1", [item.id]);
      expect(await row()).toEqual({ stored: null, computed: contractSourceRevision("") });
      expect(await served()).toBe(contractSourceRevision(""));
      // A row the backfill left without a revision is read by hashing its text.
      await pool.current!.query("ALTER TABLE contracts DISABLE TRIGGER contracts_text_revision");
      try {
        await pool.current!.query("UPDATE contracts SET text_content = $1 WHERE id = $2", [text, item.id]);
      } finally {
        await pool.current!.query("ALTER TABLE contracts ENABLE TRIGGER contracts_text_revision");
      }
      expect((await row()).stored).toBeNull();
      expect(await served()).toBe(contractSourceRevision(text));
    });

    it("stores analysis coverage with the uploaded text, and recounts it only when it no longer matches", async () => {
      const userId = "coverage-store-owner";
      const item = await createContractForUser({ userId, title: "Coverage" });
      const clause = (n: number) => `${n}. Clause ${n} ${"😀".repeat(4_000)} terms.\n\n`;
      const long = Array.from({ length: 80 }, (_, i) => clause(i + 1)).join("");
      const segments = contractAnalysisSegments(long);
      const expected = {
        characterCount: Array.from(long).length,
        sectionCount: segments.length,
        analysedSectionCount: MAX_ANALYSED_SECTIONS,
        uncoveredFrom: segments[MAX_ANALYSED_SECTIONS]!.start,
      };
      const key = `v1:${CONTRACT_ANALYSIS_LIMIT}:${MAX_ANALYSED_SECTIONS}`;
      const stored = async () =>
        (await pool.current!.query("SELECT analysis_coverage_json AS coverage FROM contracts WHERE id = $1", [item.id]))
          .rows[0].coverage;
      const detail = async () => (await getContractByIdForUser(userId, item.id))?.analysisCoverage;

      expect(await saveContractUploadForUser(upload(userId, item.id, long))).toBe("saved");
      expect(await stored()).toEqual({ key, revision: contractSourceRevision(long), ...expected });
      expect(await detail()).toEqual(expected);

      // The detail reads the stored counts rather than the text.
      await pool.current!.query(
        "UPDATE contracts SET analysis_coverage_json = jsonb_set(analysis_coverage_json, '{sectionCount}', '999') WHERE id = $1",
        [item.id],
      );
      expect((await detail())?.sectionCount).toBe(999);

      // A row from before migration 028, or one counted under another segmentation, is counted
      // from its text, and the count is stored for the next read.
      for (const outdated of ["NULL", `jsonb_set(analysis_coverage_json, '{key}', '"v0:1:1"')`]) {
        await pool.current!.query(`UPDATE contracts SET analysis_coverage_json = ${outdated} WHERE id = $1`, [item.id]);
        expect(await detail(), outdated).toEqual(expected);
        expect(await stored(), outdated).toEqual({ key, revision: contractSourceRevision(long), ...expected });
      }

      // Coverage stored for other text is never shown: a raw rewrite of the text is counted afresh.
      const shorter = Array.from({ length: 30 }, (_, i) => clause(i + 1)).join("");
      await pool.current!.query("UPDATE contracts SET text_content = $1 WHERE id = $2", [shorter, item.id]);
      const shorterSegments = contractAnalysisSegments(shorter);
      expect(await detail()).toEqual({
        characterCount: Array.from(shorter).length,
        sectionCount: shorterSegments.length,
        analysedSectionCount: Math.min(shorterSegments.length, MAX_ANALYSED_SECTIONS),
        uncoveredFrom: shorterSegments[MAX_ANALYSED_SECTIONS]?.start ?? null,
      });
      expect((await stored()).revision).toBe(contractSourceRevision(shorter));

      // A short text needs no stored count, and a malformed one is ignored.
      await pool.current!.query(
        "UPDATE contracts SET text_content = 'Short.', analysis_coverage_json = jsonb_build_object('key', $2::text, 'revision', $3::text, 'characterCount', -1) WHERE id = $1",
        [item.id, key, contractSourceRevision("Short.")],
      );
      expect(await detail()).toEqual({ characterCount: 6, sectionCount: 1, analysedSectionCount: 1, uncoveredFrom: null });
      expect(await getContractByIdForUser("intruder", item.id)).toBeNull();
    });

    it("keeps each thread's stored focus equal to its earliest focused question, whatever writes its messages", async () => {
      const userId = "focus-column-owner";
      const first = await createContractForUser({ userId, title: "First" });
      const second = await createContractForUser({ userId, title: "Second" });
      const thread = await createChatThreadForUser({ userId, title: "Focus" });
      const other = await createChatThreadForUser({ userId, title: "Other" });
      const focus = async (threadId: string) =>
        (
          await pool.current!.query(
            `SELECT t.focus_contract_id AS stored, (
               SELECT m.metadata_json->>'focusContractId' FROM chat_messages m
               WHERE m.thread_id = t.id AND m.role = 'user' AND m.metadata_json->>'focusContractId' IS NOT NULL
               ORDER BY m.position ASC LIMIT 1
             ) AS rule
             FROM chat_threads t WHERE t.id = $1`,
            [threadId],
          )
        ).rows[0] as { stored: string | null; rule: string | null };
      const expectFocus = async (threadId: string, contractId: string | null) =>
        expect(await focus(threadId)).toEqual({ stored: contractId, rule: contractId });
      const messageId = async (content: string) =>
        (await pool.current!.query("SELECT id FROM chat_messages WHERE thread_id = $1 AND content = $2", [thread.id, content]))
          .rows[0].id as string;

      // An unfocused question, and an assistant message's focus, decide nothing.
      await appendChatMessagesToThread({
        userId,
        threadId: thread.id,
        messages: [
          { role: "user", content: "Unfocused" },
          { role: "assistant", content: "Reply one", metadata: { focusContractId: second.id } },
        ],
      });
      await expectFocus(thread.id, null);
      await appendChatMessagesToThread({
        userId,
        threadId: thread.id,
        messages: [
          { role: "user", content: "About the first", metadata: { focusContractId: first.id } },
          { role: "assistant", content: "Reply two" },
          { role: "user", content: "About the second", metadata: { focusContractId: second.id } },
          { role: "assistant", content: "Reply three" },
        ],
      });
      await expectFocus(thread.id, first.id);
      expect((await getChatThreadFocusForUser(userId, thread.id))?.contractId).toBe(first.id);
      expect((await listChatThreadsByUserId(userId, undefined, null, first.id)).data.map((row) => row.id)).toEqual([thread.id]);
      expect((await listChatThreadsByUserId(userId, undefined, null, second.id)).data).toEqual([]);

      // Moving the earliest focused question after the other hands the focus over.
      await pool.current!.query(
        "UPDATE chat_messages SET position = position + 100 WHERE id = $1",
        [await messageId("About the first")],
      );
      await expectFocus(thread.id, second.id);
      // Focusing an earlier question takes it back; clearing a focus releases it.
      await pool.current!.query(
        "UPDATE chat_messages SET metadata_json = coalesce(metadata_json, '{}') || jsonb_build_object('focusContractId', $2::text) WHERE id = $1",
        [await messageId("Unfocused"), first.id],
      );
      await expectFocus(thread.id, first.id);
      await pool.current!.query(
        "UPDATE chat_messages SET metadata_json = metadata_json - 'focusContractId' WHERE id = $1",
        [await messageId("Unfocused")],
      );
      await expectFocus(thread.id, second.id);
      // A question that stops being one, or moves to another thread, moves the focus with it.
      const aboutSecond = await messageId("About the second");
      await pool.current!.query("UPDATE chat_messages SET thread_id = $2 WHERE id = $1", [aboutSecond, other.id]);
      await expectFocus(thread.id, first.id);
      await expectFocus(other.id, second.id);
      await pool.current!.query("UPDATE chat_messages SET role = 'assistant' WHERE id = $1", [aboutSecond]);
      await expectFocus(other.id, null);
      // Deleting the focused question clears it, and deleting a focused thread still works.
      await pool.current!.query("DELETE FROM chat_messages WHERE id = $1", [await messageId("About the first")]);
      await expectFocus(thread.id, null);
      await pool.current!.query(
        "UPDATE chat_messages SET metadata_json = coalesce(metadata_json, '{}') || jsonb_build_object('focusContractId', $2::text) WHERE id = $1",
        [await messageId("Unfocused"), second.id],
      );
      await expectFocus(thread.id, second.id);
      expect(await deleteChatThreadForUser({ userId, threadId: thread.id })).toBe(true);
      expect(await getChatThreadByIdForUser(userId, thread.id)).toBeNull();
    });

    it("renames only the owner's thread, and only from the expected title when one is given", async () => {
      const userId = "title-update-owner";
      const thread = await createChatThreadForUser({ userId, title: "New chat" });
      const row = async () =>
        (await pool.current!.query("SELECT title, updated_at FROM chat_threads WHERE id = $1", [thread.id])).rows[0];
      const before = await row();

      expect(await updateChatThreadTitleForUser("intruder", thread.id, "Stolen")).toBe(false);
      expect(await updateChatThreadTitleForUser(userId, thread.id, "Generated", "Something else")).toBe(false);
      expect((await row()).title).toBe("New chat");
      expect(await updateChatThreadTitleForUser(userId, thread.id.toUpperCase(), "Generated", "New chat")).toBe(true);
      expect(await updateChatThreadTitleForUser(userId, thread.id, "Late title", "New chat")).toBe(false);
      expect(await row()).toEqual({ title: "Generated", updated_at: before.updated_at });
      expect(await updateChatThreadTitleForUser(userId, thread.id, "Renamed")).toBe(true);

      // A thread without messages reads as one, with its title.
      expect(await getChatThreadByIdForUser(userId, thread.id)).toMatchObject({
        id: thread.id,
        userId,
        title: "Renamed",
        messages: [],
        hasMore: false,
      });
      expect(await getChatThreadByIdForUser("intruder", thread.id)).toBeNull();
    });

    it("scrubs the replay of every contract a project deletion removes, and only those", async () => {
      const userId = "scoped-scrub-owner";
      const project = await createProjectForUser({ userId, title: "Scoped" });
      const a = await createContractForUser({ userId, title: "A", projectId: project.id });
      const b = await createContractForUser({ userId, title: "B", projectId: project.id });
      const kept = await createContractForUser({ userId, title: "Kept" });
      const readA = await saveTurn(userId, readContractTurn(a.id, "call-a"));
      const readB = await saveTurn(userId, readContractTurn(b.id.toUpperCase(), "call-b"));
      const keptTurn = readContractTurn(kept.id, "call-kept");
      const readKept = await saveTurn(userId, keptTurn);

      expect(await deleteProjectForUser({ userId: "intruder", projectId: project.id })).toEqual({ deleted: false });
      expect((await readA())?.agentMessages).toBeDefined();
      expect(await deleteProjectForUser({ userId, projectId: project.id })).toEqual({ deleted: true });

      for (const read of [readA, readB]) {
        const scrubbed = (await read())!;
        expect(scrubbed.content).toBe(STALE_CONTRACT_REPLY);
        expect(scrubbed.agentMessages).toBeUndefined();
        const { rows } = await pool.current!.query("SELECT metadata_json FROM chat_messages WHERE id = $1", [scrubbed.id]);
        expect(rows[0].metadata_json).toMatchObject({ contractEvidenceInvalid: true });
        expect(JSON.stringify(rows[0].metadata_json)).not.toContain("Secret clause text");
      }
      expect((await readKept())?.agentMessages).toEqual(keptTurn.slice(0, 2));
      expect(await getContractByIdForUser(userId, a.id)).toBeNull();
      expect(await getContractByIdForUser(userId, kept.id)).not.toBeNull();

      // A project with no contracts is deleted without touching any chat.
      const empty = await createProjectForUser({ userId, title: "Empty" });
      expect(await deleteProjectForUser({ userId, projectId: empty.id.toUpperCase() })).toEqual({ deleted: true });
      expect(await deleteProjectForUser({ userId, projectId: empty.id })).toEqual({ deleted: false });
      expect((await readKept())?.agentMessages).toEqual(keptTurn.slice(0, 2));
    });

    it("reads a contract's latest analysis with its result in one owner-scoped query, newest id first on a tie", async () => {
      const userId = "latest-result-owner";
      const project = await createProjectForUser({ userId, title: "Latest" });
      const item = await createContractForUser({ userId, title: "Latest", projectId: project.id });
      expect(await getContractWithLatestAnalysisResultForUser(userId, item.id)).toMatchObject({
        id: item.id,
        latestAnalysis: null,
      });
      // PostgreSQL orders uuids as their lowercase text sorts.
      const [low, high] = [crypto.randomUUID(), crypto.randomUUID()].sort();
      await pool.current!.query(
        `INSERT INTO analyses(id, contract_id, result_json, risk_badge, created_at) VALUES
           ($1, $3, '{"n":1}', 'LOW', '2026-11-01T00:00:00Z'),
           ($2, $3, '{"n":2}', 'HIGH', '2026-11-01T00:00:00Z'),
           (gen_random_uuid(), $3, '{"n":0}', 'MEDIUM', '2026-10-01T00:00:00Z')`,
        [low, high, item.id],
      );

      const latest = await getContractWithLatestAnalysisResultForUser(userId, item.id);
      expect(latest?.latestAnalysis).toEqual({
        id: high,
        createdAt: new Date("2026-11-01T00:00:00Z"),
        resultJson: { n: 2 },
      });
      expect((await getContractWithLatestAnalysisForUser(userId, item.id))?.latestAnalysis).toEqual({ id: high });
      expect((await getProjectByIdForUser(userId, project.id))?.contracts).toEqual([
        expect.objectContaining({ id: item.id, analyses: [{ id: high, riskBadge: "HIGH" }] }),
      ]);
      expect(await getContractWithLatestAnalysisResultForUser("intruder", item.id)).toBeNull();
      expect(await getProjectByIdForUser("intruder", project.id)).toBeNull();
    });

    it("counts lists in the page query and still reports the total past the last page", async () => {
      const userId = "paging-total-owner";
      for (const title of ["Paged 1", "Paged 2"]) await createProjectForUser({ userId, title });
      for (const title of ["Paged 1", "Paged 2", "Paged 3"]) await createContractForUser({ userId, title });
      for (const title of ["Paged 1", "Paged 2", "Paged 3"]) await createChatThreadForUser({ userId, title });

      const pages = [
        [(offset: number, search: string | null) => listContractsByUserId(userId, { limit: 2, offset }, false, search), 3],
        [(offset: number, search: string | null) => listProjectsByUserId(userId, { limit: 2, offset }, search), 2],
        [(offset: number, search: string | null) => listChatThreadsByUserId(userId, { limit: 2, offset }, search), 3],
      ] as const;
      for (const [list, total] of pages) {
        const first = await list(0, null);
        expect(first).toMatchObject({ total, limit: 2, offset: 0 });
        expect(first.data).toHaveLength(2);
        for (const row of first.data) expect(row).not.toHaveProperty("totalCount");
        expect(await list(2, null)).toMatchObject({ total, offset: 2, data: expect.any(Array) });
        expect((await list(2, null)).data).toHaveLength(total - 2);
        expect(await list(10, null)).toMatchObject({ total, offset: 10, data: [] });
        expect(await list(0, "Paged 2")).toMatchObject({ total: 1 });
        expect(await list(0, "No such title")).toMatchObject({ total: 0, data: [] });
        expect(await list(5, "No such title")).toMatchObject({ total: 0, data: [] });
      }
    });

    it("lists a contract's decisions in one read: none for an undecided contract, null for another owner's", async () => {
      const item = await contract();
      expect(await listClarifyDecisionsForUser("owner", item.id)).toEqual([]);
      expect(await listClarifyDecisionsForUser("intruder", item.id)).toBeNull();
      expect(await listClarifyDecisionsForUser("owner", crypto.randomUUID())).toBeNull();
    });

    it("serves a saved turn, a contract's chats and its latest analysis from the new indexes", async () => {
      const client = await pool.current!.connect();
      const plan = async (text: string, values: unknown[]) =>
        JSON.stringify((await client.query(`EXPLAIN (FORMAT JSON) ${text}`, values)).rows[0]["QUERY PLAN"]);
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL enable_seqscan = off");
        const id = crypto.randomUUID();
        expect(
          await plan(
            "SELECT u.id FROM chat_messages u WHERE u.thread_id = $1 AND u.role = 'user' AND u.metadata_json->>'turnId' = $2",
            [id, "turn"],
          ),
        ).toContain("chat_messages_thread_turn_id_idx");
        expect(
          await plan(
            "SELECT id FROM chat_threads WHERE user_id = $1 AND focus_contract_id = $2 ORDER BY updated_at DESC LIMIT 20",
            ["owner", id],
          ),
        ).toContain("chat_threads_user_focus_updated_idx");
        const latest = await plan(
          "SELECT a.id FROM analyses a WHERE a.contract_id = $1 ORDER BY a.created_at DESC, a.id DESC LIMIT 1",
          [id],
        );
        expect(latest).toContain("analyses_contract_created_id_idx");
        expect(latest).not.toContain('"Sort"');
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
      expect(
        (await pool.current!.query("SELECT 1 FROM pg_indexes WHERE indexname = 'analyses_contract_id_created_at_idx'")).rowCount,
      ).toBe(0);
    });
  });
});
