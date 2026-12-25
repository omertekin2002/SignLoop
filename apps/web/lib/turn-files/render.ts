import { randomUUID } from "node:crypto";
import { sql } from "@vercel/postgres";
import { admissionLimits } from "@/lib/inference-policy";
import { runTransaction } from "@/lib/chat-runs/store";
import { cellIdOf, GUEST, initLineSchema, RECEIPT_MAX_BYTES, receiptDigest, stageLineSchema } from "@/lib/python-workspace/guest-protocol";
import { imageProblems, workspaceImage } from "@/lib/python-workspace/image";
import { addUsage, lockWorkspaceAdmission, machineTime, monthlyLevel, monthlyUsage } from "@/lib/python-workspace/ledger";
import { WORKSPACE } from "@/lib/python-workspace/limits";
import { lastLine, MachineError, removeWorkspaceMachine, workspaceMachines, type WorkspaceMachine } from "@/lib/python-workspace/machine";
import { parseReceipt } from "@/lib/python-workspace/receipt";
import { readImage } from "@/lib/python-workspace/png";
import { digestOf } from "@/lib/python-workspace/store";
import { PREVIEWS } from "./limits";

// Draws the pages of one PDF on a machine that exists only for it: the workspace's image, without a
// network, a chat's files or any code a model wrote. What comes back are pictures, checked like any
// other. The machine is removed at once, and its clean-up intent is saved before it is asked for.

const NAME = "uploads/preview.pdf";
export const RENDER_CODE = `# SignLoop preview: pdf
import pypdfium2 as pdfium
from pathlib import Path
out = Path("/work/pages")
out.mkdir()
pdf = pdfium.PdfDocument("/work/${NAME}")
for n in range(min(len(pdf), ${PREVIEWS.pages})):
    page = pdf[n]
    scale = min(3.0, ${PREVIEWS.pagePixels} / max(1.0, *page.get_size()))
    image = page.render(scale=scale).to_pil().convert("RGB")
    target = out / f"{n + 1}.jpg"
    while True:
        for quality in (85, 60, 35):
            image.save(target, quality=quality)
            if target.stat().st_size <= ${PREVIEWS.pageBytes}:
                break
        if target.stat().st_size <= ${PREVIEWS.pageBytes} or min(image.size) < 64:
            break
        image = image.reduce(2)
    page.close()
`;

export type Drawn = { total: number; pages: Buffer[] };
export type RenderRefusal = "resting" | "busy" | "daily" | "failed";

const MAX_AT_ONCE = 2;
const TIME_MS = WORKSPACE.setupMs + PREVIEWS.renderSeconds * 1000 + WORKSPACE.finishMs;
const RESERVED = { ...machineTime(WORKSPACE.idleMs), vm_cpu_ms: PREVIEWS.renderSeconds * 1000 * WORKSPACE.vcpus };

/** Reserves one machine under the same monthly allowances as the workspace. */
async function admit(name: string, owner: { userId: string; threadId: string }): Promise<RenderRefusal | null> {
  class Refused extends Error {
    constructor(readonly reason: RenderRefusal) {
      super("Preview refused");
    }
  }
  try {
    await runTransaction(async (db) => {
      await db.query(
        `INSERT INTO chat_sandbox_cleanup(name,thread_id,due_at) VALUES ($1,$2,clock_timestamp()+$3::integer*interval '1 millisecond')`,
        [name, owner.threadId, TIME_MS + WORKSPACE.cleanupSlackMs],
      );
      await lockWorkspaceAdmission(db);
      if (monthlyLevel(await monthlyUsage(db)) === "spent") throw new Refused("resting");
      // A session's machine names its generation; one of these has none.
      const { rows } = await db.query<{ n: number }>(
        "SELECT count(*)::integer AS n FROM chat_sandbox_cleanup WHERE name LIKE 'sl-w-%' AND session_generation IS NULL AND due_at>clock_timestamp()",
      );
      if (rows[0]!.n > MAX_AT_ONCE) throw new Refused("busy");
      const { rowCount } = await db.query(
        `INSERT INTO chat_request_budgets AS b (bucket,window_start,requests)
         VALUES ($1, date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 1)
         ON CONFLICT (bucket,window_start) DO UPDATE SET requests=b.requests+1 WHERE b.requests<$2::integer`,
        [`previews:${admissionLimits(owner.userId).principal}`, PREVIEWS.rendersPerOwnerDay],
      );
      if (!rowCount) throw new Refused("daily");
      await addUsage(db, { ...RESERVED, vm_creations: 1 });
    });
    return null;
  } catch (error) {
    if (error instanceof Refused) return error.reason;
    // The chat was deleted meanwhile, and nothing was started.
    if ((error as { code?: string }).code === "23503") return "failed";
    throw error;
  }
}

/** All the pages it should have, or none: a part is never taken for the whole. `onUsed` is told the
 * processor time the supervisor measured, also when nothing came of it. */
