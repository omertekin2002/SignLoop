/**
 * The hosted-trial driver (WP6 §7.4, program §9). Run it from apps/web as
 *
 *   bun --no-env-file run trial:hosted <subcommand> [options]
 *
 * Subcommands: prepare | rc [--write-key --reviewer <name>] | deploy --profile <p> | users [create|sign-in|ids]
 * | preflight [--dry-run [--fixtures <dir>]] | scenario <code> | pi [--once|--watch|--local] | report
 * | adjudicate --file <json> | exclude --run <id> --reason <text> | allowance [record --from <json>|show]
 * | sweep --profile <p> | teardown | status.
 *
 * It refuses to start when an env file was loaded or a production-style variable is set, and it
 * keeps every secret in mode-600 files under ~/.local/state/signloop-trials/<trialId>/secrets/.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { BLOB_PREFIX } from "@/evals/hosted/guards";
import { ADJUDICATIONS, ADJUDICATORS, OWNERS, PROFILES, RunRecord } from "@/evals/hosted/metrics";
import { LiveSpecs, RESERVE, TRIAL_CANDIDATES, inaccessibleUrl } from "@/evals/hosted/specs";
import liveSpecsJson from "@/evals/hosted/live-specs.json";
import { loadAllowance, recordSnapshot, Snapshot, teamFromVercelUsage } from "./allowance";
import {
  checkState,
  CURRENT_FILE,
  currentTrialId,
  defaultConsent,
  DRIVER_MESSAGES,
  ensurePrivateDir,
  envFileNames,
  isRefusal,
  launcherArgv,
  P1_SHA,
  Plan,
  PLANNED,
  PROFILE_SPECS,
  profileVariables,
  readJson,
  savePlan,
  startupRefusal,
  STATE_ROOT,
  statePaths,
  TRIAL_BRANCH,
  WEB_ROOT,
  writeJson,
  writePrivate,
  Consent,
  type Owner,
  type Profile,
  type VarValue,
} from "./config";
import {
  enforce,
  FIRECRAWL_MONTH,
  gateDeployment,
  gateScenario,
  loadContext,
  optionString,
  readerGate,
  Refused,
  SCENARIO_CODES,
  type Options,
  type ScenarioCode,
  type TrialContext,
} from "./context";
import { openForLookup } from "./db";
import { createWorkosUser, mapOwnerIds, ownerIds, passwordSecret, signIn } from "./owners";
import { conformance, firecrawlCredits, firecrawlRead, jinaRead, type ReaderRead } from "./readers";
import { generateSecret, randomHex, readEnvValue, SecretStore } from "./secrets";
import * as report from "./report";
import * as h0 from "./scenarios/h0";
import * as h0b from "./scenarios/h0b";
import * as h1 from "./scenarios/h1";
import * as h2 from "./scenarios/h2";
import * as h3 from "./scenarios/h3";
import * as h4 from "./scenarios/h4";
import * as h5 from "./scenarios/h5";
import * as h6 from "./scenarios/h6";
import * as h6l from "./scenarios/h6l";
import * as h7 from "./scenarios/h7";
import * as h8 from "./scenarios/h8";
import * as h9 from "./scenarios/h9";
import * as h10 from "./scenarios/h10";
import * as l from "./scenarios/l";
import * as pi from "./scenarios/pi";
import * as teardown from "./scenarios/teardown";
import {
  api,
  envAdd,
  envNames,
  envRemove,
  git,
  gitFacts,
  inspect,
  linkedProject,
  pullNamed,
  redeploy,
  usage,
} from "./vercel";

// --- arguments --------------------------------------------------------------------------------

function parse(argv: readonly string[]): { positional: string[]; options: Options } {
  const positional: string[] = [];
  const options: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split("=", 2) as [string, string | undefined];
    const next = argv[i + 1];
    if (inline !== undefined) options[name] = inline;
    else if (next !== undefined && !next.startsWith("--")) {
      options[name] = next;
      i++;
    } else options[name] = true;
  }
  return { positional, options };
}

const USAGE = `Usage: bun --no-env-file run trial:hosted <subcommand> [options]
  prepare [--p2 <sha>] [--trial-id <8 hex>]      state directory, credentials, secrets, plan.json, consent.json
  rc [--write-key --reviewer <name>]             reader conformance (<= 30 Firecrawl credits), rc.json, the key
  deploy --profile <p> [--from <url>|--url <url>] [--firecrawl-blank invalid]
  users [create | sign-in --profile <p> [--owners ABCDEF] | ids]
  preflight [--dry-run [--fixtures <dir>]]       H0 (the dry run needs no state, network or database)
  scenario <${Object.keys(SCENARIO_CODES).join("|")}> [options]
  pi [--once | --watch | --local]                privacy inspection
  report                                         summary.json and summary.md
  adjudicate --file <json>                       label defects (F13)
  exclude --run <id> --reason <text>             record a sample as excluded
  allowance [record --from <json> | show]        allowance snapshots (owner step O-2)
  sweep --profile <p>                            one recovery sweep (refused with foreign active runs)
  teardown [--keep-secrets]                      WP6 §11.2, each item verified
  status`;

// --- prepare ----------------------------------------------------------------------------------

/** The project's automation bypass secret, read once from the Vercel API into a private file
 * (WP6 §3.4); `vercel curl` creates one for the linked project when none exists yet. */
