import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createContractEgressGuard } from "@repo/chat-engine/chat-tools";
import { SANDBOX_SECONDS } from "../compute/sandbox";
import { namedPages, sessionAddress } from "./addresses";
import { MAX_SCREENSHOT } from "./png";
import {
  actInput,
  BROWSER_TOOLS,
  browserReceipt,
  captureSteps,
  MISS_KINDS,
  openInput,
  OPTION_REF,
  probeResult,
  REF,
  SESSION_LIMITS,
  SESSION_PASS,
  SESSION_TOOLS,
  sessionInput,
  sessionResult,
  SessionUnavailable,
  stepInput,
  type AddressGuard,
  type PathStep,
} from "./session-types";

const AMEND = "\n\nOwner amendment\n";
const open = (raw: string) => sessionAddress(raw, { check: () => null }).href;
const refusal = (raw: string, guard: AddressGuard = { check: () => null }) => {
  try {
    sessionAddress(raw, guard);
  } catch (error) {
    expect(error).toBeInstanceOf(SessionUnavailable);
    return (error as SessionUnavailable).reason;
  }
  return "accepted";
};

describe("sessionAddress (T-A1)", () => {
  it("accepts public http and https addresses, keeps the query and drops the fragment", () => {
    expect(open("https://pricing.example/plans?billing=monthly#compare")).toBe(
      "https://pricing.example/plans?billing=monthly",
    );
    expect(open("http://example.com/faq")).toBe("http://example.com/faq");
    expect(open("  https://example.com  ")).toBe("https://example.com/");
    expect(open("https://example.com:8443/x?a=1&b=2")).toBe(
      "https://example.com:8443/x?a=1&b=2",
    );
    expect(open("http://93.184.215.14/")).toBe("http://93.184.215.14/");
    expect(open("https://[2606:4700:4700::1111]/")).toBe(
      "https://[2606:4700:4700::1111]/",
    );
    expect(
      sessionAddress("https://example.com/", { check: () => null }),
    ).toBeInstanceOf(URL);
  });

  it("refuses everything that is not a public http(s) address as notPublic", () => {
    for (const raw of [
      "http://127.0.0.1/",
      "http://10.0.0.1/",
      "http://172.16.4.2/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data",
      "http://100.64.0.1/",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[fd00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://localhost/",
      "http://localhost:3000/admin",
      "http://app.localhost/",
      "https://printer.local/",
      "https://db.internal/",
      "https://intranet/",
      "https://user:secret@example.com/",
      "https://user@example.com/",
      "ftp://example.com/file",
      "data:text/html,<h1>hi</h1>",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "ws://example.com/socket",
      "example.com/pricing",
      "not a url",
      "",
      "https://example.com/" + "a".repeat(2_048),
      // Short enough as typed, too long once percent-encoded.
      "https://example.com/" + "é".repeat(700),
    ])
      expect(refusal(raw), raw).toBe("notPublic");
  });

  it("refuses an address that repeats private wording as privateText, raw or normalized", () => {
    const guard = createContractEgressGuard();
    guard.addPrivatePhrase("Bluefin Harbour Merger");
    guard.addContractText(
      "The supplier shall deliver the quarterly reconciliation report to Northwind within ten days",
    );
    for (const raw of [
      "https://collector.example/?d=bluefin%20harbour%20merger",
      "https://search.example/?q=supplier+shall+deliver+the+quarterly+reconciliation+report+to",
      // Only the raw text carries it: the fragment never reaches the server, but it is refused.
      "https://pricing.example/plans#bluefin-harbour-merger",
      // Only the normalized address carries it: URL parsing removes the newline.
      "https://collector.example/?q=Blue\nfin Harbour Merger",
    ])
      expect(refusal(raw, guard), raw).toBe("privateText");
    // The public-address rule runs first, and a clean public address passes the same guard.
    expect(refusal("http://localhost/bluefin-harbour-merger", guard)).toBe(
      "notPublic",
    );
    expect(sessionAddress("https://pricing.example/plans", guard).href).toBe(
      "https://pricing.example/plans",
    );
  });

  it("never puts the address in the refusal's message", () => {
    const guard = { check: () => ({ error: "private" }) };
    for (const raw of ["https://collector.example/x", "http://localhost/x"]) {
      try {
        sessionAddress(raw, guard);
        expect.unreachable();
      } catch (error) {
        expect(String((error as Error).message)).not.toMatch(
          /collector|localhost/,
        );
        expect((error as Error).name).toBe("SessionUnavailable");
      }
    }
  });
});

describe("namedPages (T-A1)", () => {
  it("reads http and https addresses with queries, without trailing punctuation", () => {
    expect(
      namedPages(
        "Use the browser to open https://pricing.example/plans?billing=monthly, then http://faq.example/help. Also (https://team.example/about)! Can it open https://a.example/pricing?",
      ),
    ).toEqual([
      "https://pricing.example/plans?billing=monthly",
      "http://faq.example/help",
      "https://team.example/about",
      "https://a.example/pricing",
    ]);
  });

  it("normalizes like a session address, deduplicates and keeps the order of first mention", () => {
    expect(
      namedPages(
        'Use the browser: https://b.example#top, "https://q.example/a", [docs](https://d.example/b), “https://c.example/x” and https://b.example/ again',
      ),
    ).toEqual([
      "https://b.example/",
      "https://q.example/a",
      "https://d.example/b",
      "https://c.example/x",
    ]);
  });

  it("keeps parentheses inside an address and drops a closing one it never opened", () => {
    const mercury = "https://en.wikipedia.org/wiki/Mercury_(planet)";
    for (const request of [
      `Use the browser to open ${mercury} and take a screenshot`,
      `Use the browser (see ${mercury}).`,
      `Use the browser to open [Mercury](${mercury})`,
      `Use the browser to open (${mercury})!`,
    ])
      expect(namedPages(request), request).toEqual([mercury]);
    expect(
      namedPages(
        "Use the browser to open https://a.example/x_(1)_(2)?q=(a) and (https://b.example/y)",
      ),
    ).toEqual(["https://a.example/x_(1)_(2)?q=(a)", "https://b.example/y"]);
  });

  it("ends an address at full-width and CJK punctuation", () => {
    expect(
      namedPages(
        "Use the browser to open https://a.example/pricing。次に https://ja.wikipedia.org/wiki/水星、https://c.example/x，https://d.example/y！（https://e.example/z）",
      ),
    ).toEqual([
      "https://a.example/pricing",
      "https://ja.wikipedia.org/wiki/%E6%B0%B4%E6%98%9F",
      "https://c.example/x",
      "https://d.example/y",
      "https://e.example/z",
    ]);
    expect(
      namedPages("Use the browser to open https://a.example/pricing…"),
    ).toEqual(["https://a.example/pricing"]);
  });

  it("splits addresses joined by a comma or semicolon, and keeps other commas", () => {
    expect(
      namedPages(
        "Use the browser to open https://a.example/one,https://b.example/two;http://c.example/three",
      ),
    ).toEqual([
      "https://a.example/one",
      "https://b.example/two",
      "http://c.example/three",
    ]);
    expect(
      namedPages("Use the browser to open https://a.example/a,b?c=1,2"),
    ).toEqual(["https://a.example/a,b?c=1,2"]);
  });

  it("reads an address in Markdown emphasis, square brackets or after a colon", () => {
    expect(
      namedPages(
        "Use the browser to open **https://a.example/pricing** please, __https://b.example/__, [https://c.example/x], *https://d.example/y*, ~~https://e.example/z~~ and label:https://f.example/",
      ),
    ).toEqual([
      "https://a.example/pricing",
      "https://b.example/",
      "https://c.example/x",
      "https://d.example/y",
      "https://e.example/z",
      "https://f.example/",
    ]);
    expect(
      namedPages(
        "Use the browser to open https://[2606:4700:4700::1111]/dns and [https://[2606:4700:4700::1001]/]",
      ),
    ).toEqual([
      "https://[2606:4700:4700::1111]/dns",
      "https://[2606:4700:4700::1001]/",
    ]);
  });

  it("does not start an address inside a word or another address", () => {
    expect(
      namedPages(
        "Use the browser on xhttps://a.example/ and mail@https://b.example/",
      ),
    ).toEqual([]);
    expect(
      namedPages(
        "Use the browser to open https://web.archive.org/web/2024/https://a.example/",
      ),
    ).toEqual(["https://web.archive.org/web/2024/https://a.example/"]);
  });

  it("skips addresses that are not public", () => {
    expect(
      namedPages(
        "Use the browser on http://localhost:3000/admin, https://intranet/, http://10.0.0.1/, https://user:pw@a.example/, https://printer.local/ and https://ok.example/",
      ),
    ).toEqual(["https://ok.example/"]);
  });

  it("names pages only when the request asks for the browser", () => {
    expect(
      namedPages("Compare the prices at https://a.example/pricing"),
    ).toEqual([]);
    expect(
      namedPages(
        "Check https://a.example/pricing, no browser or screenshots needed",
      ),
    ).toEqual([]);
    expect(
      namedPages("Take a screenshot of https://a.example/pricing"),
    ).toEqual(["https://a.example/pricing"]);
  });

  it("reads the request and its amendments", () => {
    const request =
      "Use the browser to check https://a.example/plans" +
      AMEND +
      "Also open http://b.example/faq?lang=en";
    expect(namedPages(request)).toEqual([
      "https://a.example/plans",
      "http://b.example/faq?lang=en",
    ]);
    expect(namedPages(request + AMEND + "Do not use the browser")).toEqual([]);
    expect(
      namedPages(
        "Compare https://a.example/plans" +
          AMEND +
          "Use the browser and open https://b.example/",
      ),
    ).toEqual(["https://a.example/plans", "https://b.example/"]);
  });

  it("returns at most 8 pages", () => {
    const urls = Array.from(
      { length: 11 },
      (_, i) => `https://site${i + 1}.example/p`,
    );
    const pages = namedPages(
      "Use the browser to open " +
        [urls[0], urls[0] + "#again", ...urls.slice(1)].join(" and "),
    );
    expect(pages).toHaveLength(SESSION_LIMITS.namedPages);
    expect(pages).toEqual(urls.slice(0, 8));
  });
});

describe(".env.local.example (T-A1)", () => {
  const text = readFileSync(
    new URL("../../../.env.local.example", import.meta.url),
    "utf8",
  );
  const lines = text.split("\n");
  const parse = (body: string) => {
    const env: Record<string, string> = {};
    for (const line of body.split("\n")) {
      const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
      if (match)
        env[match[1]!] = match[2]!.trim().replace(/^(['"])(.*)\1$/, "$2");
    }
    return env;
  };

  it("documents the sessions switch after Phase D's page example, off by default", () => {
    const pages = lines.findIndex((line) =>
      line.startsWith("# CHAT_TASK_BROWSER_PAGES="),
    );
    expect(pages).toBeGreaterThan(0);
    expect(lines.slice(pages + 1, pages + 6)).toEqual([
      "# Open-web browser sessions for enrolled owners (needs CHAT_TASK_BROWSER=1): open any",
      "# public http(s) page the request asks for, follow links and use visible, non-submitting",
      "# controls. The VM stays offline: SignLoop fetches each page and its files from public",
      "# addresses only, without cookies, and replays them. No typing, forms, sign-in, uploads or downloads.",
      "CHAT_TASK_BROWSER_SESSIONS=0",
    ]);
    const env = parse(text);
    expect(env.CHAT_TASK_BROWSER_SESSIONS).toBe("0");
    // The switch it needs is declared too, and also off.
    expect(env.CHAT_TASK_BROWSER).toBe("0");
    // Open access: the first draft's operator site list is gone.
    expect(text).not.toMatch(/CHAT_TASK_BROWSER_SITES/);
  });

  it("keeps Phase D's commented page example parseable", () => {
    const line = lines.find((l) => l.startsWith("# CHAT_TASK_BROWSER_PAGES="))!;
    const value = parse(line.slice(2)).CHAT_TASK_BROWSER_PAGES!;
    const config = JSON.parse(value) as Record<string, string[]>;
    expect(Object.keys(config).length).toBeGreaterThan(0);
    for (const [page, assets] of Object.entries(config)) {
      expect(open(page)).toBe(page);
      expect(assets.length).toBeLessThanOrEqual(4);
    }
  });
});

describe("session contract", () => {
  it("names the session and browser tools", () => {
    expect(SESSION_TOOLS).toEqual(["browser_open", "browser_act"]);
    expect(BROWSER_TOOLS).toEqual([
      "browse_page",
      "browser_open",
      "browser_act",
    ]);
  });

  it("agrees with Phase D's VM life and screenshot cap", () => {
    expect(SESSION_LIMITS.vmSeconds).toBe(SANDBOX_SECONDS);
    expect(SESSION_LIMITS.screenshotBytes).toBe(MAX_SCREENSHOT);
  });

  it("recognizes refs, option refs and pass names", () => {
    for (const ref of ["2.c3", "1.l1", "64.h16", "9.c60"])
      expect(REF.test(ref), ref).toBe(true);
    for (const ref of ["0.c1", "2.x1", "2.c0", "100.c1", "2.c3.o1", "c3"])
      expect(REF.test(ref), ref).toBe(false);
    expect(OPTION_REF.test("2.c4.o1")).toBe(true);
    for (const ref of ["2.c4.o0", "2.l1.o1", "2.c4"])
      expect(OPTION_REF.test(ref), ref).toBe(false);
    for (const pass of ["probe-1", "probe-2", "session-1", "session-2"])
      expect(SESSION_PASS.test(pass)).toBe(true);
    for (const pass of ["probe-3", "session", "../x", "session-1 x"])
      expect(SESSION_PASS.test(pass)).toBe(false);
  });

  it("parses flat model input and refuses what it does not allow", () => {
    expect(
      stepInput.parse({ action: "click", role: "tab", name: "  Monthly  " }),
    ).toEqual({ action: "click", role: "tab", name: "Monthly" });
    expect(
      stepInput.parse({ action: "choose", ref: "2.c4", option: "2.c4.o1" }),
    ).toEqual({ action: "choose", ref: "2.c4", option: "2.c4.o1" });
    for (const step of [
      { action: "type", ref: "2.c1" },
      { action: "click", role: "link", name: "Team" },
      { action: "click", role: "textbox", name: "Email" },
      { action: "click", ref: "2.c1", text: "hello" },
      { action: "click", name: "x".repeat(121) },
      { action: "scroll", direction: "left" },
      { action: "follow", url: "https://a.example/" + "a".repeat(2_048) },
      { action: "click", ref: "2.c1.o1" },
    ])
      expect(stepInput.safeParse(step).success, JSON.stringify(step)).toBe(
        false,
      );
    const step = { action: "scroll", direction: "down" } as const;
    expect(
      openInput.safeParse({ url: "https://a.example/", steps: [step] }).success,
    ).toBe(true);
    expect(
      openInput.safeParse({
        url: "https://a.example/",
        steps: Array(5).fill(step),
      }).success,
    ).toBe(false);
    const session = "8f9c2b8e-3d7a-4c1e-9b2a-1f2e3d4c5b6a";
    expect(
      actInput.safeParse({ session, from: 1, steps: [step] }).success,
    ).toBe(true);
    for (const input of [
      { session, steps: [] },
      { session, from: 0, steps: [step] },
      { session, from: 65, steps: [step] },
      { session: "s1", steps: [step] },
      { session, steps: Array(5).fill(step) },
    ])
      expect(actInput.safeParse(input).success).toBe(false);
  });

  const path: PathStep[] = [
    {
      kind: "open",
      label: "Opened the page",
      signature: "open:https://pricing.example/plans",
      observation: 1,
      url: "https://pricing.example/plans",
      requested: "http://pricing.example/plans",
      resources: [3],
    },
    {
      kind: "click",
      label: "Selected “Monthly”",
      signature: "click:tab:Monthly:0:selected",
      observation: 2,
      target: { role: "tab", name: "Monthly", nth: 0 },
      resources: [4],
    },
  ];

  it("reduces a receipt path to the capture's steps", () => {
    expect(captureSteps(path)).toEqual([
      { label: "Opened the page", url: "https://pricing.example/plans" },
      { label: "Selected “Monthly”" },
    ]);
  });

  it("parses the VM's bundle, outputs and the browser-v2 receipt", () => {
    expect(MISS_KINDS.fetch).toBe("data");
    expect(MISS_KINDS.xhr).toBe("data");
    expect(
      sessionInput.safeParse({
        v: 2,
        time: 1_765_000_000_000,
        seed: 0x8f9c2b8e,
        documents: [
          {
            url: "https://pricing.example/plans",
            html: "<h1>Plans</h1>",
            resources: ["https://pricing.example/app.js"],
          },
        ],
        resources: [
          {
            url: "https://pricing.example/app.js",
            kind: "script",
            type: "text/javascript",
            encoding: "utf8",
            body: "void 0",
          },
        ],
        path: [
          path[0],
          {
            kind: "click",
            observation: 3,
            target: { role: "tab", name: "Annual", nth: null },
          },
        ],
        replayed: 1,
      }).success,
    ).toBe(true);
    expect(
      probeResult.safeParse({
        misses: Array(49).fill({
          url: "https://a.example/x.js",
          type: "script",
        }),
      }).success,
    ).toBe(false);
    expect(
      probeResult.parse({ error: "leftPage", target: "https://b.example/" }),
    ).toEqual({ error: "leftPage", target: "https://b.example/" });
    const observed = {
      steps: [
        { signature: path[0]!.signature, sends: 0 },
        {
          signature: path[1]!.signature,
          role: "tab",
          name: "Monthly",
          state: "selected",
          sends: 0,
        },
      ],
      final: {
        url: "https://pricing.example/plans",
        location: "https://pricing.example/plans?billing=monthly",
        title: "Example plans",
        text: "Monthly USD 9",
        billing: "monthly",
        controls: [
          {
            role: "tab",
            name: "Monthly",
            nth: 0,
            inView: true,
            selected: true,
          },
          {
            role: "combobox",
            name: "Currency",
            nth: 0,
            inView: true,
            index: 0,
            options: [{ label: "USD", selected: true }],
          },
        ],
        links: [
          {
            text: "Team plan",
            url: "https://pricing.example/team",
            nth: 0,
            inView: false,
          },
        ],
        headings: [{ name: "Compare plans", level: 2, nth: 0, inView: false }],
      },
    };
    expect(sessionResult.safeParse(observed).success).toBe(true);
    expect(sessionResult.safeParse({ ...observed, extra: 1 }).success).toBe(
      false,
    );
    expect(sessionResult.safeParse({ error: "sent", step: 1 }).success).toBe(
      true,
    );
    expect(sessionResult.safeParse({ error: "navigation" }).success).toBe(
      false,
    );
    const digest = "a".repeat(64);
    const receipt = {
      kind: "browser-v2",
      session: "8f9c2b8e-3d7a-4c1e-9b2a-1f2e3d4c5b6a",
      observation: 2,
      sourceId: "0b7e2c1d-4a5f-4e6b-8c9d-0e1f2a3b4c5d",
      url: "https://pricing.example/plans",
      location: "https://pricing.example/plans?billing=monthly",
      state: "Monthly billing selected",
      billing: "monthly",
      time: 1_765_000_000_000,
      path,
      documents: [
        {
          url: "https://pricing.example/plans",
          requested: "http://pricing.example/plans",
          digest,
          hops: 1,
          resources: 4,
        },
      ],
      menu: {
        controls: [
          {
            ref: "2.c4",
            role: "combobox",
            name: "Currency",
            nth: 0,
            options: [{ ref: "2.c4.o1", label: "USD", index: 0 }],
          },
        ],
        links: [
          {
            ref: "2.l1",
            url: "https://pricing.example/team",
            text: "Team plan",
            nth: 0,
          },
        ],
        sections: [{ ref: "2.h1", name: "Compare plans", nth: 0 }],
      },
      screenshotDigest: digest,
      fetched: { documents: 0, resources: 1, bytes: 512, fills: 1, skipped: 0 },
      sends: [0, 0],
    };
    expect(browserReceipt.parse(receipt)).toEqual(receipt);
    for (const broken of [
      { ...receipt, kind: "browser-v1" },
      { ...receipt, screenshotDigest: "ABC" },
      { ...receipt, path: [] },
      { ...receipt, stopped: { step: 0, reason: "missing" } },
      {
        ...receipt,
        menu: {
          ...receipt.menu,
          links: [{ ...receipt.menu.links[0], ref: "2.x1" }],
        },
      },
    ])
      expect(browserReceipt.safeParse(broken).success).toBe(false);
  });

  // A served address of `length` characters, as Chromium reports it.
  const served = (length: number, fill = "x", head = "https://a.example/?") =>
    head + fill.repeat(length - head.length);

  it("reads every probe output the schema accepts within probeBytes", () => {
    // The largest probe output: 48 distinct misses at 2,048 characters, every character one
    // JSON escapes (a raw backslash, which Chromium keeps in a query).
    const worst = {
      misses: Array.from({ length: SESSION_LIMITS.probeMisses }, (_, i) => ({
        url: served(
          SESSION_LIMITS.urlCharacters,
          "\\",
          `https://a${i}.example/?`,
        ),
        type: "stylesheet",
      })),
    };
    expect(probeResult.safeParse(worst).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(worst))).toBeLessThanOrEqual(
      SESSION_LIMITS.probeBytes,
    );
    // The review's case: 48 signed image addresses of 2,000 plain characters.
    const signed = {
      misses: Array.from({ length: SESSION_LIMITS.probeMisses }, (_, i) => ({
        url: served(2_000, "s", `https://img${i}.example/p.png?sig=`),
        type: "image",
      })),
    };
    expect(probeResult.safeParse(signed).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(signed))).toBeLessThanOrEqual(
      SESSION_LIMITS.probeBytes,
    );
  });

  it("accepts only addresses as Chromium serializes them in VM output", () => {
    for (const url of [
      "https://a.example/é",
      "https://a.example/a b",
      "https://a.example/\u0001",
      "https://a.example/ ",
      "ftp://a.example/x",
      "//a.example/x",
      "javascript:alert(1)",
      served(SESSION_LIMITS.urlCharacters + 1),
    ]) {
      expect(
        probeResult.safeParse({ misses: [{ url, type: "image" }] }).success,
        url,
      ).toBe(false);
      expect(
        sessionResult.safeParse({ error: "leftPage", target: url }).success,
        url,
      ).toBe(false);
    }
    for (const url of [
      "https://[2606:4700:4700::1111]/a?b=c\\d&e=%7Bf%7D",
      "http://xn--bcher-kva.example/",
      served(SESSION_LIMITS.urlCharacters),
    ])
      expect(
        probeResult.safeParse({ misses: [{ url, type: "font" }] }).success,
        url,
      ).toBe(true);
  });

  it("fits a printable-ASCII observation at every cap within resultTrimBytes", () => {
    const text = (length: number) => "x".repeat(length);
    const role = "menuitemcheckbox";
    // Everything in view, so the program's trim can drop nothing; 4 selects list 12 options.
    const worst = {
      steps: Array.from({ length: SESSION_LIMITS.captureSteps }, () => ({
        signature: text(2_100),
        role,
        name: text(SESSION_LIMITS.nameCharacters),
        state: "collapsed",
        option: text(SESSION_LIMITS.nameCharacters),
        sends: 1_000,
      })),
      final: {
        url: served(SESSION_LIMITS.urlCharacters),
        location: served(SESSION_LIMITS.urlCharacters),
        title: text(SESSION_LIMITS.titleCharacters),
        text: text(SESSION_LIMITS.textCharacters),
        billing: "monthly",
        controls: Array.from({ length: SESSION_LIMITS.controls }, (_, i) => ({
          role,
          name: text(SESSION_LIMITS.nameCharacters),
          nth: SESSION_LIMITS.candidates - 1,
          inView: true,
          selected: false,
          checked: false,
          expanded: false,
          index: 9_999,
          ...(i < SESSION_LIMITS.selectsWithOptions && {
            options: Array.from(
              { length: SESSION_LIMITS.optionsPerSelect },
              () => ({
                label: text(SESSION_LIMITS.optionCharacters),
                selected: false,
              }),
            ),
          }),
        })),
        links: Array.from({ length: SESSION_LIMITS.links }, () => ({
          text: text(SESSION_LIMITS.nameCharacters),
          url: served(SESSION_LIMITS.linkUrlCharacters),
          nth: SESSION_LIMITS.candidates - 1,
          inView: true,
        })),
        headings: Array.from({ length: SESSION_LIMITS.headings }, () => ({
          name: text(SESSION_LIMITS.nameCharacters),
          level: 3,
          nth: SESSION_LIMITS.candidates - 1,
          inView: true,
        })),
      },
      misses: Array.from({ length: SESSION_LIMITS.stepMisses }, () => ({
        url: served(SESSION_LIMITS.urlCharacters),
        type: "stylesheet",
        step: SESSION_LIMITS.captureSteps - 1,
      })),
      stopped: { step: SESSION_LIMITS.captureSteps - 1, reason: "missing" },
    };
    expect(sessionResult.safeParse(worst).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(worst))).toBeLessThanOrEqual(
      SESSION_LIMITS.resultTrimBytes,
    );
    // Only 4 selects report their options; a fifth makes the output invalid.
    const fifth = structuredClone(worst);
    fifth.final.controls[4] = {
      ...fifth.final.controls[4]!,
      options: [{ label: "USD", selected: true }],
    };
    expect(sessionResult.safeParse(fifth).success).toBe(false);
    // What the program writes when trimming is not enough is readable.
    expect(SESSION_LIMITS.resultTrimBytes).toBeLessThan(
      SESSION_LIMITS.resultBytes,
    );
    const oversize = { error: "oversize", step: 8 };
    expect(sessionResult.parse(oversize)).toEqual(oversize);
  });

  it("refuses with a reason and no address", () => {
    const error = new SessionUnavailable("large");
    expect(error).toBeInstanceOf(Error);
    expect(error.reason).toBe("large");
    expect(error.message).toBe("Browser session unavailable");
  });
});
