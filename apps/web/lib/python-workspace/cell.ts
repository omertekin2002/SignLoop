import { sql, type VercelPoolClient } from "@vercel/postgres";
import type { CellDisplay, CellEvent, CellFile, CellStatus, TurnCell } from "@/lib/chat-cells";
import { canonicalDigest, runTransaction } from "@/lib/chat-runs/store";
import { lockHeldTurn } from "@/lib/chat-turns/lease";
import { EVENT_FLUSH_MS } from "@/lib/chat-turns/limits";
import { lockTurn } from "@/lib/chat-turns/store";
import { TurnError, TurnFencedError, type TurnLease } from "@/lib/chat-turns/types";
import { findContracts, linkContracts, recordContracts, type WorkspaceContract } from "./contracts";
import {
  currentFiles,
  insertFiles,
  linkUploads,
  newFileId,
  readWorkspaceFile,
  releaseSpace,
  removeFiles,
  reserveSpace,
  type NewFile,
  type WorkspaceFile,
} from "./files";
import {
  cellIdOf,
  GUEST,
  GUEST_LIMITS,
  initLineSchema,
  RECEIPT_MAX_BYTES,
  receiptDigest,
  stageLineSchema,
  type Receipt,
  type StageRequest,
} from "./guest-protocol";
import { imageProblems, workspaceImage, type WorkspaceImage } from "./image";
import { askToStop } from "./interrupt";
import { restingText, takeDailyCell, type WorkspaceRefusal } from "./ledger";
import { CELLS, FILES, WORKSPACE } from "./limits";
import { lastLine, MachineError, workspaceMachines, type MachineProvider, type WorkspaceMachine } from "./machine";
import { isTextType, mediaTypeOf } from "./media";
import { originOfWritten } from "./paths";
import { readImage } from "./png";
import {
  clean,
  countLines,
  errorOf,
  modelResult,
  parseReceipt,
  privateTexts,
  statusOf,
  type CellResult,
  type FinishedCell,
  type StoredDisplay,
} from "./receipt";
import {
  advanceSession,
  launchSession,
  liveSession,
  lockSession,
  releaseSession,
  requireWorkspaceWorker,
  retireSession,
  takeSession,
  type SessionLease,
  type SessionRow,
} from "./session";
import { digestOf, workspaceStore } from "./store";

// Runs one cell of a turn in the chat's workspace, once. The cell is journaled before anything runs,
// under the turn, the step and its place in it, so a host that takes over after a loss finds it:
// finished and saved, finished but not yet saved, or uncertain. An uncertain cell is never run again,
// and its machine is given up, because nobody can say what it did.

export type CellRequest = {
  code: string;
  description?: string;
  timeoutSeconds: number;
  attach: string[];
  restart: boolean;
};
export type CellContext = {
  lease: TurnLease;
  callId: string;
  /** Counted from 1 within the turn. */
  step: number;
  signal: AbortSignal;
  deadlineAt: number;
  /** Private material has reached this turn, so the code may quote it. */
  isPrivate: boolean;
  /** Cells this step has already been given, on this host. */
  claimed: Set<string>;
  /** For a call that was put off: how many calls with the same code came before it in its step. */
  occurrence?: number;
  /** Told of every contract the workspace may hold, once the turn's run names it and before any code
   * runs. The turn's next checkpoint must name it too. */
  onContracts?: (contracts: readonly WorkspaceContract[]) => void;
  emit: (event: CellEvent) => void;
};
export type CellAnswer = {
  result: CellResult | { error: string };
  /** What later outside requests must not repeat, and names to protect as a whole. */
  privacy: { private: boolean; texts: string[]; phrases: string[] };
  contracts: { id: string; revision: string }[];
};

type CellRow = {
  id: string;
  seq: number;
  status: CellStatus;
  sessionId: string | null;
  digest: string;
};

const refusal = (error: string): CellAnswer => ({
  result: { error },
  privacy: { private: false, texts: [], phrases: [] },
  contracts: [],
});
export const UNAVAILABLE = "Python isn't available right now. Go on without it, and say so if the user asked for something that needs it.";
const REFUSALS: Record<WorkspaceRefusal, () => string> = {
  resting: () => `${restingText()} Go on without it.`,
  too_many: () => "Other chats of this user hold all the workspaces they may have. Python can run here once one has been idle for five minutes.",
  busy: () => "Every Python workspace is in use now. Go on without it, or try again later in this reply.",
  daily: () => "Today's limit of new Python workspaces is used up. Go on without it.",
};
const OWNER_REFUSALS: Record<WorkspaceRefusal, () => string> = {
  resting: () => restingText(),
  too_many: () => "Python is in use in your other chats.",
  busy: () => "Every Python workspace is in use now.",
  daily: () => "Today's limit of Python workspaces is used up.",
};

export const cellUrl = (threadId: string, id: string) => `/api/chat/threads/${threadId}/cells/${id}`;
export const fileUrl = (threadId: string, id: string) => `/api/chat/threads/${threadId}/workspace/${id}`;

/** Names only what may be logged. */
const report = (what: string, error: unknown) =>
  console.error("Python workspace", {
    what,
    name: error instanceof MachineError ? error.kind : error instanceof Error ? error.name : "unknown",
  });

type Journal =
  | { kind: "new"; cell: CellRow; earlier: boolean }
  | { kind: "again"; cell: CellRow; contracts: WorkspaceContract[] }
  | { kind: "refused"; error: string };

/** What makes two calls the same cell. */
export const cellDigest = ({ code, attach, restart }: Pick<CellRequest, "code" | "attach" | "restart">) =>
  canonicalDigest([code, [...attach].sort(), restart]);

