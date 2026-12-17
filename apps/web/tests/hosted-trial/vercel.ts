/**
 * Subprocesses of the hosted-trial driver (WP6 §7.4): `vercel`, the Workflow CLI, `git`, `gh` and
 * `curl`, always with an argv array (no shell), a minimal environment (`PATH`, `HOME`) and secrets
 * only through stdin or `@file` arguments, never in argv.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { DeploymentFacts } from "@/evals/hosted/guards";
import { REPO_ROOT, TRIAL_BRANCH, TRIAL_PROJECT, WEB_ROOT } from "./config";

export type ExecResult = { code: number; stdout: string; stderr: string };
export type ExecOptions = {
  cwd?: string;
  /** Sent on stdin (a secret value for `vercel env add`). */
  input?: string;
  timeoutMs?: number;
  /** Extra variables; never secrets (the trial passes secrets through files). */
  env?: Readonly<Record<string, string>>;
};

/** The child environment: only what the tools need to find themselves and their logins. */
export function minimalEnv(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env: Record<string, string> = { NO_COLOR: "1" };
  for (const name of ["PATH", "HOME", "LANG", "TZ", "XDG_RUNTIME_DIR"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...extra };
}

export function exec(command: string, args: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd ?? REPO_ROOT,
      // Next.js types make NODE_ENV required; the child gets only what minimalEnv lists.
      env: minimalEnv(options.env) as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    const timer = options.timeoutMs
      ? setTimeout(() => child.kill("SIGTERM"), options.timeoutMs)
      : null;
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    child.stdin.end(options.input ?? "");
  });
}

/** A failed subprocess, named by its tool and subcommand only (never its full argv). */
export class ToolError extends Error {
  constructor(tool: string, readonly result: ExecResult) {
    super(`${tool} exited with ${result.code}: ${result.stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 400)}`);
  }
}

async function ok(tool: string, result: Promise<ExecResult>): Promise<string> {
  const done = await result;
  if (done.code !== 0) throw new ToolError(tool, done);
  return done.stdout;
}

// --- git and gh -------------------------------------------------------------------------------

export const git = (args: readonly string[]) => ok(`git ${args[0]}`, exec("git", args, { cwd: REPO_ROOT }));

export async function gitFacts() {
  const [porcelain, files, head, branchHead] = await Promise.all([
    git(["status", "--porcelain"]),
    git(["ls-files"]),
    git(["rev-parse", "HEAD"]),
    git(["rev-parse", `refs/remotes/origin/${TRIAL_BRANCH}`]).catch(() => ""),
  ]);
  return {
    porcelain,
    files: files.split("\n").filter(Boolean),
    head: head.trim(),
    branchHead: branchHead.trim(),
  };
}

/** Migration files of a commit, for `newestMigration`. */
export async function migrationsAt(sha: string): Promise<string[]> {
  return (await git(["ls-tree", "--name-only", sha, "apps/web/db/migrations/"])).split("\n").filter(Boolean);
}

/** Whether a file exists at a commit (`git ls-tree`), e.g. a route the trial commit ships. */
export async function fileAtCommit(sha: string, path: string): Promise<boolean> {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new RangeError("Not a commit SHA");
  return (await git(["ls-tree", "--name-only", sha, "--", path])).split("\n").some((line) => line.trim() === path);
}

export type PullRequestFacts = { number: number; isDraft: boolean; createdAt: string };

/** Open pull requests for the branch, with whether each is a draft and when it was opened. */
export async function openPullRequests(): Promise<PullRequestFacts[]> {
  const out = await ok(
    "gh pr list",
    exec("gh", ["pr", "list", "--head", TRIAL_BRANCH, "--state", "open", "--json", "number,isDraft,createdAt"], { cwd: REPO_ROOT }),
  );
  return (JSON.parse(out) as Partial<PullRequestFacts>[]).filter(
    (pr): pr is PullRequestFacts => typeof pr.number === "number" && typeof pr.isDraft === "boolean" && typeof pr.createdAt === "string",
  );
}

// --- vercel -----------------------------------------------------------------------------------

export function vercel(args: readonly string[], options: ExecOptions = {}) {
  return exec("vercel", [...args, "--no-color"], { cwd: REPO_ROOT, timeoutMs: 15 * 60_000, ...options });
}

/** The linked project (`.vercel/project.json` at the repository root). */
export function linkedProject() {
  const raw = JSON.parse(readFileSync(join(REPO_ROOT, ".vercel", "project.json"), "utf8")) as {
    projectId?: string;
    orgId?: string;
    projectName?: string;
  };
  if (raw.projectName !== TRIAL_PROJECT || !raw.projectId || !raw.orgId)
    throw new Error(`The repository must be linked to the Vercel project ${TRIAL_PROJECT}`);
  return { name: TRIAL_PROJECT as typeof TRIAL_PROJECT, id: raw.projectId, orgId: raw.orgId };
}