async function draw(machine: WorkspaceMachine, pdf: Buffer, expected: number, onUsed: (cpuMs: number) => void, signal: AbortSignal): Promise<Buffer[]> {
  const image = workspaceImage();
  const run = async (command: string, args: string[] = [], timeoutMs: number = WORKSPACE.setupMs) =>
    machine.run(command, args, { timeoutMs, signal });
  const init = initLineSchema.safeParse(lastLine((await run(GUEST.init)).tail));
  // The file goes in only after the machine has proved itself.
  if (!init.success || !init.data.ok || imageProblems(image, init.data.attestation).length) throw new MachineError("policy");
  const staged = `${GUEST.inbox}/f0`;
  const cellId = cellIdOf(1);
  await machine.writeFiles(
    [
      { path: staged, content: pdf },
      {
        path: `${GUEST.inbox}/stage.json`,
        content: Buffer.from(JSON.stringify({ files: [{ path: NAME, staged, sha256: digestOf(pdf), readOnly: true }], remove: [], resend: [] })),
      },
      { path: `${GUEST.inbox}/${cellId}.py`, content: Buffer.from(RENDER_CODE) },
    ],
    signal,
  );
  const stage = stageLineSchema.safeParse(lastLine((await run(GUEST.stage)).tail));
  if (!stage.success || !stage.data.ok) throw new MachineError("failed");
  const wallMs = PREVIEWS.renderSeconds * 1000;
  const { tail } = await run(GUEST.cell, [cellId, String(wallMs)], wallMs + WORKSPACE.finishMs);
  const data = await machine.readFile(`${GUEST.receipts}/${cellId}.json`, RECEIPT_MAX_BYTES, signal);
  const receipt = data && digestOf(data) === receiptDigest(tail) ? parseReceipt(data, cellId) : null;
  if (!receipt) throw new MachineError("failed");
  onUsed(receipt.observed.cpuMs);
  if (receipt.observed.outcome !== "exited" || receipt.observed.kernelReplaced || receipt.reported.status !== "ok") throw new MachineError("failed");
  const pages: Buffer[] = [];
  for (let n = 1; n <= expected; n += 1) {
    const file = receipt.observed.files.find(({ path }) => path === `pages/${n}.jpg` || path === `pages/${n}.png`);
    if (!file || file.size > PREVIEWS.pageBytes) throw new MachineError("failed");
    const page = await machine.readFile(file.outbox, file.size, signal);
    // The PDF may have broken its reader, so nothing it left is taken on trust.
    if (!page || digestOf(page) !== file.sha256 || !readImage(page, PREVIEWS.pagePixels + 1)) throw new MachineError("failed");
    pages.push(page);
  }
  return pages;
}

async function pagesOf(pdf: Buffer): Promise<number> {
  const { PDFDocument } = await import("pdf-lib");
  try {
    return (await PDFDocument.load(pdf, { updateMetadata: false })).getPageCount();
  } catch {
    return 0;
  }
}

export async function drawPdf(
  owner: { userId: string; threadId: string },
  pdf: Buffer,
  outer: AbortSignal,
): Promise<Drawn | { refused: RenderRefusal }> {
  // Counted here: what the machine says of a file that may have broken its reader proves nothing.
  const total = await pagesOf(pdf);
  if (!total) return { refused: "failed" };
  const name = `sl-w-${randomUUID()}`;
  const refused = await admit(name, owner);
  if (refused) return { refused };
  const startedAt = Date.now();
  const signal = AbortSignal.any([outer, AbortSignal.timeout(TIME_MS)]);
  let cpuMs: number = RESERVED.vm_cpu_ms;
  try {
    const provider = await workspaceMachines();
    const pages = await draw(await provider.create(name, signal), pdf, Math.min(total, PREVIEWS.pages), (used) => (cpuMs = used), signal);
    return { pages, total };
  } catch (error) {
    console.error("PDF preview failed", { name: error instanceof MachineError ? error.kind : error instanceof Error ? error.name : "unknown" });
    return { refused: error instanceof MachineError && error.kind === "busy" ? "busy" : "failed" };
  } finally {
    // An early "not found" may be a machine still being created, so then its intent stays for the sweep.
    if (await removeWorkspaceMachine(name, false).catch(() => false))
      await runTransaction(async (db) => {
        // Whoever removes the intent settles what was reserved. After a sweep it stays spent.
        const { rowCount } = await db.query("DELETE FROM chat_sandbox_cleanup WHERE name=$1", [name]);
        if (!rowCount) return;
        const used = machineTime(Math.min(WORKSPACE.idleMs, Date.now() - startedAt)).vm_mb_seconds!;
        await addUsage(db, { vm_mb_seconds: used - RESERVED.vm_mb_seconds!, vm_cpu_ms: cpuMs - RESERVED.vm_cpu_ms });
      }).catch(() => console.error("PDF preview: its machine time was not settled"));
    else
      await sql
        .query("UPDATE chat_sandbox_cleanup SET due_at=clock_timestamp() WHERE name=$1", [name])
        .catch(() => console.error("PDF preview: its clean-up was not brought forward"));
  }
}
