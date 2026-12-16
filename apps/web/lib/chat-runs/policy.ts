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
export function taskFilesEnabled(userId: string) {
  return process.env.CHAT_TASK_FILES === "1" && canWork(userId);
}

export function taskComputeEnabled(userId: string) {
  return process.env.CHAT_TASK_COMPUTE === "1" && taskFilesEnabled(userId);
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
      }
    : undefined;
}

export function canStartTask(userId: string) {
  return process.env.CHAT_TASK_STARTS === "1" && canWork(userId);
}