async function refreshBypass(secrets: SecretStore, projectId: string) {
  if (secrets.has("bypass")) return;
  const info = (await api(`/v9/projects/${projectId}`)) as { protectionBypass?: Record<string, { scope?: string }> };
  const bypass = Object.entries(info.protectionBypass ?? {}).find(([, v]) => v.scope === "automation-bypass")?.[0];
  if (bypass) secrets.write("bypass", bypass);
  else console.log("No automation bypass yet: run `vercel curl /` once against a trial deployment; deploy reads it then.");
}

async function prepare(options: Options) {
  const trialId = optionString(options, "trial-id") ?? randomHex(8);
  if (!/^[0-9a-f]{8}$/.test(trialId)) throw new Error("--trial-id is 8 lowercase hex characters");
  const paths = statePaths(join(STATE_ROOT, trialId));
  if (existsSync(paths.dir)) throw new Error(`Trial ${trialId} already exists`);
  ensurePrivateDir(STATE_ROOT);
  ensurePrivateDir(paths.dir);
  enforce(checkState(paths.dir));
  const secrets = new SecretStore(paths.secrets);
  const envLocal = join(WEB_ROOT, ".env.local");

  const workosKey = readEnvValue(envLocal, "WORKOS_API_KEY");
  if (!workosKey?.startsWith("sk_test_")) throw new Refused({ code: "workosKey", message: DRIVER_MESSAGES.workosKey });
  secrets.write("workos-api-key", workosKey);
  const clientId = readEnvValue(envLocal, "WORKOS_CLIENT_ID");
  secrets.importFromEnvFile(envLocal, "JINA_API_KEY", "jina-api-key");
  if (!secrets.importFromEnvFile(envLocal, "FIRECRAWL_API_KEY", "firecrawl-api-key"))
    throw new Refused({ code: "missingSecret", message: DRIVER_MESSAGES.missingSecret("firecrawl-api-key") });

  const preview = await pullNamed(
    secrets.path("preview.env"),
    ["WORKOS_CLIENT_ID", "BLOB_READ_WRITE_TOKEN", "PRIMARY_LLM_MODEL"],
    { environment: "preview" },
    readEnvValue,
  );
  if (!clientId || preview.WORKOS_CLIENT_ID !== clientId)
    throw new Refused({ code: "workosClient", message: DRIVER_MESSAGES.workosClient });
  if (!preview.BLOB_READ_WRITE_TOKEN) throw new Refused({ code: "missingSecret", message: DRIVER_MESSAGES.missingSecret("blob-token") });
  secrets.write("blob-token", preview.BLOB_READ_WRITE_TOKEN);
  const production = await pullNamed(secrets.path("production.env"), ["POSTGRES_URL"], { environment: "production" }, readEnvValue);
  if (!production.POSTGRES_URL) throw new Error("Production's POSTGRES_URL host could not be read");
  // Only the host is kept, for checkDbHost; production's credentials are never stored.
  secrets.write("production-db-host", new URL(production.POSTGRES_URL).hostname);

  for (const name of ["dispatch-secret", "cron-secret", "approval-secret", "operator-secret"]) secrets.write(name, generateSecret());
  for (const owner of OWNERS) secrets.write(passwordSecret(owner), generateSecret(24));

  const project = linkedProject();
  await refreshBypass(secrets, project.id);

  const now = new Date();
  const p2 = optionString(options, "p2") ?? (await git(["rev-parse", "HEAD"])).trim();
  const hex = () => randomHex(16);
  const plan: Plan = {
    schema: 1,
    trialId,
    createdAt: now.toISOString(),
    project,
    branch: TRIAL_BRANCH,
    commits: { p1: P1_SHA, p2 },
    prefix: `trial-${trialId}`,
    primaryModel: preview.PRIMARY_LLM_MODEL || "primary",
    firecrawlBlank: " ",
    canaries: { REQ: hex(), STEER: hex(), DOC: hex(), CHAT: hex() },
    owners: Object.fromEntries(
      OWNERS.map((o) => [o, { email: `signloop-trial-${o.toLowerCase()}-${trialId}@example.org`, workosId: null, userId: null }]),
    ) as Plan["owners"],
    deployments: {},
    gatewayDeployments: [],
    deploymentHistory: [],
    planned: PLANNED,
    pullRequest: null,
  };
  if (!BLOB_PREFIX.test(plan.prefix)) throw new Error("Bad trial prefix");
  writeJson(paths.plan, Plan.parse(plan));
  const consentFile = optionString(options, "consent");
  writeJson(paths.consent, Consent.parse(consentFile ? readJson(consentFile) : defaultConsent(now)));
  writePrivate(CURRENT_FILE, `${trialId}\n`);
  console.log(`Prepared trial ${trialId}. Review consent.json before any block.`);
}

