// `bun run bench:parse` (from apps/web): time and peak memory of the parse-only function's parser on
// synthetic fixtures (lib/parse-bench/fixtures.ts), against the budgets in
// lib/parse-bench/budgets.ts.
//
// The fixtures are built here and written to a scratch directory. Each one is then parsed by
// scripts/bench-parse-child.ts in a fresh Node process: Node, because the parse function runs on
// Node on Vercel, and a fresh process, so the peak RSS is that one parse's (the parse function
// handles one upload per invocation). The child is bundled for Node with Bun first, leaving
// tesseract.js and its English model unbundled as next.config.js does, so OCR finds its worker,
// cores and model where they are installed. No network is used.
//
// After the fixtures it runs one more entry the same way, DRAWN_PAGE_RENDER_BENCH: the mixed PDF's
// vector-only pages rendered by renderDrawnPage and OCR'd, which is not yet part of parseDocument.
//
// It prints a table and writes the results as JSON to .bench/parse-results.json (git-ignored), or
// to PARSE_BENCH_OUTPUT. In GitHub Actions the table is also added to the job summary. It exits
// non-zero when a fixture is over a budget, reports something other than what it was built to
// exercise, or its process fails.

import { spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  budgetViolations,
  expectationMismatches,
  formatResultsTable,
  PARSE_BENCH_BUDGETS,
  type ParseBenchResult,
} from "@/lib/parse-bench/budgets";
import {
  DRAWN_PAGE_RENDER_BENCH,
  PARSE_BENCH_FIXTURES,
  type ParseBenchFixture,
} from "@/lib/parse-bench/fixtures";
import { PARSE_DEADLINE_MS } from "@/lib/parse-deadline";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputPath = path.resolve(
  appDir,
  // eslint-disable-next-line turbo/no-undeclared-env-vars -- a local script's option, not a build input
  process.env.PARSE_BENCH_OUTPUT ?? ".bench/parse-results.json",
);
// eslint-disable-next-line turbo/no-undeclared-env-vars -- set by GitHub Actions, not a build input
const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
// Inside node_modules, so Node resolves the unbundled packages from the app's dependencies.
const childPath = path.join(
  appDir,
  "node_modules",
  ".cache",
  "bench-parse",
  "bench-parse-child.mjs",
);
// Time past the parse deadline before a child that never finishes is killed.
const CHILD_GRACE_MS = 30_000;

type Exit = { code: number | null; timedOut: boolean };

/** Run a command with the output passed through; SIGKILLed when it outlives `timeoutMs`. */
function run(
  command: string,
  args: string[],
  timeoutMs?: number,
): Promise<Exit> {
  let timedOut = false;
  return new Promise((resolve, reject) => {
    // stdout and stderr pass through: parser warnings stay visible in the run's log.
    const child = spawn(command, args, { stdio: "inherit" });
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut });
    });
  });
}

/** Bundle the child for Node with this Bun binary, as Next.js bundles the route for Node. */
async function bundleChild(): Promise<void> {
  if (!process.versions.bun) {
    throw new Error("Run the parse benchmark with Bun: bun run bench:parse");
  }
  const { code } = await run(process.execPath, [
    "build",
    path.join(appDir, "scripts", "bench-parse-child.ts"),
    "--target=node",
    "--format=esm",
    `--outfile=${childPath}`,
    // Unbundled in the deployed function too (serverExternalPackages in next.config.js).
    "--external=tesseract.js",
    "--external=tesseract.js-core",
    "--external=@tesseract.js-data/eng",
  ]);
  if (code !== 0) {
    throw new Error("Could not bundle the benchmark's child process.");
  }
}

/** A fixture to parse, or the drawn-page entry, with the child's extra arguments. */
type BenchEntry = ParseBenchFixture & { childArgs: string[] };
const entries: BenchEntry[] = [
  ...PARSE_BENCH_FIXTURES.map((fixture) => ({ ...fixture, childArgs: [] })),
  {
    name: DRAWN_PAGE_RENDER_BENCH.name,
    description: DRAWN_PAGE_RENDER_BENCH.description,
    mimeType: DRAWN_PAGE_RENDER_BENCH.mimeType,
    expected: DRAWN_PAGE_RENDER_BENCH.expected,
    build: DRAWN_PAGE_RENDER_BENCH.build,
    childArgs: [`--render-drawn=${DRAWN_PAGE_RENDER_BENCH.pages.join(",")}`],
  },
];
const renderNote =
  `${DRAWN_PAGE_RENDER_BENCH.name}: renderDrawnPage + OCR of the mixed PDF's vector-only pages ` +
  "(characters read per page in brackets); not yet part of parseDocument.";