/** Writes the cell down, or finds what this same call did before its last host was lost. */
async function journal(request: CellRequest, context: CellContext): Promise<Journal> {
  const { lease, step, claimed, occurrence } = context;
  const callId = context.callId.slice(0, 200);
  const digest = cellDigest(request);
  return runTransaction<Journal>(async (db) => {
    const run = await lockHeldTurn(db, lease);
    const { rows } = await db.query<CellRow & { callId: string; step: number; index: number; seconds: number; error: string | null }>(
      `SELECT id, seq, tool_call_id AS "callId", status, session_id AS "sessionId", input_digest AS digest, logical_step AS step,
         cell_index AS index, coalesce(elapsed_ms,0)/1000.0::float8 AS seconds, error_json->>'line' AS error
       FROM chat_python_cells WHERE thread_id=$1 AND turn_id=$2 ORDER BY seq`,
      [run.threadId, run.turnId],
    );
    const equal = rows.filter((row) => row.step === step && row.digest === digest);
    const free = equal.filter((row) => !claimed.has(row.id));
    // This very call, if an earlier host began it. A step that was made again has new call ids, so
    // then the next cell with this code. A call that was put off knows which of them it is: the ones
    // before it may have run on another host. One saved by an earlier build does not say.
    const place = occurrence === undefined ? free[0] : equal[occurrence];
    const same = free.find((row) => row.callId === callId) ?? (place && free.includes(place) ? place : undefined);
    if (same) {
      claimed.add(same.id);
      return { kind: "again", cell: same, contracts: await recordContracts(db, run) };
    }
    if (rows.length >= CELLS.perTurn)
      return { kind: "refused", error: `This reply has run its ${CELLS.perTurn} Python cells. Answer with what you have.` };
    if (rows.reduce((total, row) => total + Number(row.seconds), 0) + request.timeoutSeconds > CELLS.turnSeconds)
      return { kind: "refused", error: "This reply has used its Python time. Answer with what you have." };
    const last = rows.slice(-CELLS.sameFailure);
    if (
      last.length === CELLS.sameFailure &&
      last.every((row) => row.digest === digest && row.error && row.error === last[0]!.error)
    )
      return { kind: "refused", error: "This exact code has failed the same way several times. Change the approach." };
    const inserted = await db.query<CellRow>(
      `WITH next AS (UPDATE chat_threads SET python_cell_seq=python_cell_seq+1 WHERE id=$1 RETURNING python_cell_seq AS seq)
       INSERT INTO chat_python_cells(thread_id,run_id,turn_id,tool_call_id,logical_step,cell_index,input_digest,base_revision,seq,code,description,status,elapsed_ms)
       SELECT $1,$2,$3,left($4,200),$5,$6,$7,(SELECT count(*) FROM chat_workspace_files WHERE thread_id=$1)::integer,
         next.seq,$8,$9,'pending',$10::integer*1000 FROM next
       RETURNING id, seq, status, session_id AS "sessionId", input_digest AS digest`,
      [
        run.threadId,
        run.id,
        run.turnId,
        callId,
        step,
        rows.filter((row) => row.step === step).length,
        digest,
        request.code,
        request.description ?? null,
        // Counted in full until its receipt says how long it really took.
        request.timeoutSeconds,
      ],
    );
    await requireWorkspaceWorker(db, run);
    if (!(await takeDailyCell(db, run.userId))) throw new DailyLimit();
    const cell = inserted.rows[0]!;
    claimed.add(cell.id);
    return {
      kind: "new",
      cell,
      // The cells before a call that was put off are its own step's, and it has their results.
      earlier: occurrence === undefined && rows.some((row) => row.step === step && !claimed.has(row.id)),
    };
  }).catch((error: unknown): Journal => {
    if (error instanceof DailyLimit)
      return { kind: "refused", error: "Today's limit of Python cells is used up. Go on without it." };
    throw error;
  });
}
class DailyLimit extends Error {}

/** Ends a cell that never began, unless another host has the turn now. One that has begun ends only
 * with its receipt or with its session, under the session's lease. */
const endCell = ({ id: runId, generation }: TurnLease, id: string, status: "refused" | "unavailable" | "unknown" | "interrupted") =>
  sql.query(
    `UPDATE chat_python_cells SET status=$2,elapsed_ms=0,finished_at=clock_timestamp()
     WHERE id=$1 AND status='pending' AND NOT EXISTS (
       SELECT 1 FROM chat_runs WHERE id=$3 AND completed_at IS NULL AND lease_generation<>$4)`,
    [id, status, runId, generation],
  );

// ---------------------------------------------------------------------------------------------
// The machine

type Blocked = { blocked: string; owner: string };

/** Creates, checks and starts a new machine. Owner files go in only after it has proved itself. */
async function start(
  context: CellContext,
  provider: MachineProvider,
  image: WorkspaceImage,
): Promise<{ machine: WorkspaceMachine } | Blocked> {
  const { lease, emit } = context;
  const launch = await launchSession(lease, image);
  if (launch.kind === "refused")
    return { blocked: REFUSALS[launch.reason](), owner: OWNER_REFUSALS[launch.reason]() };
  const { session } = launch;
  emit({ type: "workspace", state: "starting" });
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(WORKSPACE.setupMs)]);
  try {
    const machine = await provider.create(session.name, signal);
    if (!(await advanceSession(session, "creating", "attesting"))) throw new MachineError("failed");
    const { tail } = await machine.run(GUEST.init, [], { timeoutMs: WORKSPACE.setupMs, signal });
    const init = initLineSchema.safeParse(lastLine(tail));
    const problems = !init.success ? ["answer"] : init.data.ok ? imageProblems(image, init.data.attestation) : ["start"];
    if (problems.length) {
      console.error("sandbox_attestation_failed", { image: image.ref.slice(-12), problems });
      throw new MachineError("policy");
    }
    if (!(await advanceSession(session, "attesting", "ready"))) throw new MachineError("failed");
    if (launch.level === "low") {
      console.warn("sandbox_monthly_allowance_low");
      emit({ type: "workspace", state: "ready", reason: "Python's time for this month is almost used up." });
    } else emit({ type: "workspace", state: "ready" });
    return { machine };
  } catch (error) {
    // Creation may still be under way, so a missing machine proves nothing yet.
    await retireSession(session, "launch_failed", session.generation);
    context.signal.throwIfAborted();
    report("launch", error);
    const busy = error instanceof MachineError && error.kind === "busy";
    return busy
      ? { blocked: REFUSALS.busy(), owner: OWNER_REFUSALS.busy() }
      : { blocked: UNAVAILABLE, owner: "Python could not be started." };
  }
}

const BUSY_WAIT_MS = 12_000;

