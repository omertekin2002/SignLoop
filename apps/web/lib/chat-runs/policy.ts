/** This pilot is always a positive list of stable application owner IDs.
 * Reads and Stop remain available independently of enrollment. */
export function canWork(userId: string) {
  return (
    Boolean(userId) &&
    process.env.CHAT_TASK_WORKERS === "1" &&
    (process.env.CHAT_TASK_OWNER_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .includes(userId)
  );
}
/** Phase 2 delivery: a checked result whose only unmet items are blocked, or whose delivery
 * missed the time limit, is published as Partial instead of ending report-only. */
export function taskPartialDeliveryEnabled(userId: string) {
  return process.env.CHAT_TASK_PARTIAL_DELIVERY === "1" && canWork(userId);
}
export function taskFilesEnabled(userId: string) {
  return process.env.CHAT_TASK_FILES === "1" && canWork(userId);
}

export function taskComputeEnabled(userId: string) {
  return process.env.CHAT_TASK_COMPUTE === "1" && taskFilesEnabled(userId);
}
/** Long computation jobs (submit, probe, collect) run inside computation tasks only. */
export function taskLongJobsEnabled(userId: string) {
  return process.env.CHAT_TASK_LONG_JOBS === "1" && taskComputeEnabled(userId);
}

export function taskContractsEnabled(userId: string) {
  return process.env.CHAT_TASK_CONTRACTS === "1" && canWork(userId);
}
export function taskApprovalsEnabled(userId: string) {
  return process.env.CHAT_TASK_APPROVALS === "1" && canWork(userId);
}

export function taskCalendarEnabled(userId: string) {
  return process.env.CHAT_TASK_CALENDAR === "1" && canWork(userId);
}
export function taskCalendarSendEnabled(userId: string) {
  return process.env.CHAT_TASK_CALENDAR_SEND === "1" && taskCalendarEnabled(userId) && taskApprovalsEnabled(userId);
}
export function taskBrowserEnabled(userId: string) {
  return process.env.CHAT_TASK_BROWSER === "1" && canWork(userId);
}
/** Open-web browser sessions replace the Phase D interactive page and need its switch too. */
export function taskBrowserSessionsEnabled(userId: string) {
  return process.env.CHAT_TASK_BROWSER_SESSIONS === "1" && taskBrowserEnabled(userId);
}
export function taskParallelReadsEnabled(userId: string) {
  return process.env.CHAT_TASK_PARALLEL_READS === "1" && canWork(userId);
}
/** Specialists read through the parallel-read path, so they need both switches. */
export function taskSpecialistsEnabled(userId: string) {
  return process.env.CHAT_TASK_SPECIALISTS === "1" && taskParallelReadsEnabled(userId);
}

export function taskAccess(userId: string) {
  return canStartTask(userId)
    ? {
        automatic: process.env.CHAT_TASK_AUTO === "1",
        ...(taskContractsEnabled(userId) ? { contracts: true } : {}),
        ...(taskFilesEnabled(userId) ? { files: true } : {}),
        ...(taskComputeEnabled(userId) ? { compute: true } : {}),
        ...(taskEscalationEnabled(userId) ? { escalation: true } : {}),
      }
    : undefined;
}

export function canStartTask(userId: string) {
  return process.env.CHAT_TASK_STARTS === "1" && canWork(userId);
}
/** "Continue in background" turns a paused saved reply into a task, so it is a task start. */
export function taskEscalationEnabled(userId: string) {
  return process.env.CHAT_TASK_ESCALATION === "1" && canStartTask(userId);
}

/** Every new saved message of an enrolled owner becomes a unified turn (lib/chat-turns/). It does not
 * need CHAT_TASK_STARTS: the database's turn_starts_open governs turn starts. */
export function turnsEnabled(userId: string) {
  return process.env.CHAT_TASK_TURNS === "1" && canWork(userId);
}

/** The Python workspace of unified turns (lib/python-workspace/). */
export function turnPythonEnabled(userId: string) {
  return process.env.CHAT_TASK_TURN_PYTHON === "1" && turnsEnabled(userId);
}

/** The server fetches public files into that workspace (lib/python-workspace/downloads.ts). The workspace
 * itself never gets a network. */
export function turnDownloadsEnabled(userId: string) {
  return process.env.CHAT_TASK_TURN_DOWNLOADS === "1" && turnPythonEnabled(userId);
}

/** Files of unified turns: sharing from the workspace, versions, previews and the check before a reply
 * ends (lib/turn-files/). Sharing itself also needs turnPythonEnabled. */
export function turnFilesEnabled(userId: string) {
  return process.env.CHAT_TASK_TURN_FILES === "1" && turnsEnabled(userId);
}
/** Replies show small pages inside their answer, in a sealed frame (lib/visuals/). */
export function turnVisualsEnabled(userId: string) {
  return process.env.CHAT_TASK_TURN_VISUALS === "1" && turnsEnabled(userId);
}
/** A second, read-only model call checks larger deliverables. It acts only where files are checked. */
export function turnReviewEnabled(userId: string) {
  return process.env.CHAT_TASK_TURN_REVIEW === "1" && turnsEnabled(userId);
}

/** Web Push notifications about unified turns (lib/chat-turns/notices.ts). */
export function turnPushEnabled(userId: string) {
  return process.env.CHAT_TASK_TURN_PUSH === "1" && turnsEnabled(userId);
}

/** A unified turn may go on in the background (workflows/chat-turn.ts). It works only on turns, which
 * need CHAT_TASK_TURNS to start, but it is not tied to that switch: turning new turns off must not
 * strand the ones already accepted. */
export function turnHandoffEnabled(userId: string) {
  return process.env.CHAT_TASK_TURN_HANDOFF === "1" && canWork(userId);
}
const enrolled = (enabled: (userId: string) => boolean) =>
  (process.env.CHAT_TASK_OWNER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => enabled(id));
/** Every owner turnHandoffEnabled is true for, for the recovery sweep's query. */
export const turnHandoffOwners = (): string[] => enrolled(turnHandoffEnabled);
/** The same for notifications. */
export const turnPushOwners = (): string[] => enrolled(turnPushEnabled);
