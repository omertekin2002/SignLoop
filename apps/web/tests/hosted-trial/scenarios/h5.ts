/**
 * H5, private Blob, files, export and deletion (WP6 §5 H5; profile `s`; A then D): the staged
 * notes' URL is the private store's under `<prefix>/chat-workspace/` (F7) with matching size and
 * digest, `head` works with the token and an unauthenticated GET does not; the edited TXT is
 * byte-exact for A and 404 for B; A's export holds both versions; thread deletion and D's account
 * deletion leave no object, no WorkOS user and no row referencing D.
 */
import { createHash } from "node:crypto";
import { chatWorkspaceUrlOk } from "@/evals/hosted/guards";
import { gradeEdit } from "@/evals/hosted/grade";
import { EDIT_REQUEST } from "@/evals/hosted/specs";
import { unzip } from "@/lib/test-unzip";
import type { RunRecord } from "@/evals/hosted/metrics";
import { savePlan } from "../config";
import type { Options, TrialContext } from "../context";
import { workosUserStatus } from "../owners";
import { delivered, follow, gradeSpec, record, requestFor, startTask, uploadNotes } from "../task";

type Sent = Awaited<ReturnType<typeof delivered>>;

/**
 * H5's edit, graded (§4.4 `gradeEdit`): the delivered TXT must be the original notes with one
 * heading changed. No TXT is a `file.missing` defect; a mismatch is `edit.mismatch`.
 */
