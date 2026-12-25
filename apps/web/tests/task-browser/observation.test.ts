// Only the launcher changes. Exercise the same routing, observation and click
// code deployed to the isolated VM, on self-contained synthetic page bundles.
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, expect, it } from "vitest";
import {
  PUBLIC_PAGE as url,
  PUBLIC_HTML,
  PUBLIC_SCRIPT,
  PUBLIC_JS,
} from "@/lib/chat-runs/browser/fixtures";
import { OBSERVE } from "@/lib/chat-runs/browser/runtime";
import { validateObservation } from "@/lib/chat-runs/browser/sandbox";
import type { PageBundle } from "@/lib/chat-runs/browser/pages";
import {
  closeSharedBrowserServer,
  createConcurrencyLimiter,
  getSharedBrowserWsEndpoint,
  localProgram,
} from "./local-session";

const local = localProgram(OBSERVE);
const assets = [
  { url: PUBLIC_SCRIPT, kind: "script" as const, body: PUBLIC_JS },
];
const limitCapture = createConcurrencyLimiter(4);

afterAll(async () => {
  await closeSharedBrowserServer();
});

async function capture(
  html = PUBLIC_HTML,
  view: PageBundle["view"] = "monthly",
  scripts = assets,
  freshBrowser = false,
) {
  return limitCapture(async () => {
    const input = { url, html, view, assets: scripts };
    const wsEndpoint = freshBrowser
      ? undefined
      : await getSharedBrowserWsEndpoint();
    const cwd = await mkdtemp(join(tmpdir(), "signloop-test-view-"));
    try {
      await mkdir(join(cwd, "result"));
      await writeFile(join(cwd, "page.json"), JSON.stringify(input));
      await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "-e", local],
        {
          cwd,
          timeout: 25_000,
          env: {
            NODE_ENV: "test",
            HOME: homedir(),
            ...(wsEndpoint ? { SIGNLOOP_TEST_BROWSER_WS: wsEndpoint } : {}),
          },
        },
      );
      const entry = JSON.parse(
        await readFile(join(cwd, "result/observation.json"), "utf8"),
      );
      const image = await readFile(join(cwd, "result/screen.png")).catch(
        () => undefined,
      );
      if ("error" in entry) expect(image).toBeUndefined();
      return validateObservation(entry, input, image);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

it.concurrent(
  "records a confirmed selection, and opens the original state again in a fresh session",
  async () => {
    const [monthly, original] = await Promise.all([
      capture(),
      capture(PUBLIC_HTML, "observe"),
    ]);
    expect(monthly).toMatchObject({
      url,
      title: "Example plans",
      view: "monthly",
      text: expect.stringContaining("USD 9 per user"),
    });
    expect(original).toMatchObject({
      url,
      view: "annual",
      text: expect.stringContaining("USD 7 per user"),
    });
    if ("error" in monthly || "error" in original)
      throw Error("Missing screenshot");
    expect(monthly.screenshot.equals(original.screenshot)).toBe(false);
  },
);
it.concurrent("excludes invisible copies of the inactive price", async () => {
  expect(
    await capture(
      '<body><p>USD 9</p><p style="opacity:0">USD 2</p><div style="position:absolute;left:-5000px">USD 5</div>',
      "observe",
    ),
  ).toMatchObject({ text: "USD 9" });
});
it.concurrent(
  "does not click forms, uploads, downloads or duplicate controls and rejects missing scripts",
  async () => {
    const results = await Promise.all(
      [
        "<form><button aria-pressed='true'>Monthly</button></form>",
        "<input aria-label='Monthly' type='file'/>",
        "<a href='/change' download role='button' aria-pressed='true'>Monthly</a>",
        "<button>Monthly</button><button>Monthly</button>",
        PUBLIC_HTML,
      ].map((html) => capture(html, "monthly", [])),
    );
    for (const result of results) expect(result).toEqual({ error: "control" });
  },
);
it.concurrent(
  "does not accept a changed address or sign-in challenge as a public observation",
  async () => {
    const [loginResults, pushStateResult, replaceResult] = await Promise.all([
      Promise.all(
        [
          "<h1>Sign in to view pricing</h1>",
          "<label>Access<input type=password></label>",
          "<h1>Private</h1><input autocomplete='one-time-code'>",
        ].map((html) => capture(html, "observe")),
      ),
      capture(
        "<body>Prices<script>history.pushState({},'', '/other')</script>",
        "observe",
      ),
      capture(
        "<body>Prices<script>location.replace('https://outside.example/')</script>",
        "observe",
      ),
    ]);
    for (const result of loginResults)
      expect(result).toEqual({ error: "login" });
    expect(pushStateResult).toEqual({ error: "navigation" });
    expect(replaceResult).toHaveProperty("error");
  },
);
it.concurrent(
  "cannot submit, install a worker, open a popup or send browser requests to a page-selected destination",
  async () => {
    const page = `<body><p id="result">Blocked</p>
    <form action="/post" method="post"></form>
    <script>
      const leak = () => document.querySelector("#result").textContent = "Unexpected access";
      if(window.open("https://outside.example/")) leak();
      document.forms[0].submit();
      // Playwright blocks registration by resolving with no registration object.
      navigator.serviceWorker.register("/prices.js").then(reg => {
        if (reg) leak();
        return navigator.serviceWorker.getRegistrations();
      }).then(regs=>{ if (regs.length) leak(); }).catch(()=>{});
      fetch("/prices.js").then(leak).catch(()=>{});
      if (document.cookie) leak();
    </script>`;
    // In a browser the program launched itself, with its own flags.
    expect(await capture(page, "observe", assets, true)).toMatchObject({
      url,
      view: "observe",
      text: "Blocked",
    });
  },
);