/** The chat's live machine if this cell can use it, or null after ending one it cannot. */
async function reuse(
  request: CellRequest,
  context: CellContext,
  provider: MachineProvider,
  image: WorkspaceImage,
): Promise<{ machine: WorkspaceMachine } | null> {
  const giveUpAt = Date.now() + BUSY_WAIT_MS;
  for (;;) {
    context.signal.throwIfAborted();
    const row = await runTransaction(async (db) => {
      await lockHeldTurn(db, context.lease);
      return liveSession(db, context.lease.threadId);
    });
    if (!row) return null;
    // A reply that was just stopped is still ending its cell.
    if (row.state === "busy" && row.leaseLive && row.runId !== context.lease.id && Date.now() < giveUpAt) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }
    // With the idle time after it, this stays within what the platform gives a machine.
    const lifeMs = WORKSPACE.setupMs + request.timeoutSeconds * 1000 + WORKSPACE.finishMs;
    const why =
      row.state !== "ready"
        ? "abandoned"
        : request.restart
          ? "restart"
          : !image.known.includes(row.image)
            ? "image_retired"
            : row.ageMs + lifeMs > WORKSPACE.recycleMs
              ? "recycled"
              : null;
    if (!why) {
      const machine = await provider.attach(row.name, AbortSignal.any([context.signal, AbortSignal.timeout(8_000)]));
      if (typeof machine !== "string") return { machine };
      await retireSession(row, machine === "gone" ? "idle" : "unreachable", row.leaseGeneration, machine === "gone");
      return null;
    }
    await retireSession(row, why, row.leaseGeneration, row.ageMs > WORKSPACE.launchGraceMs);
    return null;
  }
}

type Taken = {
  session: SessionLease;
  row: SessionRow;
  private: boolean;
  /** Every contract whose text the workspace may hold. */
  contracts: WorkspaceContract[];
  files: WorkspaceFile[];
  /** Variables of the chat's earlier cells are gone. */
  restarted: boolean;
  startedAt: string;
};

/** Takes the free machine for this cell and says which files it must have. A refusal attaches
 * nothing: every reference is checked before the first contract is named in the workspace. */
