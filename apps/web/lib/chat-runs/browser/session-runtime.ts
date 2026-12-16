// The offline session browser (WP4 §2.6). Delivered only to an empty, ephemeral VM after its
// network policy is deny-all, as `OBSERVE` is; `OBSERVE`, `BROWSER_LAUNCH`, `BROWSER_LOCK` and
// `BROWSER_MANIFEST` stay as they are.

// One pass of a session. Each pass runs in its own mount, network and PID namespaces with a fresh
// tmpfs profile, as the unprivileged user, with no environment, inherited capabilities or writable
// input. The arguments are the pass name and the pass's command timeout in whole milliseconds
// (1,000-99,999), from which the program sets its own deadline; anything else is refused before
// the browser starts.
export const SESSION_LAUNCH = String.raw`set -eu
case "$1" in
  probe-1|probe-2|session-1|session-2) ;;
  *) exit 2 ;;
esac
case "$2" in
  [1-9][0-9][0-9][0-9]|[1-9][0-9][0-9][0-9][0-9]) ;;
  *) exit 2 ;;
esac
cd /vercel
mount -t tmpfs -o size=640m,nr_inodes=4096,nodev,nosuid tmpfs /tmp
chmod 1777 /tmp
install -d -m 0700 -o 65534 -g 65534 /vercel/result
for input in /vercel/session.json /vercel/session.mjs /vercel/session.sh /vercel/fill-*.json; do
  if [ -f "$input" ]; then chmod 0444 "$input"; fi
done
exec /usr/bin/prlimit --cpu=20 --core=0 --nofile=1024 --nproc=160 \
  /usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs \
  --bounding-set=-all --inh-caps=-all --ambient-caps=-all \
  /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp TMPDIR=/tmp LANG=C.UTF-8 VERCEL=1 \
  /usr/local/bin/node --max-old-space-size=256 /vercel/session.mjs "$1" "$2" >/dev/null 2>&1
`;