/** Adds or overwrites a branch-scoped Preview variable; the value goes through stdin. */
export async function envAdd(name: string, value: string, options: { sensitive: boolean }) {
  await ok(
    "vercel env add",
    vercel(
      [
        "env", "add", name, "preview", "--git-branch", TRIAL_BRANCH, "--force",
        options.sensitive ? "--sensitive" : "--no-sensitive",
      ],
      { input: value },
    ),
  );
}

export async function envRemove(name: string) {
  const result = await vercel(["env", "remove", name, "preview", TRIAL_BRANCH, "--yes"]);
  // Removing a variable that is not set is not a failure.
  if (result.code !== 0 && !/not found|does not exist|no environment variable/i.test(result.stderr))
    throw new ToolError("vercel env remove", result);
}

/** Names of the branch-scoped Preview variables (values are never read). */
export async function envNames(): Promise<string[]> {
  const out = await ok("vercel env list", vercel(["env", "list", "preview", TRIAL_BRANCH, "--json"]));
  const parsed = JSON.parse(out) as { envs?: { key?: string; gitBranch?: string | null }[] } | { key?: string }[];
  const rows = Array.isArray(parsed) ? parsed : (parsed.envs ?? []);
  return rows
    .filter((row) => !("gitBranch" in row) || row.gitBranch === TRIAL_BRANCH)
    .map((row) => row.key)
    .filter((key): key is string => typeof key === "string")
    .sort();
}

/** Names of every Preview variable (H0 item 9 looks for LANGFUSE_*). */
export async function previewEnvNames(): Promise<string[]> {
  const out = await ok("vercel env list", vercel(["env", "list", "preview", "--json"]));
  const parsed = JSON.parse(out) as { envs?: { key?: string }[] } | { key?: string }[];
  const rows = Array.isArray(parsed) ? parsed : (parsed.envs ?? []);
  return rows.map((row) => row.key).filter((key): key is string => typeof key === "string");
}

/**
 * Pulls variables into `file` (inside the private secrets directory) and returns the named
 * values only; the pulled file is deleted at once.
 */
export async function pullNamed(
  file: string,
  names: readonly string[],
  target: { environment: "preview" | "production"; gitBranch?: string } | { deployment: string },
  read: (file: string, name: string) => string | null,
): Promise<Record<string, string | null>> {
  const args =
    "deployment" in target
      ? ["env", "pull", file, "--id", target.deployment, "--yes"]
      : [
          "env", "pull", file, `--environment=${target.environment}`, "--yes",
          ...(target.gitBranch ? [`--git-branch=${target.gitBranch}`] : []),
        ];
  try {
    await ok("vercel env pull", vercel(args));
    return Object.fromEntries(names.map((name) => [name, read(file, name)]));
  } finally {
    rmSync(file, { force: true });
  }
}

const InspectJson = z
  .object({
    id: z.string(),
    url: z.string().optional(),
    name: z.string().optional(),
    target: z.string().nullable().optional(),
    readyState: z.string().optional(),
    state: z.string().optional(),
    createdAt: z.union([z.number(), z.string()]).optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
    gitSource: z.object({ ref: z.string().optional(), sha: z.string().optional() }).loose().optional(),
    project: z.object({ name: z.string().optional() }).loose().optional(),
    errorMessage: z.string().nullable().optional(),
  })
  .loose();

/** `vercel api /v13/deployments/<id-or-host>`, reduced to the facts `guards.checkDeployment` reads.
 * (`vercel inspect --json` in CLI 64.5 omits `meta`, so git ref and SHA come from the API.) */
export async function inspect(urlOrId: string): Promise<DeploymentFacts & { url: string; createdAt: string; error: string | null }> {
  const idOrHost = urlOrId.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const raw = InspectJson.parse(await api(`/v13/deployments/${encodeURIComponent(idOrHost)}`));
  const meta = raw.meta ?? {};
  const created = raw.createdAt ?? Date.now();
  return {
    id: raw.id,
    project: raw.project?.name ?? raw.name ?? "",
    target: raw.target ?? null,
    ref: typeof meta.githubCommitRef === "string" ? meta.githubCommitRef : (raw.gitSource?.ref ?? null),
    sha: typeof meta.githubCommitSha === "string" ? meta.githubCommitSha : (raw.gitSource?.sha ?? null),
    readyState: raw.readyState ?? raw.state ?? null,
    url: raw.url ? (raw.url.startsWith("http") ? raw.url : `https://${raw.url}`) : "",
    createdAt: new Date(typeof created === "number" ? created : Date.parse(created)).toISOString(),
    error: raw.errorMessage ?? null,
  };
}

