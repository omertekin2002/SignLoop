// Delivered only to an empty, ephemeral VM. Bun verifies the frozen package
// hashes before the network is disabled and any page is copied. Never use
// the package's suggested flags for Lambda (they turn off site isolation).
export const BROWSER_LOCK = String.raw`{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "dependencies": {
        "@sparticuz/chromium": "158.0.1",
        "playwright-core": "1.64.1",
      },
    },
  },
  "packages": {
    "@sparticuz/chromium": ["@sparticuz/chromium@158.0.1", "", { "dependencies": { "modern-tar": "^0.8.7" } }, "sha512-Dke+49EVhHZTFiaNV65V7+U0WCQMvQp1cDSs14zy5lSPu5hQgkv0Z13L9JOCfTKMGImHEhN9R/BlOugLE+G5Vw=="],

    "modern-tar": ["modern-tar@0.8.7", "", {}, "sha512-q17gyzLiCw2wf/Rcl5c3EA5ynB2hOHb5+qMpbaILOQBaTiBx9bumfXC5sMk0wQrVoLtlBhW77dJTnLArlczsGg=="],

    "playwright-core": ["playwright-core@1.64.1", "", { "bin": { "playwright-core": "cli.js" } }, "sha512-BC4s8y6SEVA6Q1rSxZTto8hI1KUI3xXlHGZgvGqP4IqPdI/a6FX9H29IDNz7vKo9l21b6LfYosScPL6M3xxyDQ=="],
  }
}`;
export const BROWSER_MANIFEST =
  '{"private":true,"dependencies":{"@sparticuz/chromium":"158.0.1","playwright-core":"1.64.1"}}';

// A private network namespace isolates the browser even from the VM's own
// loopback and metadata services. The browser has no sudo, inherited tokens,
// host file inputs, downloads, user profile or writable working directory.
export const BROWSER_LAUNCH = String.raw`set -eu
cd /vercel
mount -t tmpfs -o size=640m,nr_inodes=4096,nodev,nosuid tmpfs /tmp
chmod 1777 /tmp
install -d -m 0700 -o 65534 -g 65534 /vercel/result
chmod 0444 /vercel/page.json /vercel/observe.mjs
exec /usr/bin/prlimit --cpu=16 --core=0 --nofile=1024 --nproc=160 \
  /usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs \
  --bounding-set=-all --inh-caps=-all --ambient-caps=-all \
  /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp TMPDIR=/tmp LANG=C.UTF-8 VERCEL=1 \
  /usr/local/bin/node --max-old-space-size=192 /vercel/observe.mjs >/dev/null 2>&1
`;