// --- rc ---------------------------------------------------------------------------------------

async function rc(ctx: TrialContext, options: Options) {
  enforce(gateScenario(ctx.state.consent, "RC", new Date()));
  const jinaKey = ctx.secrets.readOptional("jina-api-key");
  const firecrawlKey = ctx.secrets.read("firecrawl-api-key");
  const live = LiveSpecs.parse(liveSpecsJson);
  const before = await firecrawlCredits(firecrawlKey);
  recordSnapshot(ctx.state, { at: new Date().toISOString(), source: "firecrawl-api", team: { firecrawlCredits: FIRECRAWL_MONTH - before } });

  ensurePrivateDir(ctx.paths.rcSnapshots);
  const jina: ReaderRead[] = [];
  for (const page of [...TRIAL_CANDIDATES, ...RESERVE]) {
    const read = await jinaRead(page.url, jinaKey);
    jina.push(read);
    if (read.content) writePrivate(join(ctx.paths.rcSnapshots, `${page.host}.jina.md`), read.content);
  }
  const firecrawl: ReaderRead[] = [];
  for (const page of TRIAL_CANDIDATES.slice(0, 5)) {
    const read = await firecrawlRead(page.url, firecrawlKey);
    firecrawl.push(read);
    if (read.content) writePrivate(join(ctx.paths.rcSnapshots, `${page.host}.firecrawl.md`), read.content);
  }
  // R-1: an origin 404 and the unreachable page through both readers.
  const missing = `https://semver.org/no-such-page-${randomHex(8)}`;
  const unreachable = inaccessibleUrl(ctx.plan.trialId);
  const probes = [
    await jinaRead(missing, jinaKey),
    await firecrawlRead(missing, firecrawlKey),
    await jinaRead(unreachable, jinaKey),
    await firecrawlRead(unreachable, firecrawlKey),
  ];
  // F14: 8 concurrent scrapes of distinct candidates.
  const burst = await Promise.all(TRIAL_CANDIDATES.map((page) => firecrawlRead(page.url, firecrawlKey)));
  const after = await firecrawlCredits(firecrawlKey);
  const summary = (read: ReaderRead) => ({
    reader: read.reader, url: read.url, httpStatus: read.httpStatus, ok: read.ok, originStatus: read.originStatus,
    warning: read.warning, digest: read.digest, characters: read.content.length, ms: Math.round(read.ms), error: read.error,
  });
  const results = conformance([...jina, ...firecrawl], live.pages);
  const firecrawlNotFound = probes[1]!;
  const rcJson = {
    at: new Date().toISOString(),
    jina: jina.map(summary),
    firecrawl: firecrawl.map(summary),
    conformance: results,
    r1: {
      probes: probes.map(summary),
      confirmed: firecrawlNotFound.ok && (firecrawlNotFound.originStatus ?? 0) >= 400,
    },
    f14: { reads: burst.map(summary), throttled: burst.filter((r) => r.httpStatus === 429).length },
    credits: { before, after, spent: before - after },
  };
  writeJson(ctx.paths.rc, rcJson);
  ctx.log("rc", { spent: before - after, r1: rcJson.r1.confirmed, throttled: rcJson.f14.throttled });
  enforce(readerGate(results));

  const today = new Date().toISOString().slice(0, 10);
  const candidate = {
    schema: 1 as const,
    status: "provisional" as const,
    reviewedBy: null,
    note: `Candidate key from RC ${today}: facts checked in the first 12,000 characters of Jina's markdown; snapshots in the trial's rc/ folder.`,
    pages: live.pages.map((page) => {
      const read = jina.find((r) => r.url === page.url);
      return { ...page, digest: read?.digest ?? null, date: read?.digest ? today : null };
    }),
  };
  writeJson(ctx.paths.candidateKey, LiveSpecs.parse(candidate));
  console.log(`RC done: ${before - after} Firecrawl credits spent; R-1 ${rcJson.r1.confirmed ? "confirmed (build U7.4b)" : "not confirmed"}.`);
  if (options["write-key"]) {
    const reviewer = optionString(options, "reviewer");
    if (!reviewer || !["gemini-4-neon", "gpt-6.3-astra", "owner"].includes(reviewer))
      throw new Error("--write-key needs --reviewer gemini-4-neon|gpt-6.3-astra|owner (the key is reviewed against the snapshots)");
    const frozen = LiveSpecs.parse({ ...candidate, status: "frozen", reviewedBy: reviewer, note: `${candidate.note} Reviewed by ${reviewer}.` });
    writeFileSync(join(WEB_ROOT, "evals", "hosted", "live-specs.json"), `${JSON.stringify(frozen, null, 2)}\n`);
    console.log("Wrote evals/hosted/live-specs.json (frozen); commit it after the review.");
  }
}

