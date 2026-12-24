import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

// Files of a few kilobytes that would fill the memory of the whole function: running out of it cannot be
// caught, so each is opened in a process of its own, whose heap is too small for it.

let folder = "";
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "hostile-"));
  execFileSync("bun", ["build", "lib/python-workspace/hostile-child.ts", "--target=node", "--outfile", join(folder, "child.mjs")], { stdio: "pipe" });
}, 60_000);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

it.each([
  "one long string in 4,000 cells",
  "cells far from the first column",
  "one sheet under many names",
  "one long format in 4,000 styles",
  "a table cell of 40,000 paragraphs",
  "one slide shown 5,000 times",
])("opens a small file within a small heap: %s", (kind) => {
  const child = spawnSync(process.execPath, ["--max-old-space-size=160", join(folder, "child.mjs"), kind], {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: process.env.PATH, NODE_ENV: "test" } as unknown as NodeJS.ProcessEnv,
  });
  expect({ status: child.status, signal: child.signal }, child.stderr.slice(0, 500)).toEqual({ status: 0, signal: null });
  const result = JSON.parse(child.stdout.trim().split("\n").at(-1)!) as { bytes: number; text: number | string; upload: unknown; preview: unknown };
  expect(result.bytes).toBeLessThan(400_000);
  if (typeof result.text === "number") expect(result.text).toBeLessThanOrEqual(200_000);
  else expect(result.text).toBe("The file uses one of its parts too often.");
}, 30_000);