// No page script, selector, URL or form data is ever interpolated into this
// program. The only click available is an exact, visible billing control.
export const OBSERVE = String.raw`import { readFile, writeFile } from "node:fs/promises";
import chromium from "@sparticuz/chromium";
import { chromium as playwright } from "playwright-core";

const input = JSON.parse(await readFile("page.json", "utf8"));
const browser = await playwright.launch({
  executablePath: await chromium.executablePath(),
  chromiumSandbox: true,
  headless: true,
  timeout: 5000,
  args: ["--disable-webgl", "--disable-gpu", "--disable-dev-shm-usage", "--no-pings"],
});
const policy = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-src 'none'; worker-src 'none'; object-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-same-origin";
async function observe() {
  const context = await browser.newContext({
    acceptDownloads: false, serviceWorkers: "block", permissions: [],
    viewport: { width: 960, height: 640 }, deviceScaleFactor: 1,
    locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
  });
  const page = await context.newPage();
  let violation = false;
  let main = false;
  const invalid = () => { violation = true; };
  page.setDefaultTimeout(2000);
  page.on("framenavigated", frame => {
    if (frame !== page.mainFrame() || frame.url() !== input.url) invalid();
  });
  page.on("filechooser", invalid);
  page.on("download", invalid);
  page.on("dialog", dialog => { invalid(); void dialog.dismiss().catch(() => {}); });
  context.on("page", other => { invalid(); void other.close().catch(() => {}); });
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", route => {
    const request = route.request();
    if (request.method() !== "GET" || request.postData() !== null || request.frame() !== page.mainFrame()) {
      invalid();
      return route.abort();
    }
    if (request.isNavigationRequest()) {
      if (main || request.url() !== input.url) { invalid(); return route.abort(); }
      main = true;
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: input.html,
        headers: { "content-security-policy": policy, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
    }
    const asset = input.assets.find(a => request.url() === a.url && request.resourceType() === a.kind);
    if (asset) return route.fulfill({ status: 200, contentType: asset.kind === "script" ? "text/javascript" : "text/css", body: asset.body });
    return route.abort();
  });
  const response = await page.goto(input.url, { waitUntil: "load", timeout: 5000 });
  const valid = () => main && !violation && page.url() === input.url && page.frames().length === 1;
  if (!response || response.status() !== 200 || !valid()) return { error: "navigation" };
  const body = page.locator("body");
  const read = async () => {
    // The passage covers rendered document text, including below the fold.
    // Discard transparent or horizontally off-screen copies of inactive prices.
    const text = await body.evaluate(el => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let text = "", count = 0;
      for (let node = walker.nextNode(); node && text.length < 12000; node = walker.nextNode()) {
        if (++count > 20000) throw Error();
        const parent = node.parentElement;
        if (!node.textContent.trim() || !parent ||
            !parent.checkVisibility({opacityProperty:true, visibilityProperty:true, contentVisibilityAuto:true})) continue;
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.left >= innerWidth ||
            rect.bottom + scrollY <= 0 || rect.top + scrollY >= document.documentElement.scrollHeight) continue;
        const part = node.textContent.trim().replace(/\s+/g, " ");
        text += (text ? (getComputedStyle(parent).display === "inline" ? " " : "\n") : "") + part;
      }
      return text.slice(0,12000);
    });
    if (await page.locator('input[type=password]:visible, input[autocomplete=username]:visible, input[autocomplete=one-time-code]:visible').count() ||
        /\b(?:sign in|log in|subscribe|authenticate) (?:is )?(?:required|to (?:continue|view|see|access|read|unlock))\b|\b(?:login|authentication) required\b/i.test(text) ||
        /^(?:sign in|log in|login)\b/i.test(text.trim().slice(0,100)) && text.trim().length < 120)
      return null;
    return text;
  };
  const before = await read();
  if (before === null) return { error: "login" };
  const selected = async (view, click) => {
    const name = view === "monthly" ? /^(?:(?:pay|bill(?:ed)?) )?monthly(?: billing)?$/i : /^(?:(?:pay|bill(?:ed)?) )?(?:annual(?:ly)?|yearly)(?: billing)?$/i;
    const control = page.getByRole("radio", {name}).or(page.getByRole("tab", {name})).or(page.getByRole("button", {name})).filter({visible: true});
    if (await control.count() !== 1) return false;
    if (await control.evaluate(el => !el.checkVisibility({opacityProperty:true, visibilityProperty:true}) || !!el.closest("form,a,[contenteditable],[form],[formaction],[download]") || !el.matches('button,[role=tab],[role=radio],[role=button],input[type=radio]'))) return false;
    const active = () => control.evaluate(el => el.matches(':checked,[aria-checked=true],[aria-selected=true],[aria-pressed=true]'));
    if (!await active() && click) {
      await control.click({timeout: 1500});
      await control.and(page.locator(':checked,[aria-checked=true],[aria-selected=true],[aria-pressed=true]')).waitFor({state:"visible",timeout:1500}).catch(() => {});
    }
    return await active();
  };
  if (input.view !== "observe" && !await selected(input.view, true)) return { error: "control" };
  const state = async () => {
    const monthly = await selected("monthly", false);
    const annual = await selected("annual", false);
    if (monthly && annual) return null;
    return monthly ? "monthly" : annual ? "annual" : "observe";
  };
  const view = await state();
  const text = await read();
  if (text === null) return { error: "login" };
  if (!view || (input.view !== "observe" && view !== input.view) || !text.trim() || !valid()) return { error: "control" };
  const image = await page.screenshot({ type: "png", animations: "disabled", timeout: 3000 });
  if (image.length > 524288) return {error:"oversize"};
  if (!valid() || await state() !== view || await read() !== text || !valid()) return { error: "unstable" };
  await writeFile("result/screen.png", image);
  return { url: page.url(), view, text, title: (await page.title()).slice(0, 240) };
}
try {
  const output = await observe().catch(() => ({error:"unavailable"}));
  await writeFile("result/observation.json", JSON.stringify(output));
} finally {
  await browser.close();
}
`;
