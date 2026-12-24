import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { MAX_DEFERRED_MS } from "../chat-turns/limits";
import * as limits from "./limits";

const flat = (value: object, name = ""): [string, number][] =>
  Object.entries(value).flatMap(([key, item]) => {
    const path = name ? `${name}.${key}` : key;
    return typeof item === "number" ? [[path, item] as [string, number]] : flat(item as object, path);
  });

it("matches the table in docs/agent-loop-capacity.md, row by row", () => {
  const doc = readFileSync(new URL("../../../../docs/agent-loop-capacity.md", import.meta.url), "utf8");
  const section = doc.split("## 10. The Python workspace")[1]!.split(/\n## /)[0]!;
  const rows = [...section.matchAll(/^\| ([\d,.]+) \| `([\w.]+)` \|/gm)].map(
    ([, value, name]) => [name!, Number(value!.replaceAll(",", ""))] as const,
  );
  expect(Object.fromEntries(rows)).toEqual(Object.fromEntries(flat(limits)));
});

it("leaves the longest cell room on a fresh host, and ends a machine before the platform does", () => {
  const { WORKSPACE, CELLS } = limits;
  expect(CELLS.maxSeconds * 1000 + WORKSPACE.setupMs + WORKSPACE.finishMs).toBeLessThanOrEqual(MAX_DEFERRED_MS);
  expect(WORKSPACE.recycleMs + WORKSPACE.idleMs).toBeLessThanOrEqual(45 * 60_000);
});

it("never changes a machine's settings, and never names Blob storage", () => {
  const folder = new URL(".", import.meta.url);
  for (const file of readdirSync(folder).filter((name) => name.endsWith(".ts") && !name.includes("test"))) {
    const code = readFileSync(new URL(file, folder), "utf8");
    // A hash and a signature are updated too.
    expect(code.replace(/createH(?:ash|mac)\([^)]*\)\s*\.update\(/g, ""), file).not.toMatch(/\.update\(/);
    expect(code, file).not.toMatch(/@vercel\/blob|object-storage/);
  }
});
