import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { CHART_LIBRARY } from "@/components/chat-visual";
import { VISUAL_LIMITS } from "@/lib/chat-visuals";
import { checkVisual } from "./check";
import { visualDocument } from "./frame";
import { PAGE_NOT_KEPT, withoutVisualPages } from "./tool";

const ok = (html: string) => {
  const result = checkVisual(html);
  if ("error" in result) throw new Error(result.error);
  return result;
};
const no = (html: string) => {
  const result = checkVisual(html);
  if (!("error" in result)) throw new Error("accepted");
  return result.error;
};

describe("a page the model wrote", () => {
  it("keeps styles, scripts and markup, from a whole document or a part of one", () => {
    const parts = '<style>p{color:var(--chart-1)}</style><p onclick="go()">Hi &amp; bye</p><script>function go(){ return 1 < 2 }</script>';
    expect(ok(parts).html).toBe(parts);
    const whole = ok(`<!doctype html><html><head><meta charset="utf-8"><title>T</title><style>a{}</style></head><body><!-- x --><svg viewBox="0 0 1 1"><path d="M0 0"></path></svg></body></html>`);
    expect(whole.html).toBe('<style>a{}</style><svg viewBox="0 0 1 1"><path d="M0 0"></path></svg>');
    expect(whole.chart).toBe(false);
    expect(ok("<div><canvas id=c></canvas></div><script>new Chart(c, {})</script>").chart).toBe(true);
  });
  it.each([
    ['<script src="https://cdn.example/x.js"></script><p>a</p>', "cannot be loaded"],
    ['<link rel="stylesheet" href="https://fonts.example/a.css"><p>a</p>', "Write styles in <style>"],
    ['<iframe srcdoc="x"></iframe>', "<iframe> does not work"],
    ['<base href="https://a.example/"><p>a</p>', "<base>"],
    ['<object data="a"></object><p>a</p>', "<object>"],
    ['<img src="https://a.example/x.png">', "no internet"],
    ['<svg><image href="#a" xlink:href="https://a.example/x.png"></image></svg>', "no internet"],
    ['<svg><script>1</script></svg>', "inside an SVG"],
    ['<template><template><iframe></iframe></template></template><p>a</p>', "<iframe>"],
    ['<p>a</p><script type="module">import "x"</script>', "plain <script>"],
    ['<p>a</p><script type="speculationrules">{}</script>', "plain <script>"],
    ["<p>a</p><script>let a = ;</script>", "does not compile"],
    ["", "shows nothing"],
    ["<style>a{}</style>", "shows nothing"],
    ["<p>\0</p>", "null character"],
    ["<div>".repeat(400) + "a", "nested too deeply"],
    ["<b></b>".repeat(14_000) + "<p>a</p>", "too many elements"],
    ["a".repeat(VISUAL_LIMITS.html + 1), "too long"],
  ])("refuses %.80s", (html, why) => {
    expect(no(html)).toContain(why);
  });
  it("never runs a script while it checks it", () => {
    ok('<p>a</p><script>globalThis.ranInCheck = true; while (true) {}</script>');
    expect(globalThis).not.toHaveProperty("ranInCheck");
  });
  it("keeps a link in the page only as a way within it", () => {
    expect(ok('<a href="https://a.example/">out</a><a href="#x">in</a>').html).toBe('<a>out</a><a href="#x">in</a>');
  });
});

describe("the frame's document", () => {
  const theme = { dark: false, variables: { "--foreground": "#111", "--x": "red;}</style><script>1</script>", bad: "1" } };
  it("puts its policy and its own script before anything the model wrote", () => {
    const text = visualDocument({ html: "<p>MODEL</p>", theme, library: 'var a = "</script><!--"' });
    expect(text.indexOf("Content-Security-Policy")).toBeLessThan(text.indexOf("<script>"));
    expect(text.indexOf("RTCPeerConnection")).toBeLessThan(text.indexOf("MODEL"));
    expect(text).toContain('var a = "<\\/script><\\!--"');
    expect(text).not.toContain("red;}</style>");
    expect(text).not.toContain("bad:1");
  });
  it("uses the pinned build of the chart library", () => {
    const { resolve } = createRequire(import.meta.url);
    const built = readFileSync(resolve("chart.js").replace(/dist\/.*$/, "dist/chart.umd.min.js"), "utf8").replace(/\n\/\/# sourceMappingURL.*\s*$/, "").trim();
    expect(readFileSync(`public${CHART_LIBRARY}`, "utf8").trim()).toBe(built);
  });
});

it("drops the page from the model's own record of a saved reply", () => {
  const call = { type: "tool-call", toolCallId: "a", toolName: "show_visual", input: { title: "T", html: "<p>PAGE</p>" } };
  const messages = [{ role: "assistant", content: [{ type: "text", text: "x" }, call] }, { role: "tool", content: [] }];
  expect(withoutVisualPages(messages)[0]!.content[1]).toEqual({ ...call, input: { title: "T", html: PAGE_NOT_KEPT } });
  expect(JSON.stringify(messages)).toContain("PAGE</p>");
});

it("matches the table in docs/agent-loop-capacity.md, row by row", () => {
  const doc = readFileSync(new URL("../../../../docs/agent-loop-capacity.md", import.meta.url), "utf8");
  const rows = [...doc.matchAll(/^\| ([\d,]+) \| `VISUAL_LIMITS\.(\w+)` \|/gm)].map(([, value, name]) => [name, Number(value!.replaceAll(",", ""))]);
  expect(Object.fromEntries(rows)).toEqual(VISUAL_LIMITS);
});
