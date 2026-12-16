// `bun scripts/short-latency-report.ts < logs.txt` (from apps/web): short-chat time to first output
// per routing selection, read from `vercel logs` output (plain or `--json`).
//
// The chat route labels its "Generation timings" record with `selection` ("short", "auto-short",
// "auto-task" or "task") when the owner has task access. This prints, per selection, the records,
// n, median and p90 of `milestonesMs.first_output`, and a bootstrap 95 % interval of the median
// difference auto-short − short (lib/latency-report.ts). `--json` prints the report as JSON, with
// each record and its request id under `entries`; `--seed=<n>` and `--iterations=<n>` set the
// bootstrap (defaults 1 and 10,000; iterations 100 to 1,000,000). A request id seen earlier is
// dropped. It exits 1 when no record carries a selection and 2 on any other argument. See
// evals/routing/README.md.

import { text } from "node:stream/consumers";
import { shortLatencyReport } from "@/lib/latency-report";

const { code, stdout, stderr } = await shortLatencyReport(process.argv.slice(2), () =>
  text(process.stdin),
);
if (stdout) console.log(stdout);
if (stderr) console.error(stderr);
process.exitCode = code;