// --- deploy -----------------------------------------------------------------------------------

function resolveValue(ctx: TrialContext, value: VarValue): { value: string; sensitive: boolean } {
  if ("secret" in value) return { value: ctx.secrets.read(value.secret), sensitive: true };
  if ("owners" in value) return { value: ownerIds(ctx.state, value.owners).join(","), sensitive: false };
  if ("firecrawlBlank" in value) return { value: ctx.plan.firecrawlBlank, sensitive: false };
  if (value.literal === "<prefix>") return { value: ctx.plan.prefix, sensitive: false };
  if (value.literal === "<primaryModel>") return { value: ctx.plan.primaryModel, sensitive: false };
  return { value: value.literal, sensitive: false };
}

async function waitReady(url: string) {
  for (let i = 0; i < 120; i++) {
    const facts = await inspect(url);
    if (facts.readyState === "READY" || facts.readyState === "ERROR" || facts.readyState === "CANCELED") return facts;
    await new Promise((resolve) => setTimeout(resolve, 20_000));
  }
  return inspect(url);
}

async function deploy(ctx: TrialContext, options: Options) {
  const profile = z.enum(PROFILES).parse(optionString(options, "profile"));
  const spec = PROFILE_SPECS[profile];
  await refreshBypass(ctx.secrets, ctx.plan.project.id);
  if (optionString(options, "firecrawl-blank") === "invalid") {
    ctx.plan.firecrawlBlank = "invalid-trial-key";
    savePlan(ctx.state);
  }
  const git = await gitFacts();
  const expected = spec.commit === "p1" ? ctx.plan.commits.p1 : ctx.plan.commits.p2;
  let url: string;
  const set: string[] = [];
  /** Every deployment the driver touches is recorded before anything else, so teardown finds it. */
  const remember = (id: string) => {
    if (ctx.plan.deploymentHistory.includes(id)) return;
    ctx.plan.deploymentHistory.push(id);
    savePlan(ctx.state);
  };
  if (!spec.redeploy) {
    url = optionString(options, "url") ?? "";
    if (!url) throw new Error(`deploy --profile ${profile} records the git deployment of the trial commit: pass --url`);
  } else {
    const from = optionString(options, "from") ?? (spec.commit === "p2" ? ctx.plan.deployments.p0?.url : undefined);
    if (!from) throw new Error(`deploy --profile ${profile} needs --from <the commit's git deployment URL>`);
    // The source (P1's or P2's git deployment) is a preview of the branch too.
    remember((await inspect(from)).id);
    const present = new Set(await envNames());
    for (const [name, value] of Object.entries(profileVariables(profile))) {
      if (value === null) {
        if (present.has(name)) await envRemove(name);
        continue;
      }
      const resolved = resolveValue(ctx, value);
      await envAdd(name, resolved.value, { sensitive: resolved.sensitive });
      set.push(name);
    }
    url = await redeploy(from);
  }
  remember((await inspect(url)).id);
  const facts = await waitReady(url);
  enforce(gateDeployment(facts, { sha: expected, branchHead: git.branchHead, trialSha: ctx.plan.commits.p2 }));
  ctx.plan.deployments[profile] = { id: facts.id, url: facts.url || url, sha: expected, createdAt: facts.createdAt, variables: set.sort() };
  savePlan(ctx.state);
  ctx.log("deploy", { profile, deployment: facts.id, variables: set.length });
  console.log(`Profile ${profile}: ${facts.id} READY with ${set.length} branch variables.`);
}

