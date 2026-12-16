import { test as teardown } from "@playwright/test";
import { stopTaskServer } from "./task-server";

// Runs after the task-server project and every project that depends on it. The global teardown
// and the local runner's trap also stop a server that is still recorded, so a crashed run leaves
// none behind.
teardown("stop the task server", async () => {
  await stopTaskServer();
});
