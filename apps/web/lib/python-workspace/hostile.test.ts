import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

// Files of a few kilobytes that would fill the memory of the whole function, or keep it busy past its
// time: neither can be caught, so each is opened in a process of its own, whose heap is too small for it.

let folder = "";
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "hostile-"));
  execFileSync("bun", ["build", "lib/python-workspace/hostile-child.ts", "--target=node", "--outfile", join(folder, "child.mjs")], { stdio: "pipe" });
}, 60_000);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function runHostileChild(kind: string): Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--max-old-space-size=160", join(folder, "child.mjs"), kind], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

it.concurrent.each([
  "one long string in 4,000 cells",
  "cells far from the first column",
  "one sheet under many names",
  "a deck whose titles have 7,000 paragraphs",
  "a page of tags that never close",
])("opens a small file within a small heap: %s", async (kind) => {
  const child = await runHostileChild(kind);
  expect({ status: child.status, signal: child.signal }, child.stderr.slice(0, 500)).toEqual({ status: 0, signal: null });
  const result = JSON.parse(child.stdout.trim().split("\n").at(-1)!) as { bytes: number; text: number | string; upload: unknown; preview: unknown };
  expect(result.bytes).toBeLessThan(4_000_000);
  if (typeof result.text === "number") expect(result.text).toBeLessThanOrEqual(200_000);
  else expect(result.text).toBe("The file uses one of its parts too often.");
}, 30_000);