// --- users ------------------------------------------------------------------------------------

async function users(ctx: TrialContext, step: string | undefined, options: Options) {
  if (!step || step === "create") {
    for (const owner of OWNERS) {
      if (ctx.plan.owners[owner].workosId) continue;
      ctx.plan.owners[owner].workosId = await createWorkosUser(ctx.state, ctx.secrets, owner);
      savePlan(ctx.state);
      ctx.log("users.create", { owner });
    }
  }
  if (!step || step === "sign-in") {
    const profile = z.enum(PROFILES).parse(optionString(options, "profile") ?? "p0");
    const owners = [...(optionString(options, "owners") ?? OWNERS.join(""))].filter((o): o is Owner =>
      (OWNERS as readonly string[]).includes(o),
    );
    await signIn(ctx.state, ctx.secrets, profile, owners);
    ctx.log("users.sign-in", { profile, owners: owners.join("") });
  }
  if (!step || step === "ids") {
    if (!ctx.secrets.has("branch-db-url")) {
      const p0 = ctx.deployment("p0");
      const pulled = await pullNamed(ctx.secrets.path("branch.env"), ["POSTGRES_URL"], { deployment: p0.id }, readEnvValue).catch(
        () => ({ POSTGRES_URL: null }),
      );
      const host = pulled.POSTGRES_URL ? new URL(pulled.POSTGRES_URL).hostname.replace(/-pooler\./, ".") : null;
      if (pulled.POSTGRES_URL && host !== ctx.secrets.read("production-db-host").replace(/-pooler\./, "."))
        ctx.secrets.write("branch-db-url", pulled.POSTGRES_URL);
      else
        throw new Error(
          `Owner step O-1: copy the branch's pooled connection string into ${ctx.secrets.path("branch-db-url")} (mode 600), then rerun users ids.`,
        );
    }
    const lookup = openForLookup(ctx.secrets);
    if (isRefusal(lookup)) throw new Refused(lookup);
    try {
      const subjects = OWNERS.map((o) => ctx.plan.owners[o].workosId).filter((s): s is string => Boolean(s));
      const { ids, unmapped } = mapOwnerIds(ctx.state, await lookup.ownerIdsBySubject(subjects));
      for (const owner of OWNERS) if (ids[owner]) ctx.plan.owners[owner].userId = ids[owner]!;
      savePlan(ctx.state);
      for (const owner of unmapped) console.log(DRIVER_MESSAGES.ownerMapping(owner));
      if (unmapped.length) process.exitCode = 2;
    } finally {
      await lookup.close();
    }
  }
}