const workDir = await mkdtemp(path.join(tmpdir(), "signloop-bench-parse-"));
const results: ParseBenchResult[] = [];
const failures: string[] = [];
try {
  // Everything is ready before the first measurement, and each distinct file is built once (two
  // entries read the mixed PDF). The children then run one at a time: side by side they would
  // compete for the CPU and inflate the wall times this measures.
  const built = new Map<BenchEntry["build"], Promise<Uint8Array>>();
  const buildAll = async () => {
    for (const { build } of entries)
      if (!built.has(build)) {
        const bytes = build();
        built.set(build, bytes);
        await bytes;
      }
  };
  await Promise.all([bundleChild(), buildAll()]);
  for (const fixture of entries) {
    const bytes = await built.get(fixture.build)!;
    if (fixture.bytesRange) {
      const [min, max] = fixture.bytesRange;
      if (bytes.byteLength < min || bytes.byteLength > max) {
        failures.push(
          `${fixture.name}: ${bytes.byteLength} bytes, outside ${min}–${max}`,
        );
      }
    }
    const file = path.join(workDir, fixture.name);
    const resultPath = `${file}.result.json`;
    await writeFile(file, bytes);
    const action = fixture.childArgs.length ? "Rendering" : "Parsing";
    console.log(`${action} ${fixture.name} (${fixture.description})…`);
    const childTimeoutMs = PARSE_DEADLINE_MS + CHILD_GRACE_MS;
    const exit = await run(
      "node",
      [
        childPath,
        fixture.name,
        file,
        fixture.mimeType,
        resultPath,
        ...fixture.childArgs,
      ],
      childTimeoutMs,
    );
    if (exit.timedOut) {
      // Stop here: each further hang would add as long again, and CI should still get the summary.
      failures.push(
        `${fixture.name}: killed after ${childTimeoutMs / 1000} s without a result; later fixtures were not run`,
      );
      break;
    }
    let result: ParseBenchResult;
    try {
      result = JSON.parse(await readFile(resultPath, "utf8"));
    } catch {
      failures.push(
        `${fixture.name}: its process exited with code ${exit.code} and no result`,
      );
      continue;
    }
    results.push(result);
    failures.push(...expectationMismatches(result, fixture.expected));
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}
failures.push(...budgetViolations(results));

const table = formatResultsTable(results);
console.log(`\n${table}\n\n${renderNote}\n`);
console.log(
  `Budgets: ${(PARSE_BENCH_BUDGETS.timeMs / 1000).toFixed(0)} s wall time, ` +
    `${(PARSE_BENCH_BUDGETS.memoryBytes / 1024 / 1024).toFixed(0)} MiB peak RSS per fixture.`,
);

await mkdir(path.dirname(outputPath), { recursive: true });
await writeFile(
  outputPath,
  `${JSON.stringify(
    {
      recordedAt: new Date().toISOString(),
      node: (await nodeVersion()) ?? null,
      platform: `${process.platform}-${process.arch}`,
      budgets: PARSE_BENCH_BUDGETS,
      results,
      failures,
    },
    null,
    2,
  )}\n`,
);
console.log(`Results written to ${path.relative(process.cwd(), outputPath)}`);

if (stepSummaryPath) {
  await appendFile(
    stepSummaryPath,
    `### Parse benchmark\n\n\`\`\`\n${table}\n\`\`\`\n\n${renderNote}\n\n` +
      (failures.length
        ? failures.map((failure) => `- ❌ ${failure}`).join("\n")
        : "Every fixture is within budget.") +
      "\n",
  );
}

if (failures.length > 0) {
  console.error(`\nParse benchmark failed:\n${failures.map((f) => `- ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("Every fixture is within budget.");

async function nodeVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn("node", ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.once("error", () => resolve(null));
    child.once("exit", () => resolve(out.trim() || null));
  });
}