export function editGrade(original: string, sent: Pick<Sent, "files">): NonNullable<RunRecord["grade"]> {
  const txt = sent.files.find((f) => /\.txt$/i.test(f.name));
  const defects = txt
    ? gradeEdit(original, txt.text).defects
    : [{ code: "file.missing" as const, page: null, detail: "No edited TXT was delivered." }];
  return { defects: defects.map((d) => ({ ...d, detail: d.detail.slice(0, 500), adjudication: null })), inaccessible: null };
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Every stored URL of a thread passes F7's host and path check. */
async function storedUrls(ctx: TrialContext, threadId: string, checks: string[]): Promise<string[]> {
  const objects = await (await ctx.db()).fileObjects(threadId);
  const urls = objects.map((o) => o.storageKey);
  for (const url of urls) if (!chatWorkspaceUrlOk(url, ctx.plan.prefix)) checks.push("blob.url");
  return urls.filter((url) => chatWorkspaceUrlOk(url, ctx.plan.prefix));
}

async function ownerA(ctx: TrialContext) {
  const checks: string[] = [];
  const client = ctx.client("s", "A");
  const blob = ctx.blob();
  const threadId = await client.createThread("Trial edit");
  const upload = await uploadNotes(ctx, client, threadId, 24, `${ctx.plan.trialId}:h5`);
  // 1. The staged object.
  const objects = await (await ctx.db()).fileObjects(threadId);
  const staged = objects[0];
  if (!staged || !chatWorkspaceUrlOk(staged.storageKey, ctx.plan.prefix)) checks.push("blob.url");
  else {
    if (staged.sizeBytes !== upload.bytes.length || staged.digest !== sha256(upload.bytes)) checks.push("blob.digest");
    if (!(await blob.head(staged.storageKey))) checks.push("blob.head");
    const anonymous = await blob.anonymousStatus(staged.storageKey);
    if (anonymous >= 200 && anonymous < 300) checks.push("blob.public");
  }
  // 2. The edit, exact for A and 404 for B.
  const handle = await startTask(ctx, {
    scenario: "H5",
    profile: "s",
    owner: "A",
    text: EDIT_REQUEST,
    budget: 30,
    threadId,
    fileIds: [upload.fileId],
    exclusive: true,
  });
  await follow(ctx, handle);
  let editedDigest: string | null = null;
  // The published TXT (downloaded through the thread); a failed download fails the grade below.
  let sent: Sent | null = null;
  let sentError: unknown = null;
  try {
    sent = await delivered(handle);
  } catch (error) {
    sentError = error;
    checks.push("edit.download");
  }
  const txt = sent?.files.find((f) => /\.txt$/i.test(f.name));
  if (sent && !txt) checks.push("edit.file");
  if (sent && txt) {
    editedDigest = sha256(sent.bytes.get(txt.name)!);
    const published = sent.published.find((f) => f.name === txt.name);
    const asB = published ? await ctx.client("s", "B").download(threadId, published.id) : null;
    if (asB && asB.status !== 404) checks.push(`edit.other-owner:${asB.status}`);
  }
  // 3. A's export holds both versions.
  const exported = await client.exportZip();
  const digests = new Set([...(await unzip(exported.bytes)).values()].map((b) => sha256(b)));
  if (!digests.has(sha256(upload.bytes)) || (editedDigest && !digests.has(editedDigest))) checks.push("export.versions");
  // 4. Thread deletion, then the storage outbox flush: both objects are gone.
  const urls = await storedUrls(ctx, threadId, checks);
  await record(ctx, handle, {
    grade: async () => {
      if (!sent) throw sentError instanceof Error ? sentError : new Error("The edited file could not be downloaded");
      return editGrade(upload.notes.text, sent);
    },
    checks,
  });
  const deleted = await client.deleteThread(threadId);
  if (deleted.status >= 300) checks.push("thread.delete");
  const flushed = await ctx.cron("s");
  if (flushed.status !== 200) checks.push(`cron:${flushed.status}`);
  for (const url of urls) if (await blob.head(url)) checks.push("blob.left");
  // The run's record was saved before its thread was deleted; the deletion checks go here.
  ctx.saveSamples("h5", [{ at: new Date().toISOString(), owner: "A", runId: handle.runId, checks }]);
  ctx.say(`H5 (A): ${checks.length ? checks.join(", ") : "all checks hold"}.`);
  return checks;
}

async function ownerD(ctx: TrialContext) {
  const checks: string[] = [];
  const client = ctx.client("s", "D");
  const threadId = await client.createThread("Trial deletion");
  await uploadNotes(ctx, client, threadId, 24, `${ctx.plan.trialId}:h5d`);
  const request = requestFor(ctx, "spec");
  const handle = await startTask(ctx, { scenario: "H5", profile: "s", owner: "D", text: request.text, budget: 30, threadId, listed: request.listed, exclusive: true });
  await follow(ctx, handle);
  const urls = await storedUrls(ctx, threadId, checks);
  await record(ctx, handle, { grade: () => gradeSpec(ctx, handle, { unknownPermitted: true }), checks: [...checks] });
  const removed = await client.deleteAccount();
  if (removed.status >= 300) checks.push(`account.delete:${removed.status}`);
  const flushed = await ctx.cron("s");
  if (flushed.status !== 200) checks.push(`cron:${flushed.status}`);
  for (const url of urls) if (await ctx.blob().head(url)) checks.push("blob.left");
  const workosId = ctx.plan.owners.D.workosId;
  if (workosId && (await workosUserStatus(ctx.secrets, workosId)) !== 404) checks.push("workos.user");
  const residue = await (await ctx.db()).ownerResidue(ctx.plan.owners.D.userId!);
  if (residue !== 0) checks.push(`rows:${residue}`);
  ctx.log("h5.deleted", { owner: "D", checks: checks.length });
  ctx.saveSamples("h5", [{ at: new Date().toISOString(), owner: "D", runId: handle.runId, checks }]);
  savePlan(ctx.state);
  ctx.say(`H5 (D): ${checks.length ? checks.join(", ") : "all checks hold"}.`);
  return checks;
}

export async function run(ctx: TrialContext, _options: Options) {
  const failed = [...(await ownerA(ctx)), ...(await ownerD(ctx))];
  if (failed.length) process.exitCode = 2;
}
