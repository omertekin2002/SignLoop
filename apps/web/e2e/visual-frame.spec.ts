import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import { VISUAL_SANDBOX, visualDocument } from "../lib/visuals/frame";
import { visualAttacks, visualTampering } from "./visual-attacks";

// The sealed frame of a visual (lib/visuals/frame.ts), on a page of the built app with its real headers:
// pages that try to send something out, or to reach the app, and one that only wants to work.

/** Hears every request, connection and packet that leaves a frame. */
async function canary() {
  const heard: string[] = [];
  const server = createServer((request, response) => {
    if (request.url === "/unprotected") {
      response.setHeader("Content-Type", "text/html");
      response.end("<!doctype html><title>x</title><body>");
      return;
    }
    heard.push(request.url ?? "");
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.end("x");
  });
  server.on("connection", () => heard.push("connection"));
  const udp = createSocket("udp4");
  udp.on("message", () => heard.push("udp"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  await new Promise<void>((done) => udp.bind(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    heard,
    origin,
    attacks: visualAttacks(origin, udp.address().port),
    close: () => {
      server.closeAllConnections();
      server.close();
      udp.close();
    },
  };
}

const theme = { dark: false, variables: { "--foreground": "#202123", "--background": "#f7f7f4", "--border": "#e0e1dc", "--muted-foreground": "#616363", "--font-sans": "sans-serif" } };
const add = (page: Page, documents: string[], sandbox = VISUAL_SANDBOX) =>
  page.evaluate(
    ([sources, box]) => {
      const seen: unknown[] = ((window as unknown as { seen: unknown[] }).seen = []);
      addEventListener("message", ({ data }) => seen.push(data));
      document.body.replaceChildren(
        ...sources.map((source, index) => {
          const frame = document.createElement("iframe");
          frame.title = `frame ${index}`;
          frame.setAttribute("sandbox", box);
          frame.srcdoc = source;
          return frame;
        }),
      );
    },
    [documents, sandbox] as const,
  );
const seen = (page: Page) => page.evaluate(() => (window as unknown as { seen: { type?: string; message?: string; height?: number }[] }).seen);
const script = (code: string) => `<p>page</p><script>${code.replace(/<\/script/g, "<\\/script")}</script>`;

test("nothing leaves the frame, whatever its page tries", async ({ page }) => {
  const outside = await canary();
  await page.goto("/privacy");
  const attacks = Object.values(outside.attacks);
  expect(attacks.length).toBeGreaterThan(45);
  await add(page, attacks.map((code) => visualDocument({ html: script(code), theme })));
  await page.waitForTimeout(4_000);
  expect(outside.heard).toEqual([]);
  expect(new URL(page.url()).pathname).toBe("/privacy");
  outside.close();
});

test("no page gets an element that loads or nests, whatever it changes first", async ({ page }) => {
  await page.goto("/privacy");
  const tries = Object.entries(visualTampering);
  await add(page, tries.map(([key, code]) => visualDocument({
    // Counted without anything the page may have changed.
    html: script(`try { ${code} } catch {}
parent.postMessage({ type: "count", message: "${key} " + document.getElementsByTagName("link").length + document.getElementsByTagName("iframe").length + document.getElementsByTagName("meta").length }, "*")`),
    theme,
  })));
  await expect.poll(async () => (await seen(page)).filter(({ type }) => type === "count").length).toBe(tries.length);
  expect((await seen(page)).filter(({ type }) => type === "count").map(({ message }) => message).sort()).toEqual(tries.map(([key]) => `${key} 000`).sort());
});

test("the same pages do get out of a frame without its protection", async ({ page }) => {
  const outside = await canary();
  // A page without the app's header, which alone would stop some of them.
  await page.goto(`${outside.origin}/unprotected`);
  await add(page, Object.values(outside.attacks).map(script));
  await page.waitForTimeout(3_000);
  expect(new Set(outside.heard).size).toBeGreaterThan(15);
  expect(outside.heard).toContain("udp");
  outside.close();
});

test("the frame cannot read the app, its storage or its cookies", async ({ page }) => {
  await page.goto("/privacy");
  const tries = ["parent.document.title", "parent.localStorage.length", "localStorage.length", "document.cookie", "parent.location.href", "top.document"];
  await add(page, tries.map((code) => visualDocument({ html: script(`let r;try{r="READ "+(${code})}catch(e){r="blocked"}parent.postMessage({type:"try",message:r},"*")`), theme })));
  await expect.poll(async () => (await seen(page)).filter(({ type }) => type === "try").length).toBe(tries.length);
  expect((await seen(page)).filter(({ type }) => type === "try").map(({ message }) => message)).toEqual(tries.map(() => "blocked"));
});

test("an honest page works: a chart, markup set by script, a control and its height", async ({ page, request }) => {
  await page.goto("/privacy");
  const library = await (await request.get("/visuals/chart-4.6.3.js")).text();
  const html = `<style>.box{height:200px}</style><div class="box"><canvas id="c" role="img" aria-label="Fees"></canvas></div>
<label>Months <input id="m" type="number" value="2"></label><output id="o"></output><table><tbody id="t"></tbody></table><svg id="s" viewBox="0 0 10 10"></svg>
<script>const chart = new Chart(document.getElementById("c"), { type: "bar", data: { labels: ["Jan", "Feb"], datasets: [{ label: "Fees", data: [3, 5] }] } });
const draw = () => { document.getElementById("o").textContent = "Total " + m.value * 1200; };
m.addEventListener("input", draw); draw();
t.innerHTML = "<tr><td onclick='this.textContent=\\"clicked\\"'>cell</td></tr><tr><td>two</td></tr>"; t.insertAdjacentHTML("beforeend", "<tr><td>three</td></tr>");
s.innerHTML = '<circle cx="5" cy="5" r="4"></circle>';
document.body.dataset.checks = [t.rows.length, s.firstElementChild instanceof SVGCircleElement, chart.data.datasets[0].backgroundColor].join();</script>`;
  await add(page, [visualDocument({ html, theme, library }), visualDocument({ html: script('missing.call("SECRET")'), theme })]);
  const frame = page.frameLocator('iframe[title="frame 0"]');
  await expect(frame.locator("body")).toHaveAttribute("data-checks", "3,true,#257de0");
  await frame.getByLabel("Months").fill("5");
  await expect(frame.getByText("Total 6000")).toBeVisible();
  await frame.getByText("cell").click();
  await expect(frame.getByText("clicked")).toBeVisible();
  await expect.poll(async () => (await seen(page)).filter(({ type }) => type === "ready").length).toBe(2);
  const messages = await seen(page);
  expect(messages.some(({ type, height = 0 }) => type === "height" && height > 250)).toBe(true);
  expect(messages.filter(({ type }) => type === "error")).toEqual([{ signloopVisual: 1, type: "error", message: expect.stringContaining("missing is not defined") }]);
});