// --- records, allowance, status ---------------------------------------------------------------

const Adjudications = z.array(
  z.object({
    runId: z.uuid(),
    index: z.number().int().nonnegative(),
    label: z.enum(ADJUDICATIONS),
    by: z.enum(ADJUDICATORS),
    reason: z.string().min(1).max(300),
  }),
);

function adjudicate(ctx: TrialContext, options: Options) {
  const file = optionString(options, "file");
  if (!file) throw new Error("adjudicate --file <json>");
  const labels = Adjudications.parse(readJson(file));
  for (const record of ctx.records()) {
    const mine = labels.filter((l) => l.runId === record.runId);
    if (!mine.length || !record.grade) continue;
    for (const label of mine) {
      const defect = record.grade.defects[label.index];
      if (defect) defect.adjudication = { label: label.label, by: label.by, reason: label.reason };
    }
    ctx.saveRecord(RunRecord.parse(record));
  }
}

function exclude(ctx: TrialContext, options: Options) {
  const runId = optionString(options, "run");
  const reason = optionString(options, "reason");
  if (!runId || !reason) throw new Error("exclude --run <id> --reason <text>");
  const record = ctx.records().find((r) => r.runId === runId);
  if (!record) throw new Error(`No record for run ${runId}`);
  ctx.saveRecord({ ...record, state: "excluded", exclusion: reason.slice(0, 300) });
}

async function allowance(ctx: TrialContext, step: string | undefined, options: Options) {
  if (step === "record") {
    const from = optionString(options, "from");
    if (from) recordSnapshot(ctx.state, Snapshot.parse({ at: new Date().toISOString(), ...(readJson(from) as object) }));
    if (options["vercel-usage"])
      recordSnapshot(ctx.state, { at: new Date().toISOString(), source: "vercel-usage", team: teamFromVercelUsage(await usage()) });
    const remaining = await firecrawlCredits(ctx.secrets.read("firecrawl-api-key"));
    recordSnapshot(ctx.state, { at: new Date().toISOString(), source: "firecrawl-api", team: { firecrawlCredits: FIRECRAWL_MONTH - remaining } });
  }
  console.log(JSON.stringify(loadAllowance(ctx.state), null, 2));
}

function status(ctx: TrialContext) {
  const { plan } = ctx;
  const records = ctx.records();
  console.log(`Trial ${plan.trialId} (created ${plan.createdAt}); P1 ${plan.commits.p1.slice(0, 7)}, P2 ${plan.commits.p2.slice(0, 7)}; prefix ${plan.prefix}`);
  for (const [profile, deployment] of Object.entries(plan.deployments))
    console.log(`  ${profile.padEnd(10)} ${deployment?.id} ${deployment?.sha.slice(0, 7)} (${deployment?.variables.length} variables)`);
  console.log(`  owners: ${OWNERS.map((o) => `${o}${plan.owners[o].workosId ? "+" : "-"}${plan.owners[o].userId ? "+" : "-"}`).join(" ")} (created, mapped)`);
  const byScenario = new Map<string, number>();
  for (const record of records) byScenario.set(record.scenario, (byScenario.get(record.scenario) ?? 0) + 1);
  console.log(`  records: ${[...byScenario].map(([s, n]) => `${s}=${n}`).join(" ") || "none"}`);
  console.log(`  allowance snapshots: ${loadAllowance(ctx.state).snapshots.length}`);
}

// --- scenarios --------------------------------------------------------------------------------

