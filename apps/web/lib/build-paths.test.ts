import { describe, expect, it } from "vitest";
import { harmlessBuildPath } from "../scripts/build-paths.mjs";

const root = "/ROOT/node_modules/";
const classify = (source: string) =>
  Array.from(source.matchAll(/\/ROOT\/node_modules\//g), (match) =>
    harmlessBuildPath(source, match.index),
  );
const stack = (name: string) =>
  `let L=m.fetch,M="${root}${name}";e.exports.fetch=function(a){return L(a).catch(x=>{throw M?!function(e,t){if(e.stack.includes(t))return;Error.captureStackTrace(e)}(x,M):x})}`;

describe("server build path check", () => {
  it("only accepts the known stack reference in isolated and hoisted Undici bundles", () => {
    for (const pkg of [
      ".bun/undici@8.14.1/node_modules/undici",
      ".bun/undici@7.30.5/node_modules/undici",
      "@vercel/sandbox/node_modules/undici",
      "@workflow/world-vercel/node_modules/undici",
      "ai/node_modules/@ai-sdk/provider-utils/node_modules/undici",
    ]) {
      const path = pkg + "/index.js";
      expect(classify(stack(path))).toEqual([true]);
      expect(classify(`readFileSync("${root}${path}")`)).toEqual([false]);
      expect(
        classify(stack(path).replace(".stack.includes(t)", "accessible(t)")),
      ).toEqual([false]);
    }
    expect(classify(stack("undici/worker.js"))).toEqual([false]);
    expect(classify(stack("next/index.js"))).toEqual([false]);
  });

  it("a known path cannot mask a second reference to a worker or asset", () => {
    const next = `n.ab="${root}next/dist/compiled/bytes/"`;
    const native = `try{r("${root}bufferutil")}catch{}`;
    const bad = `open("${root}tesseract.js/worker.js")`;
    expect(classify([bad, next, bad, native, bad].join(";"))).toEqual([
      false,
      true,
      false,
      true,
      false,
    ]);
  });
});
