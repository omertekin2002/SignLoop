import { defineConfig, devices, type Project } from "@playwright/test";
import { E2E_PORT } from "./e2e/placeholder-env";
import {
  AUTH_STATE_PATH,
  SIGNED_IN_ORIGIN,
  TASK_AUTH_STATE_PATH,
  TASK_ORIGIN,
  signedInEnv,
  signedInServerEnv,
} from "./e2e/signed-in/env";

// Playwright runs outside Turbo, so CI needs no turbo.json entry.
// eslint-disable-next-line turbo/no-undeclared-env-vars
const isCI = Boolean(process.env.CI);

// CI runs the suite as three jobs, each with its own runner, database, servers, stub model and WorkOS
// session, so nothing but the test user is shared. E2E_SIGNED_IN_PART names the part to run; without
// it the whole suite runs in order. Every spec project belongs to exactly one part, and
// projectsOfPart() refuses to load the config otherwise, so a new project cannot be left out of CI.
const PARTS = {
  // "workspace" expects an account without contracts, chats or used quota, so it runs first here.
  workspace: ["workspace", "csp", "contract-notes", "print-brief", "account-export", "saved-tasks"],
  contracts: [
    "project-context",
    "saved-chat",
    "contract-analysis",
    "contract-chat",
    "clarify-decisions",
    "draft-comparison",
    "contract-performance",
  ],
  turns: ["turns"],
};
// Each part signs in and out by itself, and starts the 3103 server only if one of its specs needs it.
const SHARED = ["sign-in", "sign-out", "task-server", "task-server-teardown", "turn-server"];

function projectsOfPart(projects: Project[], part: string | undefined): Project[] {
  const assigned = [...SHARED, ...Object.values(PARTS).flat()].sort();
  const names = projects.map(({ name }) => name ?? "").sort();
  if (assigned.join() !== names.join()) {
    throw new Error("Every signed-in project must be in exactly one part of PARTS, or in SHARED");
  }
  if (!part) return projects;
  if (!Object.hasOwn(PARTS, part)) {
    throw new Error(`E2E_SIGNED_IN_PART must be one of ${Object.keys(PARTS).join(", ")}`);
  }
  const kept = new Set(["sign-in", "sign-out", ...PARTS[part as keyof typeof PARTS]]);
  if (kept.has("turns")) kept.add("turn-server");
  if (kept.has("saved-tasks") || kept.has("turns")) kept.add("task-server").add("task-server-teardown");
  return projects
    .filter(({ name }) => kept.has(name ?? ""))
    .map((project) => ({
      ...project,
      // Dependencies on another part only keep the order of a whole run.
      dependencies: project.dependencies
        ?.filter((name) => kept.has(name))
        // A spec whose only dependency was "workspace" still needs the session.
        .concat(project.dependencies.includes("workspace") && !kept.has("workspace") ? ["sign-in"] : []),
    }));
}