async function take(
  request: CellRequest,
  context: CellContext,
  cell: CellRow,
  extendMs: number,
): Promise<Taken | Blocked> {
  const contractIds = request.attach.flatMap((ref) => (ref.startsWith("contract:") ? [ref.slice(9)] : []));
  const others = request.attach.filter((ref) => !ref.startsWith("contract:"));
  const refuse = (blocked: string) => ({ blocked, owner: "" });
  return runTransaction<Taken | Blocked>(async (db) => {
    const run = await lockHeldTurn(db, context.lease);
    await linkUploads(db, run.threadId);
    const attached = await findContracts(db, run, contractIds);
    if (!attached)
      return refuse("One of the attached contracts was not found, or has no text. Call list_contracts to see the ids.");
    const stored = async () => (await currentFiles(run.threadId, db)).filter((file) => file.stored);
    let files = await stored();
    for (const ref of others) {
      const id = ref.slice(ref.indexOf(":") + 1);
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM chat_workspace_files WHERE thread_id=$1 AND NOT deleted AND ${ref.startsWith("file:") ? "chat_file_id" : "id"}=$2`,
        [run.threadId, id],
      );
      if (!rows[0]) return refuse("One of the attached files is not in this chat. Call workspace_files to see what is.");
      if (!files.some((file) => file.id === rows[0]!.id))
        return refuse("One of the attached files is an older version. The workspace has only the newest one.");
    }
    const row = await liveSession(db, run.threadId);
    if (!row || row.state !== "ready") return refuse(UNAVAILABLE);
    if (attached.length) {
      await linkContracts(db, run.threadId, attached);
      files = await stored();
    }
    // Deletion of a contract looks for its id on the run, also before the next checkpoint is saved.
    const contracts = await recordContracts(db, run);
    const isPrivate = context.isPrivate || row.private || contracts.length > 0 || files.some((file) => file.private);
    const wallMs = request.timeoutSeconds * 1000;
    const session = await takeSession(db, row, {
      leaseMs: WORKSPACE.setupMs + wallMs + WORKSPACE.finishMs * 2,
      private: isPrivate,
      extendMs,
      cpuMs: wallMs * WORKSPACE.vcpus,
    });
    const previous = await db.query<{ sessionId: string | null; epoch: number | null }>(
      `SELECT session_id AS "sessionId", kernel_epoch AS epoch FROM chat_python_cells
       WHERE thread_id=$1 AND seq<$2 AND started_at IS NOT NULL ORDER BY seq DESC LIMIT 1`,
      [run.threadId, cell.seq],
    );
    const last = previous.rows[0];
    const updated = await db.query<{ startedAt: Date }>(
      `UPDATE chat_python_cells SET status='running',session_id=$2,kernel_epoch=$3,image=$4,started_at=clock_timestamp()
       WHERE id=$1 AND status='pending' RETURNING started_at AS "startedAt"`,
      [cell.id, row.id, row.epoch, row.image],
    );
    if (!updated.rows[0]) throw new TurnFencedError();
    return {
      session,
      row,
      private: isPrivate,
      contracts,
      files,
      restarted: Boolean(last && (last.sessionId !== row.id || last.epoch !== row.epoch)),
      startedAt: updated.rows[0].startedAt.toISOString(),
    };
  });
}

const mark = (digest: string) => digest.slice(0, 12);
/** In place of a digest: a cell left this file, but it could not be saved. The machine has it alone,
 * so nothing older may replace it, and the machine is asked to name it again. */
const UNSAVED = "!";

const STAGE_FAILURES: Record<string, string> = {
  not_contained: "code put a link in its folder's place",
  conflict: "code put a folder in its place",
  no_space: "the workspace is full",
};

/** Brings the machine's files up to the chat's. Returns what it now has and what could not come. */
async function stage(
  machine: WorkspaceMachine,
  { row, files }: Taken,
  attached: readonly string[],
  signal: AbortSignal,
): Promise<{ synced: Record<string, string>; missing: string[] }> {
  const synced = { ...row.synced };
  const wanted = new Map(files.map((file) => [file.path, file]));
  const first = ({ origin, id }: WorkspaceFile) =>
    attached.some((ref) => ref.endsWith(id)) || origin === "contract" ? 0 : origin === "upload" ? 1 : 2;
  const missing: string[] = [];
  const resend = Object.keys(synced).filter((path) => synced[path] === UNSAVED);
  const due = files
    .filter((file) => synced[file.path] !== UNSAVED && synced[file.path] !== mark(file.digest))
    .sort((a, b) => first(a) - first(b));
  missing.push(...due.splice(FILES.stagedPerCell).map(({ path }) => clean(path)));
  // Files code deleted, or a contract or version that is no longer the chat's. All of them go before
  // the next cell can read one.
  const remove = Object.keys(synced).filter((path) => synced[path] !== UNSAVED && !wanted.has(path));
  const send = async (request: StageRequest) => {
    await machine.writeFiles(
      [{ path: `${GUEST.inbox}/stage.json`, content: Buffer.from(JSON.stringify(request)) }],
      signal,
    );
    const { tail } = await machine.run(GUEST.stage, [], {
      timeoutMs: WORKSPACE.setupMs,
      signal,
      // One line that may name every file of the request.
      tailCharacters: 16 * 1024 * 1024,
    });
    const answer = stageLineSchema.safeParse(lastLine(tail));
    if (!answer.success) throw new MachineError("failed");
    const failed = new Map(answer.data.ok ? [] : answer.data.failed.map(({ path, reason }) => [path, reason]));
    for (const path of request.remove) if (!failed.has(path)) delete synced[path];
    for (const path of request.resend) delete synced[path];
    for (const { path, sha256 } of request.files) {
      const reason = failed.get(path);
      if (!reason) synced[path] = mark(sha256);
      else missing.push(clean(path) + (STAGE_FAILURES[reason] ? ` (${STAGE_FAILURES[reason]})` : ""));
    }
  };
  for (let from = 0; from < remove.length || from < resend.length; from += GUEST_LIMITS.stagedFiles) {
    const part = (paths: string[]) => paths.slice(from, from + GUEST_LIMITS.stagedFiles);
    await send({ files: [], remove: part(remove), resend: part(resend) });
  }
  const placed: StageRequest["files"] = [];
  for (let from = 0; from < due.length; from += 16) {
    signal.throwIfAborted();
    const loaded = await Promise.all(
      due.slice(from, from + 16).map(async (file) => ({ file, data: await readWorkspaceFile(file.id, signal) })),
    );
    const writes: { path: string; content: Buffer }[] = [];
    for (const { file, data } of loaded) {
      if (!data) {
        missing.push(clean(file.path));
        continue;
      }
      const staged = `${GUEST.inbox}/f${placed.length}`;
      writes.push({ path: staged, content: data });
      placed.push({
        path: file.path,
        staged,
        sha256: file.digest,
        readOnly: file.origin !== "sandbox" && file.origin !== "display" && file.origin !== "log",
      });
    }
    if (writes.length) await machine.writeFiles(writes, signal);
  }
  if (placed.length) await send({ files: placed, remove: [], resend: [] });
  return { synced, missing };
}

/** Live output in pieces the event log takes, a few a second. The receipt's line is not output. */
function liveOutput(id: string, emit: CellContext["emit"]) {
  let left: number = CELLS.outputBytes;
  let held = "";
  const pending: { stream: "stdout" | "stderr"; text: string }[] = [];
  const flush = () => {
    for (const { stream, text } of pending.splice(0)) {
      let rest = clean(text);
      while (rest && left > 0) {
        let piece = rest.slice(0, 1_000);
        if (/[\ud800-\udbff]$/.test(piece)) piece = rest.slice(0, 1_001);
        rest = rest.slice(piece.length);
        left -= Buffer.byteLength(piece);
        emit({ type: "cell", phase: "output", id, stream, text: piece });
      }
    }
  };
  const push = (stream: "stdout" | "stderr", text: string) => {
    if (!text) return;
    const last = pending.at(-1);
    if (last?.stream === stream) last.text = (last.text + text).slice(0, CELLS.outputBytes);
    else pending.push({ stream, text });
  };
  const timer = setInterval(flush, EVENT_FLUSH_MS);
  timer.unref();
  return {
    stdout(text: string) {
      const all = held + text;
      // Hold back a last line that may turn out to be the receipt's.
      const at = all.lastIndexOf("SL-RECEIPT ");
      const cut = at >= 0 && (at === 0 || all[at - 1] === "\n") && !all.slice(at).trimEnd().includes("\n") ? at : all.length;
      held = all.slice(cut);
      push("stdout", all.slice(0, cut));
    },
    stderr: (text: string) => push("stderr", text),
    end() {
      clearInterval(timer);
      flush();
    },
  };
}

async function readReceipt(
  machine: WorkspaceMachine,
  cellId: string,
  signal: AbortSignal,
): Promise<{ receipt: Receipt; digest: string } | null> {
  const data = await machine.readFile(`${GUEST.receipts}/${cellId}.json`, RECEIPT_MAX_BYTES, signal);
  const receipt = data && parseReceipt(data, cellId);
  return receipt ? { receipt, digest: digestOf(data) } : null;
}

const STOP_MS = 8_000;

/** Runs the code and returns its receipt, or null when nobody can say what happened. */
async function execute(
  machine: WorkspaceMachine,
  request: CellRequest,
  cell: CellRow,
  epoch: number,
  context: CellContext,
): Promise<{ receipt: Receipt; digest: string } | null> {
  const cellId = cellIdOf(cell.seq);
  const wallMs = request.timeoutSeconds * 1000;
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(new MachineError("failed")), wallMs + WORKSPACE.finishMs);
  // Giving up on the answer does not stop the code, so a stopped reply asks root to do that, and
  // still waits for the receipt: code that does not stop is ended after three seconds.
  const over = new AbortController();
  const interrupt = () => {
    void askToStop(machine, { seq: cell.seq, epoch }, AbortSignal.any([over.signal, AbortSignal.timeout(STOP_MS)]));
    setTimeout(() => giveUp.abort(new MachineError("failed")), STOP_MS).unref();
  };
  const live = liveOutput(cell.id, context.emit);
  try {
    if (context.signal.aborted) return null;
    context.signal.addEventListener("abort", interrupt, { once: true });
    const { exitCode, tail } = await machine.run(GUEST.cell, [cellId, String(wallMs)], {
      timeoutMs: wallMs + WORKSPACE.finishMs,
      signal: giveUp.signal,
      onStdout: live.stdout,
      onStderr: live.stderr,
    });
    const digest = receiptDigest(tail);
    const read = exitCode === 0 && digest ? await readReceipt(machine, cellId, giveUp.signal) : null;
    // The file is root's. The line only says that it is finished.
    return read?.digest === digest ? read : null;
  } catch (error) {
    report("cell", error);
    return null;
  } finally {
    clearTimeout(timer);
    over.abort();
    context.signal.removeEventListener("abort", interrupt);
    live.end();
  }
}

// ---------------------------------------------------------------------------------------------
// Saving what it did

type Collected = {
  files: NewFile[];
  changes: CellFile[];
  removed: string[];
  notes: string[];
  images: Map<string, { width: number; height: number }>;
  texts: string[];
  /** Files a passing fault kept from being saved. */
  retry: string[];
};

const UNSYNCED: Record<Receipt["observed"]["unsynced"][number]["reason"], string> = {
  too_large: "is larger than 64 MB",
  too_many: `is one more than the ${FILES.savedPerCell} a cell saves: the next cell saves more of them`,
  budget: "is more than one cell can save: keep less than 512 MB in /work",
  too_deep: "lies in too many folders",
  invalid_path: "has a name that cannot be kept",
  not_regular: "is a link or no plain file",
  hard_link: "is a second name of another file",
};

/** Copies the files the receipt lists out of the machine and into storage, checked byte for byte. */
async function collect(
  machine: WorkspaceMachine,
  { observed, cellId }: Receipt,
  threadId: string,
  known: readonly WorkspaceFile[],
  /** Gets the intent of every object it reserves. */
  reserved: string[],
  signal: AbortSignal,
): Promise<Collected> {
  const store = workspaceStore();
  const out: Collected = {
    files: [], changes: [], removed: [], notes: [], images: new Map(), texts: [], retry: [],
  };
  const current = new Map(known.map((file) => [file.path, file]));
  const lost: string[] = [];
  const listed = observed.files.flatMap((file) => {
    const origin = originOfWritten(file.path);
    // Another cell's pictures are not this one's to change.
    if (!origin || (origin === "display" && !file.path.startsWith(`.display/${cellId}/`))) return [];
    return [{ ...file, origin }];
  });
  const change = (path: string, was: "added" | "modified", size: number, saved: boolean) => {
    if (originOfWritten(path) === "sandbox")
      out.changes.push({ path: clean(path), change: was === "added" ? "created" : "modified", size, saved });
  };
  const fresh = listed.filter((file) => {
    if (current.get(file.path)?.digest !== file.sha256) return true;
    change(file.path, file.change, file.size, true);
    return false;
  });
  // What the owner is shown comes first when there is not room for everything.
  fresh.sort((a, b) => Number(b.origin === "display") - Number(a.origin === "display"));
  // The program names at most 64 of them, none above 64 MB, and says why it left others out.
  for (const { path, size, reason } of observed.unsynced)
    if (reason === "invalid_path" || originOfWritten(path) === "sandbox")
      out.changes.push({ path: clean(path), change: "modified", size, saved: false });
  if (observed.unsyncedCount) {
    const reasons = [...new Set(observed.unsynced.map(({ reason }) => reason))];
    const named = (reason: (typeof reasons)[number]) =>
      clean(observed.unsynced.find((file) => file.reason === reason)!.path).slice(0, 120);
    out.notes.push(
      `${observed.unsyncedCount === 1 ? "One file was" : `${observed.unsyncedCount} files were`} not saved. ${reasons
        .map((reason) => `${named(reason)} ${UNSYNCED[reason]}`)
        .join("; ")}.`,
    );
  }
  const space = store
    ? await reserveSpace(threadId, fresh)
    : { taken: fresh.map((file) => ({ ...file, object: null })), refused: [] };
  reserved.push(...space.taken.flatMap(({ object }) => (object ? [object.intent] : [])));
  for (const file of space.refused) {
    change(file.path, file.change, file.size, false);
  }
  if (space.refused.length)
    out.notes.push("This chat's file storage is full, so new files are not saved. Earlier versions stay as they are.");
  for (const file of space.taken) {
    signal.throwIfAborted();
    let data: Buffer | null = null;
    try {
      data = await machine.readFile(file.outbox, file.size, signal);
    } catch {
      signal.throwIfAborted();
    }
    if (!data || data.length !== file.size || digestOf(data) !== file.sha256) {
      lost.push(file.path);
      change(file.path, file.change, file.size, false);
      continue;
    }
    const mediaType = mediaTypeOf(file.path, data);
    const image = file.origin === "display" ? readImage(data, CELLS.imagePixels) : null;
    if (image) out.images.set(file.path, image);
    if (file.origin === "sandbox" && isTextType(mediaType))
      out.texts.push(data.subarray(0, 64 * 1024).toString("utf8"));
    let content: NewFile["content"] = null;
    if (store && file.object) {
      try {
        await store.put(file.object.key, data, signal);
        content = file.object;
      } catch (error) {
        signal.throwIfAborted();
        report("store", error);
        lost.push(file.path);
        change(file.path, file.change, file.size, false);
        continue;
      }
    } else if (store) content = { inline: data };
    change(file.path, file.change, file.size, Boolean(content));
    out.files.push({
      id: newFileId(),
      path: file.path,
      name: clean(file.path.split("/").at(-1)!).slice(0, 180),
      origin: file.origin,
      mediaType,
      size: file.size,
      digest: file.sha256,
      displayOk: Boolean(image),
      content,
    });
  }
  out.removed = observed.removed.filter((path) => originOfWritten(path) === "sandbox" && current.has(path));
  out.changes.push(...out.removed.map((path): CellFile => ({ path: clean(path), change: "deleted", saved: true })));
  out.retry = lost;
  if (lost.length)
    out.notes.push(
      `${lost.length === 1 ? "One file" : `${lost.length} files`} could not be saved just now. The next cell tries again; until then they are only in the running workspace.`,
    );
  if (!store && out.files.some(({ origin }) => origin === "sandbox"))
    out.notes.push("Files are not saved here: they disappear when Python restarts.");
  return out;
}

/** The charts and tables the page shows. One that did not pass its check is left out. */
function describeDisplays(
  { reported }: Receipt,
  seq: number,
  threadId: string,
  collected: Collected,
  label: string | undefined,
): StoredDisplay[] {
  const saved = new Map(collected.files.filter(({ content }) => content).map((file) => [file.path, file]));
  const dataUrl = (path: string) => {
    const data = saved.get(path.replace(/\.[^./]+$/, ".csv"));
    return data?.mediaType === "text/csv" ? { dataUrl: fileUrl(threadId, data.id) } : {};
  };
  return reported.displays.flatMap((item): StoredDisplay[] => {
    // The number of its file, which charts and tables of a cell share.
    const n = item.path.split("/").at(-1)!.split(".")[0]!;
    if (item.kind === "image") {
      const file = saved.get(item.path);
      const image = collected.images.get(item.path);
      if (!file?.displayOk || !image) return [];
      const data = dataUrl(item.path);
      return [
        {
          kind: "image",
          id: `fig:${seq}-${n}`,
          url: fileUrl(threadId, file.id),
          width: image.width,
          height: image.height,
          alt: `${label ? `${label}: chart` : "Chart"} ${n} of Python cell ${seq}. ${
            "dataUrl" in data ? "Its values are attached as a table." : "No table of its values is attached."
          }`,
          ...data,
        },
      ];
    }
    const columns = item.columns.map(clean);
    const rows = item.rows.map((row) => row.map(clean));
    const data = dataUrl(item.path);
    return [
      {
        kind: "table",
        id: `tbl:${seq}-${n}`,
        rows: rows.length,
        columns: columns.length,
        truncated: item.truncated,
        preview: { columns, rows },
        ...data,
        ...("dataUrl" in data ? { totalRows: item.totalRows } : {}),
      },
    ];
  });
}

const publicDisplay = ({ preview: _rows, ...display }: StoredDisplay): CellDisplay => display;

type Commit = {
  cell: FinishedCell;
  end: Extract<CellEvent, { phase: "end" }>["end"];
  /** The first part of new text files, which code may have filled with private wording. */
  texts?: string[];
};

/**
 * Saves the receipt and the files it brought, once and together. Null when the session was taken away
 * meanwhile: its contract was deleted, or another host went on. Then nothing is saved.
 */
async function commit(...args: SaveArguments): Promise<Commit | null> {
  const reserved: string[] = [];
  try {
    return await save(reserved, ...args);
  } finally {
    // What was saved holds its own room now, and the rest needs none.
    if (reserved.length) await releaseSpace(reserved).catch((error: unknown) => report("release", error));
  }
}

type SaveArguments = [
  context: CellContext,
  request: CellRequest,
  cell: CellRow,
  taken: Taken,
  staged: { synced: Record<string, string>; missing: string[] },
  machine: WorkspaceMachine,
  done: { receipt: Receipt; digest: string },
  extraNotes: string[],
];
async function save(
  reserved: string[],
  ...[context, request, cell, taken, staged, machine, done, extraNotes]: SaveArguments
): Promise<Commit | null> {
  const { threadId } = context.lease;
  const { receipt } = done;
  // Not the turn's signal: what a stopped cell did is still saved.
  const signal = AbortSignal.timeout(60_000);
  const collected = await collect(machine, receipt, threadId, taken.files, reserved, signal);
  const status = statusOf(receipt);
  const error = errorOf(receipt);
  const { observed, reported } = receipt;
  const displays = describeDisplays(receipt, cell.seq, threadId, collected, request.description);
  const stdout = clean(reported.stdout);
  const stderr = clean(reported.stderr);
  const fit = (text: string, bytes: number) =>
    Buffer.byteLength(text) <= bytes ? text : Buffer.from(text).subarray(0, bytes).toString("utf8").replace(/\ufffd$/, "");
  const saved = await runTransaction(async (db: VercelPoolClient) => {
    // The turn may have ended, as after Stop. Its run must still exist, and the session be ours.
    const run = await lockTurn(db, context.lease);
    const session = await lockSession(db, taken.session);
    if (!session) return null;
    const { rowCount } = await db.query(
      `UPDATE chat_python_cells SET status=$2,kernel_epoch=$3,elapsed_ms=$4,cpu_ms=$5,peak_bytes=$6,stdout=$7,stderr=$8,
         result_text=$9,error_json=$10,displays_json=$11,files_json=$12,receipt_digest=$13,finished_at=clock_timestamp()
       WHERE id=$1 AND status='running' AND session_id=$14`,
      [
        cell.id,
        status,
        receipt.epoch,
        Math.min(observed.wallMs, 2_000_000_000),
        Math.min(observed.cpuMs, 2_000_000_000),
        observed.peakMemoryBytes,
        fit(stdout, 65_536),
        fit(stderr, 65_536),
        reported.value === null ? null : fit(clean(reported.value), 4_096),
        error ? JSON.stringify(error) : null,
        JSON.stringify(displays),
        JSON.stringify(collected.changes.slice(0, 200)),
        done.digest,
        session.id,
      ],
    );
    if (!rowCount) return null;
    await insertFiles(db, threadId, collected.files, { cellId: cell.id, private: session.private });
    if (collected.removed.length) await removeFiles(db, threadId, collected.removed, { cellId: cell.id });
    const synced = { ...staged.synced };
    for (const file of collected.files) if (file.content) synced[file.path] = mark(file.digest);
    for (const path of collected.retry) synced[path] = UNSAVED;
    for (const path of observed.removed) delete synced[path];
    await requireWorkspaceWorker(db, run);
    await releaseSession(db, taken.session, {
      // The next cell runs in a new interpreter if this one was replaced.
      epoch: receipt.epoch + (observed.kernelReplaced ? 1 : 0),
      synced,
      cpuMs: observed.cpuMs,
    });
    return session;
  }).catch((error: unknown) => {
    if (error instanceof TurnError) return null;
    throw error;
  });
  if (!saved) return null;
  const notes = [...extraNotes, ...collected.notes];
  const finished: FinishedCell = {
    seq: cell.seq,
    status,
    stdout,
    stderr,
    result: reported.value === null ? null : clean(reported.value),
    error,
    displays,
    files: collected.changes,
    elapsedMs: observed.wallMs,
    restarted: taken.restarted || status === "restarted",
    notes,
  };
  return {
    cell: finished,
    end: endOf(finished),
    texts: collected.texts,
  };
}

const SHOWN_FILES = 8;
const endOf = (cell: FinishedCell): Commit["end"] => ({
  status: cell.status,
  elapsedMs: cell.elapsedMs,
  lines: countLines(cell.stdout) + countLines(cell.stderr),
  ...(cell.error ? { error: cell.error.line } : {}),
  ...(cell.restarted ? { restarted: true as const } : {}),
  displays: cell.displays.map(publicDisplay),
  // The turn's saved state holds this for every cell. The export and workspace_files have them all.
  files: cell.files.slice(0, SHOWN_FILES),
});

/** A cell that was saved before, as its row has it. */
async function savedCell(id: string): Promise<{ cell: FinishedCell; private: boolean; startedAt: string }> {
  const { rows } = await sql.query<{
    seq: number;
    status: CellStatus;
    stdout: string | null;
    stderr: string | null;
    result: string | null;
    error: FinishedCell["error"];
    displays: StoredDisplay[] | null;
    files: CellFile[] | null;
    elapsedMs: number | null;
    startedAt: Date | null;
    private: boolean | null;
  }>(
    `SELECT c.seq, c.status, c.stdout, c.stderr, c.result_text AS result, c.error_json AS error, c.displays_json AS displays,
       c.files_json AS files, c.elapsed_ms AS "elapsedMs", c.started_at AS "startedAt", s.private
     FROM chat_python_cells c LEFT JOIN chat_sandbox_sessions s ON s.id=c.session_id WHERE c.id=$1`,
    [id],
  );
  const row = rows[0];
  // It went with its contract or its chat, and so did the turn.
  if (!row) throw new TurnFencedError();
  return {
    private: row.private !== false,
    startedAt: (row.startedAt ?? new Date()).toISOString(),
    cell: {
      ...row,
      stdout: row.stdout ?? "",
      stderr: row.stderr ?? "",
      displays: row.displays ?? [],
      files: row.files ?? [],
      elapsedMs: row.elapsedMs ?? 0,
      restarted: row.status === "restarted" || row.status === "unknown",
      notes: [],
    },
  };
}

const LOST_NOTE =
  "The connection to this cell was lost, so it is not known what it did. It was not run again. Python was restarted: variables are gone, and files are as they were before the cell.";

/** The last cells that worked, for a model whose variables are gone. */
async function restartNote(threadId: string, before: number): Promise<string> {
  const { rows } = await sql.query<{ seq: number }>(
    "SELECT seq FROM chat_python_cells WHERE thread_id=$1 AND seq<$2 AND status='ok' ORDER BY seq DESC LIMIT 10",
    [threadId, before],
  );
  const cells = rows.map(({ seq }) => seq).reverse();
  return cells.length
    ? `Python was restarted, so variables of earlier cells are gone (cells ${cells.join(", ")} had worked). Saved files are still there. Run again what you need.`
    : "Python was restarted, so earlier variables are gone. Saved files are still there.";
}

/** The last host may have been lost between the end of a cell and saving it. Null when the cell stays
 * uncertain, which its row then says, or when yet another host has it. */
async function recover(
  context: CellContext,
  request: CellRequest,
  cell: CellRow,
  provider: MachineProvider,
): Promise<Commit | null> {
  const { lease } = context;
  const taken = await runTransaction<Taken | null>(async (db) => {
    const run = await lockHeldTurn(db, lease);
    const row = await liveSession(db, run.threadId);
    if (!row || row.id !== cell.sessionId || row.state !== "busy") {
      // It never began, or its session is gone. The turn is ours, so nobody else can still save it.
      await db.query(
        `UPDATE chat_python_cells SET status='unknown',elapsed_ms=CASE WHEN started_at IS NULL THEN 0 ELSE elapsed_ms END,
           finished_at=clock_timestamp() WHERE id=$1 AND status IN ('pending','running')`,
        [cell.id],
      );
      return null;
    }
    const files = (await currentFiles(run.threadId, db)).filter(({ stored }) => stored);
    const session = await takeSession(db, row, {
      leaseMs: WORKSPACE.finishMs * 4,
      private: context.isPrivate,
      extendMs: 0,
      cpuMs: 0,
    });
    return { session, row, private: row.private, contracts: [], files, restarted: false, startedAt: "" };
  });
  if (!taken) return null;
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(WORKSPACE.finishMs)]);
  try {
    const machine = await provider.attach(taken.row.name, signal);
    const done = typeof machine === "string" ? null : await readReceipt(machine, cellIdOf(cell.seq), signal);
    if (done && typeof machine !== "string") {
      const saved = await commit(context, request, cell, taken, { synced: taken.row.synced, missing: [] }, machine, done, []);
      if (saved) return saved;
    }
  } catch (error) {
    report("recovery", error);
  }
  await retireSession(taken.session, "uncertain", taken.session.generation);
  return null;
}

// ---------------------------------------------------------------------------------------------

export async function runCell(request: CellRequest, context: CellContext): Promise<CellAnswer> {
  const { lease, emit } = context;
  const image = workspaceImage();
  const provider = await workspaceMachines();
  const written = await journal(request, context);
  if (written.kind === "refused") return refusal(written.error);
  const { cell } = written;

  const announce = (startedAt: string) =>
    emit({
      type: "cell",
      phase: "start",
      cell: {
        id: cell.id,
        callId: context.callId,
        cell: cell.seq,
        step: context.step - 1,
        url: cellUrl(lease.threadId, cell.id),
        ...(request.description ? { label: clean(request.description) } : {}),
        startedAt,
      } satisfies Pick<TurnCell, "id" | "callId" | "cell" | "step" | "url" | "label" | "startedAt">,
    });
  const finish = (
    { cell: finished, end }: Commit,
    about: { private: boolean; texts?: string[]; contracts: WorkspaceContract[] },
  ): CellAnswer => {
    emit({ type: "cell", phase: "end", id: cell.id, end });
    const { contracts } = about;
    return {
      result: modelResult(finished, about.private),
      privacy: {
        private: about.private,
        texts: about.private ? [...privateTexts(finished), ...(about.texts ?? [])] : [],
        phrases: contracts.flatMap(({ phrases }) => phrases),
      },
      contracts: contracts.map(({ id, revision }) => ({ id, revision })),
    };
  };
  const uncertain = async (startedAt: string, about: { private: boolean; contracts: WorkspaceContract[] }) => {
    const { cell: row } = await savedCell(cell.id);
    const lost: FinishedCell = { ...row, status: "unknown", restarted: true, notes: [LOST_NOTE] };
    announce(startedAt);
    emit({ type: "workspace", state: "restarted" });
    return finish({ cell: lost, end: endOf(lost) }, about);
  };

  if (written.kind === "again") {
    const { contracts } = written;
    context.onContracts?.(contracts);
    const isOpen = (status: CellStatus) => status === "running" || status === "pending";
    const recovered = isOpen(cell.status) ? await recover(context, request, cell, provider) : null;
    const before = await savedCell(cell.id);
    if (isOpen(before.cell.status)) throw new TurnFencedError();
    // Whatever ended the session, a contract makes the answer private.
    const about = { private: before.private || contracts.length > 0, contracts, texts: recovered?.texts };
    if (before.cell.status === "unknown") return uncertain(before.startedAt, about);
    announce(before.startedAt);
    return finish({ cell: before.cell, end: endOf(before.cell) }, about);
  }

  const wallMs = request.timeoutSeconds * 1000;
  const blocked = async ({ blocked: error, owner }: Blocked, status: "refused" | "unavailable") => {
    await endCell(lease, cell.id, status);
    if (owner) emit({ type: "workspace", state: "unavailable", reason: owner });
    return refusal(error);
  };
  let taken: Taken | null = null;
  try {
    let open: { machine: WorkspaceMachine } | Blocked | null = await reuse(request, context, provider, image);
    open ??= await start(context, provider, image);
    if ("blocked" in open) return await blocked(open, "unavailable");
    const { machine } = open;
    // Setting up took longer than planned. Better no answer than half of one.
    if (Date.now() + wallMs + WORKSPACE.finishMs > context.deadlineAt)
      return await blocked({ blocked: "There was not enough time left to run this cell. Call it again.", owner: "" }, "unavailable");
    const until = Date.now() + WORKSPACE.setupMs + wallMs + WORKSPACE.finishMs + WORKSPACE.idleMs;
    const extendMs = Math.max(0, until - machine.expiresAt());
    const claim = await take(request, context, cell, extendMs);
    if ("blocked" in claim) return await blocked(claim, "refused");
    taken = claim;
    context.onContracts?.(taken.contracts);
    announce(taken.startedAt);
    const setup = AbortSignal.any([context.signal, AbortSignal.timeout(WORKSPACE.setupMs)]);
    // Three things that do not wait for each other. The code lies outside the jail until it is run.
    const [staged] = await Promise.all([
      stage(machine, taken, request.attach, setup),
      machine.writeFiles(
        [{ path: `${GUEST.inbox}/${cellIdOf(cell.seq)}.py`, content: Buffer.from(request.code) }],
        setup,
      ),
      extendMs ? machine.extend(extendMs, setup) : undefined,
    ]);
    const done = await execute(machine, request, cell, taken.row.epoch, context);
    // Python had ended between two cells, and a new one was started for this.
    if (done && done.receipt.epoch !== taken.row.epoch) taken.restarted = true;
    const notes: string[] = [];
    if (written.earlier)
      notes.push("An earlier attempt of this step was cut off after it had already run a cell. Its files are there.");
    if (taken.restarted) notes.push(await restartNote(lease.threadId, cell.seq));
    if (staged.missing.length)
      notes.push(`${staged.missing.length} saved files could not be put into the workspace: ${staged.missing.slice(0, 10).join(", ")}.`);
    if (taken.restarted) emit({ type: "workspace", state: "restarted" });
    const saved = done && (await commit(context, request, cell, taken, staged, machine, done, notes));
    if (saved) {
      if (saved.cell.status === "restarted") emit({ type: "workspace", state: "restarted" });
      return finish(saved, { private: taken.private, contracts: taken.contracts, texts: saved.texts });
    }
  } catch (error) {
    if (error instanceof TurnFencedError || context.signal.aborted) {
      await giveUp(lease, cell, taken, "interrupted");
      throw error;
    }
    report("run", error);
  }
  await giveUp(lease, cell, taken, "unknown");
  context.signal.throwIfAborted();
  if (!taken) return refusal(UNAVAILABLE);
  const { cell: row } = await savedCell(cell.id);
  const lost: FinishedCell = { ...row, status: "unknown", restarted: true, notes: [LOST_NOTE] };
  emit({ type: "workspace", state: "restarted" });
  return finish({ cell: lost, end: endOf(lost) }, { private: taken.private, contracts: taken.contracts });
}

/** The cell of a machine that was taken ends with its session, in one statement, and only while that is
 * still this host's: whoever took it over may be saving the cell's receipt. */
async function giveUp(lease: TurnLease, cell: CellRow, taken: Taken | null, status: "interrupted" | "unknown") {
  if (!taken) return void (await endCell(lease, cell.id, status));
  await retireSession(taken.session, "uncertain", taken.session.generation);
  // An operator or a deleted contract may have ended the session instead. Nobody can save the cell of
  // a session that is not at work.
  await sql.query(
    `UPDATE chat_python_cells c SET status='unknown',finished_at=clock_timestamp() WHERE c.id=$1 AND c.status='running'
       AND NOT EXISTS (SELECT 1 FROM chat_sandbox_sessions s WHERE s.id=c.session_id AND s.state='busy')`,
    [cell.id],
  );
}