/** Rebuilds a deployment for Preview with the branch's current variables; returns its URL. */
export async function redeploy(urlOrId: string): Promise<string> {
  const done = await vercel(["redeploy", urlOrId, "--target", "preview"], { timeoutMs: 40 * 60_000 });
  if (done.code !== 0) throw new ToolError("vercel redeploy", done);
  const url = `${done.stdout}\n${done.stderr}`.split(/\s+/).find((token) => /^https:\/\/[^\s]+\.vercel\.app\/?$/.test(token));
  if (!url) throw new Error("vercel redeploy printed no deployment URL");
  return url.replace(/\/$/, "");
}

export async function removeDeployment(id: string) {
  await ok("vercel remove", vercel(["remove", id, "--yes"]));
}

/** The gateway's Vercel project, whose preview of the same push teardown also removes. */
export const GATEWAY_PROJECT = "signloop-chat-api";

/**
 * `vercel list <project> --meta githubCommitRef=<branch> --json` (raw), every deployment Vercel
 * built from the branch in one project, newest first (up to 100).
 */
export async function branchDeploymentListing(projectName: string, scope: string): Promise<unknown> {
  if (projectName !== TRIAL_PROJECT && projectName !== GATEWAY_PROJECT) throw new RangeError("Not a trial project");
  return JSON.parse(
    await ok(
      "vercel list",
      vercel([
        "list", projectName, "--meta", `githubCommitRef=${TRIAL_BRANCH}`, "--json", "--limit", "100", "--scope", scope,
      ]),
    ),
  );
}

/** `vercel api <path>` (GET), parsed as JSON. */
export async function api(path: string): Promise<unknown> {
  return JSON.parse(await ok("vercel api", vercel(["api", path, "--raw"])));
}

/** Runtime logs (`requests: false`) or CDN request records of one deployment since `since`. */
export async function logs(deployment: string, since: string, requests = false): Promise<string> {
  return ok(
    "vercel logs",
    vercel([
      "logs", ...(requests ? ["requests"] : []), "--deployment", deployment, "--since", since,
      "--json", "--limit", "10000",
    ]),
  );
}

/** Month-to-date usage (`vercel usage --json`), raw. */
export async function usage(): Promise<unknown> {
  return JSON.parse(await ok("vercel usage", vercel(["usage", "--json"])));
}

/** Whether a Sandbox of this name still exists in the linked project (stopped ones included);
 * a machine the app removed is not listed (the CLI's view of `Sandbox.get` → 404). */
export async function sandboxExists(name: string, project: { id: string; orgId: string }): Promise<boolean> {
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(name)) throw new RangeError("Not a Sandbox name");
  // `vercel sandbox list` rejects the global `--no-color` flag that `vercel()` appends.
  const result = await exec("vercel", ["sandbox", "list", "--all", "--name-prefix", name, "--project", project.id, "--scope", project.orgId]);
  if (result.code !== 0) throw new ToolError("vercel sandbox list", result);
  return result.stdout.split(/\s+/).includes(name);
}

// --- Workflow CLI -----------------------------------------------------------------------------

const WORKFLOW_BIN = join(WEB_ROOT, "node_modules", ".bin", "workflow");

/** The Workflow CLI against the Vercel backend of this project's Preview environment. */
export function workflow(args: readonly string[], project: { id: string; orgId: string }) {
  if (!existsSync(WORKFLOW_BIN)) throw new Error("The Workflow CLI is not installed in apps/web");
  return exec(
    WORKFLOW_BIN,
    [...args, "--backend", "vercel", "--env", "preview", "--project", project.id, "--team", project.orgId],
    { cwd: WEB_ROOT, timeoutMs: 5 * 60_000 },
  );
}

export async function workflowJson(args: readonly string[], project: { id: string; orgId: string }): Promise<unknown> {
  return JSON.parse(await ok(`workflow ${args[0]}`, workflow([...args, "--json"], project)));
}

export async function workflowCancel(runId: string, project: { id: string; orgId: string }) {
  if (!/^wrun_[0-9A-Za-z]+$/.test(runId)) throw new RangeError("Not a Workflow run ID");
  await ok("workflow cancel", workflow(["cancel", runId, "--yes"], project));
}

// --- curl with @file --------------------------------------------------------------------------

/** `curl` with headers and body from private files, so no secret reaches argv (WP6 §3.4). */
export async function curlFiles(options: {
  method: "GET" | "POST" | "DELETE";
  url: string;
  headerFile: string;
  dataFile?: string;
}): Promise<{ status: number; body: string }> {
  const result = await exec("curl", [
    "--silent", "--show-error", "--max-time", "60",
    "--request", options.method,
    "--header", `@${options.headerFile}`,
    ...(options.dataFile ? ["--data", `@${options.dataFile}`] : []),
    "--write-out", "\n%{http_code}",
    options.url,
  ]);
  if (result.code !== 0) throw new ToolError("curl", result);
  const at = result.stdout.lastIndexOf("\n");
  return { status: Number(result.stdout.slice(at + 1)), body: result.stdout.slice(0, at) };
}
