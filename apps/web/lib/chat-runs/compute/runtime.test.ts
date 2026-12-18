import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RENDER, SUPERVISE } from "./runtime";
import { reconcile, renderSpec } from "./table";
import { CSV, REPORT } from "./test-workbook";
import { readTable } from "./workbook";

// Only the fixed supervisor and renderer run locally. Substitute synthetic stdout for
// the guest and save a copy of the report at the instant the receipt becomes visible.
const harness = String.raw`
import os, subprocess, sys
from pathlib import Path

popen = subprocess.Popen
replace = os.replace

def launch(args, **kwargs):
    if args[0] == '/usr/bin/unshare':
        return popen([sys.executable, '-I', '-B', '-c',
            "import sys; sys.stdout.buffer.write(open('rows.json','rb').read())"], **kwargs)
    assert args[2:] == ['-B', '/vercel/render.py', sys.argv[2]]
    return popen([sys.executable, '-I', '-B', 'render.py', sys.argv[2]], **kwargs)

def publish(src, dst):
    assert not Path('receipt.json').exists()
    Path('published').write_bytes(Path('report').read_bytes())
    replace(src, dst)

subprocess.Popen = launch
os.replace = publish
`;

const { error } = spawnSync("python3", ["--version"]);
const missingPython = error && "code" in error && error.code === "ENOENT";
describe.skipIf(missingPython)("supervisor publication", () => {
  const source = readTable(CSV, "csv");
  const rows = [
    ["Item", "Count", "Price", "Amount"],
    ["Board", 2, 3, 6],
    ["Lamp", 5, 4, 20],
    ["Total", "", "", 26],
  ];
  it.each(["csv", "xlsx", "invalid"] as const)(
    "publishes only after successful rendering (%s)",
    (example) => {
      const format = example === "invalid" ? "csv" : example;
      const report = { ...REPORT, name: "Orders." + format };
      const dir = mkdtempSync(join(tmpdir(), "signloop-render-"));
      const file = (name: string) => join(dir, name);
      try {
        writeFileSync(file("render.py"), RENDER);
        writeFileSync(
          file("report.json"),
          JSON.stringify(renderSpec(report, source)),
        );
        writeFileSync(
          file("rows.json"),
          JSON.stringify(example === "invalid" ? [] : rows),
        );
        const job = spawnSync(
          "python3",
          ["-I", "-B", "-", "py", format, "30"],
          {
            cwd: dir,
            input: harness + SUPERVISE,
            encoding: "utf8",
            timeout: 8_000,
          },
        );
        expect(job.error).toBeUndefined();
        if (example === "invalid") {
          expect(job.status).toBe(1);
          expect(job.stderr).toContain("CalledProcessError");
          expect(existsSync(file("receipt.json"))).toBe(false);
          expect(existsSync(file("published"))).toBe(false);
          return;
        }
        expect(job.status, job.stderr).toBe(0);
        expect(JSON.parse(readFileSync(file("receipt.json"), "utf8"))).toEqual({
          exitCode: 0,
          oversized: false,
          stdout: "",
          stderr: "",
        });
        expect(existsSync(file("receipt.json.tmp"))).toBe(false);
        const published = readFileSync(file("published"));
        expect(published).toEqual(readFileSync(file("report")));
        expect(
          reconcile(source, report, readTable(published, format)).total,
        ).toBe("26");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