// Signed-in end-to-end tests against the production build: a real WorkOS sign-in through AuthKit's
// hosted page, then the workspace backed by an empty local PostgreSQL. Run `bun run build` first.
// The variables signedInEnv() lists are required; see the README.
export default defineConfig({
  testDir: "./e2e/signed-in",
  // The projects run in order and share one WorkOS session, which the last one ends.
  workers: 1,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  timeout: 60_000,
  // Separate from the smoke suite's folders so one run never clears the other's report.
  outputDir: "test-results/signed-in",
  reporter: isCI
    ? [["github"], ["html", { open: "never", outputFolder: "playwright-report/signed-in" }]]
    : [["list"], ["html", { open: "never", outputFolder: "playwright-report/signed-in" }]],
  globalSetup: "./e2e/signed-in/global-setup.ts",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: SIGNED_IN_ORIGIN,
    // CI uploads failure reports as a public artifact, and a trace of a signed-in test records the
    // session cookie on every request. Traces stay local; CI keeps screenshots, which show none.
    trace: isCI ? "off" : "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: projectsOfPart([
    {
      name: "sign-in",
      testMatch: "sign-in.setup.ts",
      // Never record the password step, even locally (the setup also enters credentials without
      // creating report steps).
      use: { trace: "off", screenshot: "off", video: "off" },
    },
    {
      name: "workspace",
      // Files run in name order, so the accessibility scans see the still-empty account first.
      testMatch: ["a11y.spec.ts", "workspace.spec.ts"],
      dependencies: ["sign-in"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // After the workspace checks, which expect an account without contracts.
      name: "csp",
      testMatch: "csp.spec.ts",
      dependencies: ["workspace"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // Also after the workspace checks: it adds contracts with notes.
      name: "contract-notes",
      testMatch: "contract-notes.spec.ts",
      dependencies: ["workspace"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // Also after the workspace checks: it adds contracts with a stored analysis.
      name: "print-brief",
      testMatch: "print-brief.spec.ts",
      dependencies: ["workspace"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // Also after the workspace checks: it adds a contract, a note and a project, then downloads
      // the account's data export from Settings.
      name: "account-export",
      testMatch: "account-export.spec.ts",
      dependencies: ["workspace"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // Also after the workspace checks: it adds projects and uploads, lists and deletes their
      // context documents through the project page.
      name: "project-context",
      testMatch: "project-context.spec.ts",
      dependencies: ["workspace"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // Also after the workspace checks: it sends saved-chat turns to the stub model, which adds
      // chats and uses the account's chat quota.
      name: "saved-chat",
      testMatch: "saved-chat.spec.ts",
      dependencies: ["workspace"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // Also after the workspace checks: it uploads contracts and analyses them with the stub
      // model, which adds analyses and uses the account's shared chat and analysis quota.
      name: "contract-analysis",
      testMatch: "contract-analysis.spec.ts",
      dependencies: ["workspace"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // Also after the workspace checks: it uploads a contract and opens a saved chat about it,
      // which the stub model answers.
      name: "contract-chat",
      testMatch: "contract-chat.spec.ts",
      dependencies: ["workspace"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // Also after the workspace checks: it uploads a contract, analyses it twice with the stub
      // model and records a decision on one of its "Before you sign" items.
      name: "clarify-decisions",
      testMatch: "clarify-decisions.spec.ts",
      dependencies: ["workspace"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // Also after the workspace checks: it uploads two drafts, analyses both with the stub model
      // and compares the revised one with the earlier one on its page.
      name: "draft-comparison",
      testMatch: "draft-comparison.spec.ts",
      dependencies: ["workspace"],
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // Also after the workspace checks: it adds a project with 8 context documents and a long
      // contract analysed with the stub model, then measures the contract page with the CPU
      // throttled. No retries: a retry would hide a slow run, which is what it exists to catch.
      name: "contract-performance",
      testMatch: "contract-performance.spec.ts",
      dependencies: ["workspace"],
      retries: 0,
      use: { storageState: AUTH_STATE_PATH },
    },
    {
      // After sign-in: starts a second production server of the same build on 3103, enrolled in
      // the task pilot for the new owner (e2e/signed-in/task-server.ts), and saves a storage state
      // for it. Its teardown project stops the server once every project that needs it is done.
      name: "task-server",
      testMatch: "task-server.setup.ts",
      dependencies: ["sign-in"],
      teardown: "task-server-teardown",
      // Starting the server may take up to a minute.
      timeout: 120_000,
      use: {
        storageState: AUTH_STATE_PATH,
        baseURL: TASK_ORIGIN,
        trace: "off",
        screenshot: "off",
        video: "off",
      },
    },
    {
      name: "task-server-teardown",
      testMatch: "task-server.teardown.ts",
      use: { trace: "off", screenshot: "off", video: "off" },
    },
    {
      // Saved background tasks, against the 3103 server only: a task route called on 3100, whose
      // workers are off, could settle a run there. The stub model answers each task decision with
      // the script a spec registers under a token in the task's text (e2e/stub-task-mode.ts).
      // After the workspace checks, which expect an account without chats.
      name: "saved-tasks",
      testMatch: ["task-*.spec.ts", "calendar-settings.spec.ts"],
      dependencies: ["task-server", "workspace"],
      timeout: 180_000,
      use: { baseURL: TASK_ORIGIN, storageState: TASK_AUTH_STATE_PATH },
    },
    {
      // After the saved-task specs, which test the page without unified turns: starts the 3103
      // server again with CHAT_TASK_TURNS on. It needs the storage state task-server saved.
      name: "turn-server",
      testMatch: "turn-server.setup.ts",
      dependencies: ["task-server", "saved-tasks"],
      timeout: 120_000,
      use: {
        baseURL: TASK_ORIGIN,
        storageState: TASK_AUTH_STATE_PATH,
        trace: "off",
        screenshot: "off",
        video: "off",
      },
    },
    {
      // Unified turns: the stub model answers with the script a spec registers under a token in the
      // message (e2e/stub-turn-mode.ts, e2e/signed-in/turns.ts).
      name: "turns",
      testMatch: "turn-*.spec.ts",
      dependencies: ["turn-server"],
      timeout: 120_000,
      use: { baseURL: TASK_ORIGIN, storageState: TASK_AUTH_STATE_PATH },
    },
    {
      name: "sign-out",
      testMatch: "sign-out.spec.ts",
      dependencies: [
        "csp",
        "contract-notes",
        "print-brief",
        "account-export",
        "project-context",
        "saved-chat",
        "contract-analysis",
        "contract-chat",
        "clarify-decisions",
        "draft-comparison",
        "contract-performance",
        "saved-tasks",
        "turns",
      ],
      use: { storageState: AUTH_STATE_PATH },
    },
    // eslint-disable-next-line turbo/no-undeclared-env-vars
  ], process.env.E2E_SIGNED_IN_PART),
  webServer: {
    command: `bunx next start --hostname 127.0.0.1 --port ${E2E_PORT}`,
    url: `${SIGNED_IN_ORIGIN}/privacy`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: signedInServerEnv(signedInEnv()),
  },
});