// No page script, selector, URL, name or form data is ever interpolated into this program: it
// reads its bundle (`session.json`) and the fills (`fill-1.json`, ...) and writes
// `result/<pass>.json` (and `result/<pass>.png` for an observation). The browser never types,
// submits, signs in, uploads or downloads; every response comes from frozen copies.
//
// A probe pass loads the call's new document alone and lists the requests it could not serve.
// A session pass replays the path (checking each replayed step's signature), runs the new steps,
// and observes the page: text, billing state, controls, links, headings, title, address and a
// screenshot. Index conventions are those of `session-types.ts`.
export const SESSION = String.raw`import { readFile, writeFile } from "node:fs/promises";
import chromium from "@sparticuz/chromium";
import { chromium as playwright } from "playwright-core";
import { writeFileSync } from "node:fs";

const pass = process.argv[2];
if (!/^(?:probe|session)-[12]$/.test(pass || "")) throw Error("Unknown pass");
if (!/^[1-9][0-9]{3,4}$/.test(process.argv[3] || "")) throw Error("Unknown pass time");
const probing = pass.startsWith("probe");
// The pass deadline: a second before the command timeout, counted from this process's start.
// Whatever the page is doing then, the pass writes "unavailable" (with the step it had reached)
// and exits, so a slow or stalled page never leaves a killed pass. Exiting ends the browser.
const output = "result/" + pass + ".json";
let written = false;
let reached = null;
const deadline = setTimeout(() => {
  if (!written) {
    written = true;
    try { writeFileSync(output, JSON.stringify(reached === null ? { error: "unavailable" } : { error: "unavailable", step: reached })); } catch {}
  }
  process.exit(0);
}, Math.max(0, Number(process.argv[3]) - 1000 - performance.now()));
const input = JSON.parse(await readFile("session.json", "utf8"));
const documents = input.documents.map(document => ({ url: document.url, html: document.html, resources: document.resources.slice() }));
const files = new Map();
const keep = resource => {
  if (!files.has(resource.url))
    files.set(resource.url, { kind: resource.kind, type: resource.type, body: Buffer.from(resource.body, resource.encoding) });
};
input.resources.forEach(keep);
// Each fill attaches files to one document's list, after the files it already has.
for (let n = 1; n <= 32; n++) {
  let fill;
  try { fill = JSON.parse(await readFile("fill-" + n + ".json", "utf8")); } catch { break; }
  fill.resources.forEach(keep);
  for (const document of documents)
    if (document.url === fill.document)
      for (const resource of fill.resources)
        if (!document.resources.includes(resource.url) && document.resources.length < 64) document.resources.push(resource.url);
}
const browser = await playwright.launch({
  executablePath: await chromium.executablePath(),
  chromiumSandbox: true,
  headless: true,
  timeout: 5000,
  args: ["--disable-webgl", "--disable-gpu", "--disable-dev-shm-usage", "--no-pings"],
});
// Source lists are broad because the route decides what is served and nothing leaves the VM; the
// policy blocks forms, frames, workers, plugins and <base>, and its sandbox flags (no forms,
// popups, modals, downloads or top navigation) make Chromium refuse those.
const policy = "default-src 'none'; script-src * data: blob: 'unsafe-inline' 'unsafe-eval'; style-src * data: 'unsafe-inline'; img-src * data: blob:; font-src * data:; connect-src *; media-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; manifest-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-same-origin";
const SERVED = { script: ["script"], stylesheet: ["stylesheet"], data: ["fetch", "xhr"], image: ["image"], font: ["font"] };
const FILLABLE = ["script", "stylesheet", "fetch", "xhr", "image", "font"];
const ADDRESS = /^https?:\/\/[\x21-\x7e]+$/;
const LIMITS = { candidates: 400, controls: 60, links: 40, headings: 20, name: 120, option: 80, options: 12, selects: 4, linkUrl: 512 };
const MONTHLY = /^(?:(?:pay|bill(?:ed)?) )?monthly(?: billing)?$/i;
const ANNUAL = /^(?:(?:pay|bill(?:ed)?) )?(?:annual(?:ly)?|yearly)(?: billing)?$/i;
const CHALLENGE = /\b(?:checking your browser|verify(?:ing)? (?:that )?you are (?:a )?human|enable javascript and cookies to continue|complete the captcha)\b/i;
const isAddress = value => typeof value === "string" && value.length <= 2048 && ADDRESS.test(value);
const origin = value => { try { return new URL(value).origin; } catch { return "null"; } };
const norm = value => String(value == null ? "" : value).normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// At most "max" items, those in view first and then the rest in document order, kept in document
// order (each item keeps the "nth" counted over every candidate), so a step that scrolled a
// control into view can be followed by acting on it however long the page is.
const fewest = (list, max) => {
  if (list.length <= max) return list;
  const kept = new Set(list.filter(item => item.inView).slice(0, max));
  for (const item of list) if (kept.size < max) kept.add(item);
  return list.filter(item => kept.has(item));
};

// Runs in every frame before the page's own scripts: a seeded Math.random, and a report (never
// the act itself) when the page tries to open a window, download a file or choose a file.
function prepare(seed) {
  let state = seed >>> 0;
  Math.random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  const sent = () => { try { void window.__signloopSent(); } catch {} };
  window.open = () => { sent(); return null; };
  const risky = node => !!(node && node.closest && node.closest("a[download], input[type=file]"));
  addEventListener("click", event => { if (risky(event.target)) { event.preventDefault(); sent(); } }, true);
  const click = HTMLElement.prototype.click;
  HTMLElement.prototype.click = function () { if (risky(this)) { sent(); return; } return click.call(this); };
  const picker = HTMLInputElement.prototype.showPicker;
  if (picker) HTMLInputElement.prototype.showPicker = function () { if (this.type === "file") { sent(); return; } return picker.call(this); };
}

// One enumeration, used both to observe and to act, so names and indices agree. "nth" counts
// visible, allowed candidates with the same role and name (links: the same address and text).
function candidates(limits) {
  const SELECTOR = "button, input[type=radio], input[type=checkbox], select, summary, a[href], [role=button], [role=tab], [role=radio], [role=checkbox], [role=switch], [role=menuitemradio], [role=menuitemcheckbox], [role=option], [aria-expanded]";
  const ROLES = ["button", "tab", "radio", "checkbox", "switch", "option", "menuitemradio", "menuitemcheckbox", "combobox"];
  const clean = (value, max) => String(value == null ? "" : value).normalize("NFC").replace(/\s+/g, " ").trim().slice(0, max);
  const shown = el => { const box = el.getBoundingClientRect(); return el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && box.width > 0 && box.height > 0; };
  const inView = el => { const box = el.getBoundingClientRect(); return box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth; };
  const excluded = el => !!el.closest("form, [contenteditable], [download]") || el.hasAttribute("form") || el.hasAttribute("formaction") ||
    el.matches(":disabled, [aria-disabled=true], textarea, select[multiple]") || (el.localName === "input" && el.type !== "radio" && el.type !== "checkbox");
  const nameOf = el => {
    const labelled = (el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean)
      .map(id => { const node = document.getElementById(id); return node ? node.textContent : ""; }).join(" ");
    const image = el.querySelector("img[alt]");
    const labels = el.labels ? Array.from(el.labels, label => label.innerText).join(" ") : "";
    for (const value of [labelled, el.getAttribute("aria-label"), labels, el.localName === "select" ? "" : el.innerText,
      el.getAttribute("title"), el.getAttribute("alt"), image ? image.getAttribute("alt") : ""]) {
      const name = clean(value, limits.name);
      if (name) return name;
    }
    return "";
  };
  const counts = new Map();
  const nth = key => { const n = counts.get(key) || 0; counts.set(key, n + 1); return n; };
  const here = new URL(location.href);
  here.hash = "";
  const items = [], hits = [], states = [];
  for (const el of Array.from(document.querySelectorAll(SELECTOR)).slice(0, limits.candidates)) {
    if (excluded(el)) continue;
    const explicit = (el.getAttribute("role") || "").trim().toLowerCase().split(/\s+/)[0];
    const role = ROLES.includes(explicit) ? explicit
      : el.localName === "button" || el.localName === "summary" ? "button"
      : el.localName === "input" ? el.type
      : el.localName === "select" ? "combobox"
      : el.hasAttribute("aria-expanded") ? "button"
      : el instanceof HTMLAnchorElement ? "link" : "";
    if (!role) continue;
    let hit = el;
    if (!shown(el)) {
      // A hidden radio or checkbox is used through its visible label.
      hit = el.localName === "input" && el.labels ? Array.from(el.labels).find(label => shown(label) && !excluded(label)) : undefined;
      if (!hit) continue;
    }
    if (role === "link") {
      let url;
      try { url = new URL(el.href); } catch { continue; }
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      const fragment = url.hash || (el.getAttribute("href") || "").trim().startsWith("#");
      url.hash = "";
      if ((fragment && url.href === here.href) || url.href.length > limits.linkUrl) continue;
      const name = nameOf(el);
      items.push({ kind: "link", role, name, url: url.href, nth: nth(JSON.stringify(["l", url.href, name.toLowerCase()])), inView: inView(el) });
    } else {
      const name = nameOf(el);
      const summary = el.localName === "summary";
      const disclosure = summary || el.hasAttribute("aria-expanded");
      const selection = ["tab", "radio", "option", "menuitemradio"].includes(role) || (role === "button" && el.hasAttribute("aria-pressed"));
      const toggle = ["checkbox", "switch", "menuitemcheckbox"].includes(role);
      const control = { kind: "control", role, name, nth: nth(JSON.stringify(["c", role, name.toLowerCase()])), inView: inView(hit) };
      if (selection) control.selected = el.matches(":checked, [aria-checked=true], [aria-selected=true], [aria-pressed=true]");
      else if (toggle) control.checked = el.matches(":checked, [aria-checked=true]");
      if (disclosure)
        control.expanded = summary ? !!(el.parentElement && el.parentElement.localName === "details" && el.parentElement.open) : el.getAttribute("aria-expanded") === "true";
      if (el.localName === "select") {
        // The observation keeps the options of at most four selects (see "fewest").
        control.index = el.selectedIndex;
        control.options = Array.from(el.options).slice(0, limits.options).map(option => ({ label: clean(option.label || option.text, limits.option), selected: option.selected }));
      }
      control.klass = selection ? "select" : toggle ? "toggle" : disclosure ? "disclose" : "press";
      control.native = el.localName === "select";
      items.push(control);
    }
    hits.push(hit);
    states.push(el);
  }
  for (const el of Array.from(document.querySelectorAll("h1, h2, h3")).slice(0, limits.candidates)) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !el.getBoundingClientRect().height) continue;
    const name = clean(el.innerText, limits.name);
    if (!name) continue;
    items.push({ kind: "heading", role: "heading", name, level: Number(el.localName.slice(1)), nth: nth(JSON.stringify(["h", name.toLowerCase()])), inView: inView(el) });
    hits.push(el);
    states.push(el);
  }
  return { items, hits, states };
}

async function main() {
  const context = await browser.newContext({
    acceptDownloads: false, serviceWorkers: "block", permissions: [],
    viewport: { width: 960, height: 640 }, deviceScaleFactor: 1,
    locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
  });
  let violation = null;
  const flag = (error, target) => { if (!violation) violation = isAddress(target) ? { error, target } : { error }; };
  await context.clock.setFixedTime(input.time);
  await context.exposeBinding("__signloopSent", () => flag("sent"));
  await context.addInitScript(prepare, input.seed);
  const page = await context.newPage();
  page.setDefaultTimeout(1500);
  // The one navigation the program expects next, and the URL a load in progress may commit.
  let pending = null;
  let expected = null;
  let current = -1;
  let active = { step: 0, limits: null, record: probing };
  let lastRequest = Date.now();
  const misses = [], missed = new Set(), sends = [0], ownSends = [0];
  const handle = route => {
    lastRequest = Date.now();
    const request = route.request();
    if (request.frame() !== page.mainFrame()) return route.abort();
    const url = request.url();
    if (request.method() !== "GET" || request.postData() !== null) {
      sends[active.step] = (sends[active.step] || 0) + 1;
      if (current >= 0 && origin(url) === origin(documents[current].url)) ownSends[active.step] = (ownSends[active.step] || 0) + 1;
      return route.abort();
    }
    if (request.isNavigationRequest()) {
      if (pending && url === pending.url) {
        current = pending.index;
        pending = null;
        return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: documents[current].html,
          headers: { "content-security-policy": policy, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
      }
      flag("leftPage", url);
      return route.abort();
    }
    const document = documents[current];
    const limit = active.limits && Number.isInteger(active.limits[current]) ? active.limits[current] : 64;
    const file = files.get(url);
    const type = request.resourceType();
    if (document && file && document.resources.slice(0, limit).includes(url) && SERVED[file.kind].includes(type)) {
      const from = request.headers()["origin"];
      return route.fulfill({ status: 200, contentType: file.type, body: file.body,
        headers: { "x-content-type-options": "nosniff", ...(from ? { "access-control-allow-origin": from, "access-control-allow-credentials": "true", vary: "origin" } : {}) } });
    }
    if (active.record && FILLABLE.includes(type) && isAddress(url) && !missed.has(url) && misses.length < (probing ? 48 : 32)) {
      missed.add(url);
      misses.push(probing ? { url, type } : { url, type, step: active.step });
    }
    return route.abort();
  };
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    try { await handle(route); } catch { await route.abort().catch(() => {}); }
  });
  page.on("framenavigated", frame => {
    const url = frame.url();
    if (frame === page.mainFrame()) {
      if (url === expected) return;
      // pushState, replaceState and fragments keep the document; other navigations were aborted.
      if (current >= 0 && origin(url) !== "null" && origin(url) === origin(documents[current].url)) return;
      flag("leftPage", url);
    } else if (!["about:blank", "about:srcdoc", "chrome-error://chromewebdata/"].includes(url)) flag("leftPage");
  });
  page.on("filechooser", () => flag("sent"));
  page.on("download", () => flag("sent"));
  page.on("dialog", dialog => { flag("sent"); void dialog.dismiss().catch(() => {}); });
  context.on("page", other => { flag("sent"); void other.close().catch(() => {}); });

  const navigate = async (url, index) => {
    pending = { url, index };
    expected = url;
    let response = null;
    try { response = await page.goto(url, { waitUntil: "load", timeout: 4000 }); } catch {}
    pending = null;
    expected = null;
    return !!response && response.status() === 200 && response.url() === url && current === index;
  };
  const settle = async () => {
    await Promise.race([
      page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))).catch(() => {}),
      sleep(1000),
    ]);
    await sleep(250);
  };
  const readText = () => page.locator("body").evaluate(el => {
    // The passage covers rendered document text, including below the fold.
    // Discard transparent or horizontally off-screen copies of inactive prices.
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
  const barrier = async text => {
    if (await page.locator('input[type=password]:visible, input[autocomplete=username]:visible, input[autocomplete=one-time-code]:visible').count() ||
        /\b(?:sign in|log in|subscribe|authenticate) (?:is )?(?:required|to (?:continue|view|see|access|read|unlock))\b|\b(?:login|authentication) required\b/i.test(text) ||
        /^(?:sign in|log in|login)\b/i.test(text.trim().slice(0,100)) && text.trim().length < 120)
      return "login";
    if (CHALLENGE.test(text.slice(0, 2000))) return "challenge";
    return null;
  };
  const enumerate = async () => {
    const found = await page.evaluateHandle(candidates, LIMITS);
    return { found, items: await found.evaluate(value => value.items) };
  };
  const element = async (found, index, list) =>
    (await found.evaluateHandle((value, [at, key]) => value[key][at], [index, list])).asElement();
  const pick = (items, target) => {
    if (!target) return -1;
    const indices = test => items.flatMap((item, i) => test(item) ? [i] : []);
    const matches = "url" in target
      ? indices(item => item.kind === "link" && item.url === target.url && (target.text === undefined || norm(item.name) === norm(target.text)))
      : target.role === "heading"
        ? indices(item => item.kind === "heading" && norm(item.name) === norm(target.name))
        : indices(item => item.kind === "control" && item.role === target.role && norm(item.name) === norm(target.name));
    if (target.nth === null || target.nth === undefined)
      return "url" in target ? (matches.length ? matches[0] : -1) : matches.length === 1 ? matches[0] : -1;
    return target.nth < matches.length ? matches[target.nth] : -1;
  };
  const stateOf = state => state.evaluate(el => ({
    connected: el.isConnected,
    selected: el.matches(":checked, [aria-checked=true], [aria-selected=true], [aria-pressed=true]"),
    pressed: el.getAttribute("aria-pressed") === "true",
    checked: el.matches(":checked, [aria-checked=true]"),
    expanded: el.localName === "summary" ? !!(el.parentElement && el.parentElement.localName === "details" && el.parentElement.open) : el.getAttribute("aria-expanded") === "true",
  }));
  const billingOf = items => {
    const on = items.filter(item => item.kind === "control" && ["radio", "tab", "button"].includes(item.role) && item.selected === true &&
      (MONTHLY.test(item.name) || ANNUAL.test(item.name)));
    return on.length === 1 ? (MONTHLY.test(on[0].name) ? "monthly" : "annual") : null;
  };
  const shownIn = handle => handle.evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  }).catch(() => false);

  // The path's document for each step: the last open or follow at or before it.
  const documentOf = [];
  for (const step of input.path) documentOf.push((documentOf.length ? documentOf[documentOf.length - 1] : -1) + (step.kind === "open" || step.kind === "follow" ? 1 : 0));

  const perform = async (step, index) => {
    if (step.kind === "open" || step.kind === "follow") {
      let name;
      if (step.kind === "follow") {
        const { items } = await enumerate();
        const at = pick(items, step.target && "url" in step.target ? step.target : null);
        if (at < 0) return { missing: true };
        name = items[at].name;
      }
      if (!step.url || !await navigate(step.url, documentOf[index])) return { error: "unavailable" };
      await settle();
      return step.kind === "follow" ? { signature: "follow:" + step.url, role: "link", name } : { signature: "open:" + step.url };
    }
    if (step.kind === "scroll" && !step.target) {
      const direction = step.direction;
      if (!["down", "up", "top"].includes(direction)) return { missing: true };
      const before = await page.evaluate(() => scrollY);
      await page.evaluate(to => to === "top" ? scrollTo({ top: 0, behavior: "instant" })
        : scrollBy({ top: (to === "up" ? -0.8 : 0.8) * innerHeight, behavior: "instant" }), direction);
      await settle();
      const after = await page.evaluate(() => scrollY);
      if (direction === "top" ? after !== 0 : after === before) return { error: "unchanged" };
      return { signature: "scroll:" + direction };
    }
    const { found, items } = await enumerate();
    const at = pick(items, step.target);
    if (at < 0) return { missing: true };
    const item = items[at];
    if (step.kind === "scroll") {
      if (item.kind === "link") return { missing: true };
      const target = await element(found, at, "hits");
      try { await target.scrollIntoViewIfNeeded({ timeout: 1500 }); } catch { return { error: "unchanged" }; }
      await settle();
      if (!await shownIn(target)) return { error: "unchanged" };
      return { signature: "scroll:in-view", role: item.role, name: item.name };
    }
    if (item.kind !== "control") return { missing: true };
    if (step.kind === "choose") {
      if (!item.native) return { missing: true };
      const select = await element(found, at, "states");
      const options = await select.evaluate(el => Array.from(el.options, option => ({ label: option.label || option.text, disabled: option.disabled })));
      let choice = step.option && Number.isInteger(step.option.index) ? step.option.index : -1;
      if (choice < 0 && step.option && typeof step.option.label === "string") {
        const same = options.flatMap((option, i) => norm(option.label) === norm(step.option.label) ? [i] : []);
        choice = same.length === 1 ? same[0] : -1;
      }
      if (choice < 0 || choice >= options.length || options[choice].disabled) return { missing: true };
      try { await select.selectOption({ index: choice }, { timeout: 1500 }); } catch { return { error: "unchanged" }; }
      await settle();
      if (await select.evaluate(el => el.selectedIndex).catch(() => -2) !== choice) return { error: "unchanged" };
      const option = String(options[choice].label).normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 120);
      return { signature: "choose:" + choice, role: "combobox", name: item.name, option };
    }
    if (step.kind !== "click") return { missing: true };
    const state = await element(found, at, "states");
    const hit = await element(found, at, "hits");
    const before = await stateOf(state);
    const text = await readText();
    try { await hit.click({ timeout: 1500 }); } catch { return { error: "unchanged" }; }
    await settle();
    let after = await stateOf(state).catch(() => ({ connected: false }));
    if (!after.connected) {
      // The page replaced the control: read the same fingerprint again.
      const again = await enumerate();
      const same = pick(again.items, { role: item.role, name: item.name, nth: item.nth });
      if (same < 0) return { error: "unchanged" };
      after = await stateOf(await element(again.found, same, "states"));
    }
    let result = null;
    if (item.klass === "select") result = after.selected ? "selected" : before.pressed && !after.pressed ? "cleared" : null;
    else if (item.klass === "toggle") result = after.checked !== before.checked ? (after.checked ? "on" : "off") : null;
    else if (item.klass === "disclose") result = after.expanded !== before.expanded ? (after.expanded ? "expanded" : "collapsed") : null;
    else {
      if (ownSends[index]) return { error: "sent" };
      result = (await readText()) !== text ? "pressed" : null;
    }
    if (!result) return { error: "unchanged" };
    return { signature: ["click", item.role, item.name, item.nth, result].join(":"), role: item.role, name: item.name, state: result };
  };

  const probe = async () => {
    const index = documents.map(document => document.url).lastIndexOf(input.probe);
    if (index < 0) return { error: "unavailable" };
    const step = input.path.findIndex((s, i) => i >= input.replayed && (s.kind === "open" || s.kind === "follow") && s.url === input.probe);
    const at = step >= 0 ? { step } : {};
    const loaded = await navigate(input.probe, index);
    const start = Date.now();
    while (Date.now() - start < 2500 && Date.now() - Math.max(lastRequest, start) < 500) await sleep(50);
    if (violation && violation.error === "leftPage") return { ...violation, ...at };
    if (loaded) {
      const found = await barrier(await readText());
      if (found) return { error: found, ...at };
    }
    return { misses };
  };

  const session = async () => {
    const steps = [];
    let stopped;
    const fail = (error, index, target) => index < input.replayed ? { error: "replay", step: index } : { error, step: index, ...(target ? { target } : {}) };
    for (let i = 0; i < input.path.length; i++) {
      const step = input.path[i];
      const replay = i < input.replayed;
      active = { step: i, limits: replay && Array.isArray(step.resources) ? step.resources : null, record: !replay };
      reached = i;
      sends[i] = 0;
      ownSends[i] = 0;
      let done;
      try { done = await perform(step, i); } catch { done = { error: "unavailable" }; }
      if (done.missing && !replay) { stopped = { step: i, reason: "missing" }; break; }
      if (violation) return fail(violation.error, i, violation.target);
      if (done.missing || done.error) return fail(done.error || "replay", i);
      const found = await barrier(await readText());
      if (found) return fail(found, i);
      if (replay && done.signature !== step.signature) return fail("replay", i);
      steps.push({ signature: done.signature, ...(done.role ? { role: done.role } : {}), ...(typeof done.name === "string" ? { name: done.name } : {}),
        ...(done.state ? { state: done.state } : {}), ...(typeof done.option === "string" ? { option: done.option } : {}), sends: Math.min(sends[i], 1000) });
    }
    // A deadline from here on is the observation's, which names no step.
    reached = null;
    const last = steps.length - 1;
    if (last < 0) return { error: "unavailable" };
    const document = documents[documentOf[last]];
    const location = page.url();
    if (violation) return fail(violation.error, last, violation.target);
    if (!isAddress(location) || origin(location) !== origin(document.url)) return { error: "unavailable" };
    const { items } = await enumerate();
    const text = await readText();
    const billing = billingOf(items);
    if (!text.trim()) return { error: "unavailable" };
    const title = (await page.title()).slice(0, 240);
    const image = await page.screenshot({ type: "png", animations: "disabled", timeout: 3000 });
    if (image.length > 524288) return { error: "oversize" };
    if (violation) return fail(violation.error, last, violation.target);
    if (await readText() !== text || billingOf((await enumerate()).items) !== billing || page.url() !== location) return { error: "unstable" };
    const controls = fewest(items.filter(item => item.kind === "control"), LIMITS.controls);
    const described = new Set(fewest(controls.filter(control => control.options), LIMITS.selects));
    const output = {
      steps,
      final: {
        url: document.url, location, title, text, billing,
        controls: controls.map(item => {
          const { kind, klass, native, options, ...control } = item;
          return described.has(item) ? { ...control, options } : control;
        }),
        links: fewest(items.filter(item => item.kind === "link"), LIMITS.links)
          .map(({ name, url, nth, inView }) => ({ text: name, url, nth, inView })),
        headings: fewest(items.filter(item => item.kind === "heading"), LIMITS.headings)
          .map(({ name, level, nth, inView }) => ({ name, level, nth, inView })),
      },
      ...(misses.length ? { misses } : {}),
      ...(stopped ? { stopped } : {}),
    };
    // At most 160 KiB: drop out-of-viewport links, then headings, then controls.
    const fits = () => Buffer.byteLength(JSON.stringify(output)) <= 163840;
    if (!fits()) output.final.links = output.final.links.filter(link => link.inView);
    if (!fits()) output.final.headings = output.final.headings.filter(heading => heading.inView);
    if (!fits()) output.final.controls = output.final.controls.filter(control => control.inView);
    if (!fits()) return { error: "oversize" };
    await writeFile("result/" + pass + ".png", image);
    return output;
  };

  return probing ? probe() : session();
}
try {
  const result = await main().catch(() => ({ error: "unavailable" }));
  // Written at once, so the deadline can never interleave with it.
  if (!written) {
    written = true;
    writeFileSync(output, JSON.stringify(result));
  }
} finally {
  await browser.close();
  clearTimeout(deadline);
}
`;
