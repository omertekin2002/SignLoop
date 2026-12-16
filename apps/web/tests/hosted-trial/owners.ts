/**
 * Trial owners A-F (WP6 §3.4): WorkOS staging users created and deleted through `curl` with
 * `@file` headers and bodies, their sign-in on each deployment through Playwright, and the lookup
 * of their application IDs in the branch database.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { OWNERS } from "@/evals/hosted/metrics";
import { WEB_ROOT, writeJson, writePrivate, type Owner, type Profile, type TrialState } from "./config";
import type { SecretStore } from "./secrets";
import { curlFiles, exec, ToolError } from "./vercel";

const WORKOS_USERS = "https://api.workos.com/user_management/users";

export function ownerEmail(owner: Owner, trialId: string): string {
  return `signloop-trial-${owner.toLowerCase()}-${trialId}@example.org`;
}

export const passwordSecret = (owner: Owner) => `password-${owner.toLowerCase()}`;
export const sessionFile = (state: TrialState, profile: Profile, owner: Owner) =>
  join(state.paths.sessions, `${profile}-${owner.toLowerCase()}.json`);

/** The WorkOS header file (Authorization and Content-Type), written from the staging key. */
function headerFile(secrets: SecretStore): string {
  const name = "workos-header";
  if (!secrets.has(name)) {
    const key = secrets.read("workos-api-key");
    secrets.write(name, `Authorization: Bearer ${key}\nContent-Type: application/json\n`);
  }
  return secrets.path(name);
}

/** Creates the user with a verified e-mail; returns its WorkOS ID. */
export async function createWorkosUser(state: TrialState, secrets: SecretStore, owner: Owner): Promise<string> {
  const body = secrets.path(`workos-user-${owner.toLowerCase()}.json`);
  writePrivate(
    body,
    JSON.stringify({
      email: state.plan.owners[owner].email,
      password: secrets.read(passwordSecret(owner)),
      email_verified: true,
      first_name: "Trial",
      last_name: `Owner ${owner}`,
    }),
  );
  try {
    const response = await curlFiles({ method: "POST", url: WORKOS_USERS, headerFile: headerFile(secrets), dataFile: body });
    const id = (JSON.parse(response.body || "{}") as { id?: string }).id;
    if (response.status !== 201 || !id) throw new Error(`WorkOS answered ${response.status} creating owner ${owner}`);
    return id;
  } finally {
    rmSync(body, { force: true });
  }
}

export async function deleteWorkosUser(secrets: SecretStore, workosId: string): Promise<number> {
  if (!/^user_[0-9A-Za-z]+$/.test(workosId)) throw new RangeError("Not a WorkOS user ID");
  return (await curlFiles({ method: "DELETE", url: `${WORKOS_USERS}/${workosId}`, headerFile: headerFile(secrets) })).status;
}

export async function workosUserStatus(secrets: SecretStore, workosId: string): Promise<number> {
  if (!/^user_[0-9A-Za-z]+$/.test(workosId)) throw new RangeError("Not a WorkOS user ID");
  return (await curlFiles({ method: "GET", url: `${WORKOS_USERS}/${workosId}`, headerFile: headerFile(secrets) })).status;
}

/**
 * Signs owners in on one deployment through AuthKit's hosted page (`sign-in.spec.ts`). The
 * manifest names files only; the spec reads passwords and the bypass from them.
 */
export async function signIn(state: TrialState, secrets: SecretStore, profile: Profile, owners: readonly Owner[]) {
  const deployment = state.plan.deployments[profile];
  if (!deployment) throw new Error(`Profile ${profile} has no deployment`);
  const manifest = secrets.path("signin-manifest.json");
  writeJson(manifest, {
    origin: deployment.url,
    bypassFile: secrets.has("bypass") ? secrets.path("bypass") : null,
    entries: owners.map((owner) => ({
      owner,
      email: state.plan.owners[owner].email,
      passwordFile: secrets.path(passwordSecret(owner)),
      statePath: sessionFile(state, profile, owner),
    })),
  });
  try {
    const result = await exec(
      join(WEB_ROOT, "node_modules", ".bin", "playwright"),
      ["test", "--config", "tests/hosted-trial/playwright.config.ts"],
      { cwd: WEB_ROOT, env: { HOSTED_TRIAL_SIGNIN: manifest }, timeoutMs: 15 * 60_000 },
    );
    // The list reporter prints test titles (owner letters) only.
    if (result.code !== 0) throw new ToolError("playwright sign-in", result);
  } finally {
    rmSync(manifest, { force: true });
  }
}

/** The application IDs of the trial owners, from OWNER_IDS_BY_SUBJECT rows. */
export function mapOwnerIds(
  state: TrialState,
  rows: readonly { subject: string; userId: string }[],
): { ids: Partial<Record<Owner, string>>; unmapped: Owner[] } {
  const ids: Partial<Record<Owner, string>> = {};
  const unmapped: Owner[] = [];
  for (const owner of OWNERS) {
    const subject = state.plan.owners[owner].workosId;
    const matches = rows.filter((row) => row.subject === subject);
    if (!subject || matches.length !== 1) unmapped.push(owner);
    else ids[owner] = matches[0]!.userId;
  }
  return { ids, unmapped };
}

export function ownerIds(state: TrialState, owners: readonly Owner[] = OWNERS): string[] {
  return owners.map((owner) => {
    const id = state.plan.owners[owner].userId;
    if (!id) throw new Error(`Owner ${owner} has no application ID yet (run users ids)`);
    return id;
  });
}

/** The privacy needles (WP6 §4.6): canaries, application IDs, e-mail addresses, WorkOS IDs. */
export function needles(state: TrialState): string[] {
  const { plan } = state;
  const values = [
    ...Object.entries(plan.canaries).map(([kind, hex]) => `SLTRIAL-${kind}-${hex}`),
    ...OWNERS.flatMap((owner) => {
      const entry = plan.owners[owner];
      return [entry.email, entry.workosId, entry.userId];
    }),
  ];
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.length >= 8))];
}
