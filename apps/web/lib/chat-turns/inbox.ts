import { sql, type VercelPoolClient } from "@vercel/postgres";
import type { ModelMessage } from "ai";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import { turnFilesEnabled } from "@/lib/chat-runs/policy";
import { FILES_CONTRACT, OWNER_CONTRACT } from "@/lib/chat-runs/runtime-fence";
import { recordContracts } from "@/lib/python-workspace/contracts";
import { withRefs, type RefReading } from "@/lib/turn-files/note";
import { resolveRefs } from "@/lib/turn-files/versions";
import { cancelOpenActions } from "./approvals";
import { appendLocked } from "./lease";
import { TURN_LIMITS } from "./limits";
import { TurnError, type TurnRow } from "./types";

// What an owner adds to a reply while it is worked on. The insert, under the turn's lock, is the
// moment it counts: every request the owner has not answered, or approved but not yet seen carried
// out, is cancelled with it. The turn reads new rows between two steps, and its checkpoint records how
// far it has read, so neither a checkpoint nor a lost host can drop one.

/** A row holds 32,000 bytes, and the commands route takes 32 KiB. */
export const MAX_ADDED_CHARACTERS = 8_000;

export type AddedMessage = {
  seq: number;
  text: string;
  /** Versions of files it names. */
  refs: ChatFileInfo[];
};

/** The caller holds the turn's lock. */
export async function addMessage(
  db: VercelPoolClient,
  row: TurnRow,
  text: string,
  versions: readonly { id: string; version?: number }[] = [],
): Promise<number> {
  if (row.inboxSeq >= TURN_LIMITS.steers) throw new TurnError("steers");
  const seq = row.inboxSeq + 1;
  const refs = turnFilesEnabled(row.userId) ? await resolveRefs(db, row.threadId, versions) : [];
  await db.query(
    "INSERT INTO chat_turn_inbox(run_id,seq,text,artifact_refs) VALUES ($1,$2,$3,$4)",
    [row.id, seq, text, JSON.stringify(refs)],
  );
  // The two count together: what was asked before this message no longer has its owner's consent.
  await db.query(
    `UPDATE chat_runs SET inbox_seq=$2,authority_version=authority_version+1,
       required_contract=greatest(required_contract,$3::integer) WHERE id=$1`,
    [row.id, seq, refs.length ? FILES_CONTRACT : OWNER_CONTRACT],
  );
  // The files it is about may quote contracts: their deletion then ends this turn too.
  if (refs.length) await recordContracts(db, row);
  await cancelOpenActions(db, row.id);
  return appendLocked(db, row.id, [
    { type: "steer", id: String(seq), text, state: "received", ...(refs.length ? { refs } : {}) },
  ]);
}

export async function readAdded(
  runId: string,
  after: number,
  db: Pick<VercelPoolClient, "query"> = sql,
): Promise<AddedMessage[]> {
  const { rows } = await db.query<AddedMessage>(
    "SELECT seq, text, artifact_refs AS refs FROM chat_turn_inbox WHERE run_id=$1 AND seq>$2 ORDER BY seq",
    [runId, after],
  );
  return rows;
}

/** The owner's own words, unlike the application's notes, so nothing marks them as data. */
export const addedPrompt = (text: string): string => `The owner added while you were working:\n\n${text}`;

export const addedMessage = ({ text, refs }: AddedMessage, reading: RefReading): ModelMessage => ({
  role: "user",
  content: withRefs(addedPrompt(text), refs, reading),
});