const SCENARIO_RUNNERS: Record<ScenarioCode, (ctx: TrialContext, options: Options) => Promise<void>> = {
  h0b: h0b.run,
  h1: h1.run,
  h2: h2.run,
  h3: h3.run,
  h4: h4.run,
  h5: h5.run,
  h6: h6.run,
  h6l: h6l.run,
  h7a: (ctx, options) => h7.run(ctx, { ...options, part: "a" }),
  h7b: (ctx, options) => h7.run(ctx, { ...options, part: "b" }),
  h7c: (ctx, options) => h7.run(ctx, { ...options, part: "c" }),
  h8: h8.run,
  h9: h9.run,
  h10: h10.run,
  l1: (ctx, options) => l.run(ctx, { ...options, tier: "L1" }),
  l2: (ctx, options) => l.run(ctx, { ...options, tier: "L2" }),
  l3: (ctx, options) => l.run(ctx, { ...options, tier: "L3" }),
  l4: (ctx, options) => l.run(ctx, { ...options, tier: "L4" }),
  l5b: (ctx, options) => l.run(ctx, { ...options, tier: "L5b" }),
};

async function scenario(ctx: TrialContext, code: string | undefined, options: Options) {
  const parsed = z.enum(Object.keys(SCENARIO_CODES) as [ScenarioCode, ...ScenarioCode[]]).safeParse(code);
  if (!parsed.success) throw new Error(`scenario <${Object.keys(SCENARIO_CODES).join("|")}>`);
  // Every block passes its gates first; there is no way to skip them.
  const block = await ctx.beforeBlock(parsed.data);
  // H1 runs on the profile the block was gated for (s-fc, or s below the Firecrawl reserve).
  const runOptions = parsed.data === "h1" ? { ...options, profile: block.profiles[0]! } : options;
  await SCENARIO_RUNNERS[parsed.data](ctx, runOptions);
}

// --- main -------------------------------------------------------------------------------------

async function main(): Promise<number> {
  const startup = startupRefusal({
    env: process.env,
    execArgv: process.execArgv,
    // eslint-disable-next-line turbo/no-undeclared-env-vars -- set by the package manager, not configuration.
    lifecycle: process.env.npm_lifecycle_event,
    envFileNames: envFileNames(),
    launcher: launcherArgv(),
  });
  if (startup) {
    console.error(startup.message);
    return 2;
  }
  const [command, ...rest] = process.argv.slice(2);
  const { positional, options } = parse(rest);
  if (command === "preflight" && options["dry-run"]) {
    const fixtures = optionString(options, "fixtures");
    return (await h0.dryRun(...(fixtures ? [fixtures] : []))) ? 0 : 1;
  }
  if (command === "prepare") {
    await prepare(options);
    return 0;
  }
  if (!command || command === "help" || options.help) {
    console.log(USAGE);
    return command ? 0 : 2;
  }
  const ctx = loadContext(currentTrialId(optionString(options, "trial")));
  try {
    switch (command) {
      case "rc":
        await rc(ctx, options);
        break;
      case "deploy":
        await deploy(ctx, options);
        break;
      case "users":
        await users(ctx, positional[0], options);
        break;
      case "preflight":
        enforce(gateScenario(ctx.state.consent, "H0", new Date()));
        return (await h0.runPreflight(ctx)) ? 0 : 2;
      case "scenario":
        await scenario(ctx, positional[0], options);
        break;
      case "pi":
        await pi.run(ctx, options);
        break;
      case "report":
        await report.run(ctx, options);
        break;
      case "adjudicate":
        adjudicate(ctx, options);
        break;
      case "exclude":
        exclude(ctx, options);
        break;
      case "allowance":
        await allowance(ctx, positional[0], options);
        break;
      case "sweep": {
        const profile = z.enum(PROFILES).parse(optionString(options, "profile") ?? "s") as Profile;
        const result = await ctx.sweep(profile);
        console.log(`Sweep on ${profile}: ${result.status}, claimed ${result.claimed}, started ${result.started}.`);
        break;
      }
      case "teardown":
        enforce(gateScenario(ctx.state.consent, "teardown", new Date()));
        return (await teardown.run(ctx, options)) ? 0 : 2;
      case "status":
        status(ctx);
        break;
      default:
        console.log(USAGE);
        return 2;
    }
    return process.exitCode === undefined ? 0 : Number(process.exitCode);
  } finally {
    await ctx.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    if (error instanceof Refused) console.error(error.message);
    else console.error(error instanceof Error ? `${error.name}: ${error.message}` : "The driver failed.");
    process.exit(error instanceof Refused ? 2 : 1);
  },
);
