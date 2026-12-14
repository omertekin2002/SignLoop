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
export function canStartTask(userId: string) {
  return process.env.CHAT_TASK_STARTS === "1" && canWork(userId);
}
