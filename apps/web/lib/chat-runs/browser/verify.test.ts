import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evidenceDigest } from "../settlement";
import { canonicalDigest } from "../store";
import type { RunAction, SourceCapture } from "../types";
import { screenshotPng } from "./fixtures";
import {
  buildObservation,
  resolveCall,
  sessionsOf,
  type SessionSuccess,
} from "./session";
import { browserReceipt } from "./session-types";
import { verifyBrowser } from "./verify";

// T-V1: session captures are evidence only when they equal their receipt, session rules apply
// once a session exists, and Phase D's rules and strings stay as they were otherwise.

const PAGE = "https://pricing.example/plans";
const OLD = "http://pricing.example/old";
const FAQ = "https://other.example/faq";
const PNG = screenshotPng();
const PNG_DIGEST = createHash("sha256").update(PNG).digest("hex");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const MISMATCH =
  "A browser observation does not match its saved action. Obtain a new permitted view.";
const NOT_CAPTURED =
  "No browser view was captured. Use an allowed public page and verify its observed state, or explain the barrier to the owner.";
const NO_DESTINATION =
  "There is no authorized browser destination for this request.";

let ids = 1;
const uuid = () =>
  `00000000-0000-4000-8000-${String(ids++).padStart(12, "0")}`;

type Final = SessionSuccess["final"];
function final(url: string, billing: Final["billing"] = null): Final {
  return {
    url,
    location: url,
    title: "Example plans",
    text: "Example plans\nUSD 9 per user, paid monthly",
    billing,
    controls: [
      { role: "button", name: "Monthly", nth: 0, inView: true, selected: billing === "monthly" },
      { role: "button", name: "Annual", nth: 0, inView: true, selected: billing === "annual" },
    ],
    links: [{ text: "Team plan", url: "https://pricing.example/team", nth: 0, inView: true }],
    headings: [],
  };
}

function call(tool: string, input: unknown, batch: number): RunAction {
  const id = uuid();
  return {
    id,
    callId: "call-" + id,
    tool,
    effect: "read",
    input,
    batch,
    ordinal: 0,
    goalVersion: 1,
    state: "pending",
    result: null,
    receipt: null,
    digest: "digest",
  };
}

/** A succeeded session call and its capture as `readSources` returns it. */
function observed(
  action: RunAction,
  earlier: RunAction[],
  steps: SessionSuccess["steps"],
  page: Final,
  redirectTo?: string,
) {
  const resolved = resolveCall(action, sessionsOf(earlier));
  if ("refusal" in resolved) throw Error(resolved.refusal);
  const built = buildObservation({
    plan: resolved,
    documents: resolved.documents.map((d) => ({
      url: d.url ?? redirectTo ?? d.requested,
      requested: d.requested,
      digest: d.digest ?? sha(d.requested),
      hops: d.hops ?? (redirectTo ? 1 : 0),
      resources: 0,
    })),
    result: {
      steps: [
        ...resolved.replayed.map((s) => ({ signature: s.signature, sends: 0 })),
        ...steps,
      ],
      final: page,
    },
    screenshot: PNG,
    sourceId: uuid(),
    time: 1,
    fetched: { documents: 1, resources: 0, bytes: 1, fills: 0, skipped: 0 },
  });
  if ("refusal" in built) throw Error(built.refusal);
  const { screenshot: _png, ...capture } = built.capture;
  return {
    action: {
      ...action,
      state: "succeeded",
      result: built.output,
      receipt: built.receipt,
    } as RunAction,
    capture: {
      ...capture,
      actionId: action.id,
      digest: sha(capture.passage),
      screenshotDigest: PNG_DIGEST,
    } as SourceCapture,
  };
}

function openAt(url: string, redirectTo?: string, batch = 1) {
  return observed(
    call("browser_open", { url }, batch),
    [],
    [{ signature: "open:" + (redirectTo ?? url), sends: 0 }],
    final(redirectTo ?? url),
    redirectTo,
  );
}

function selectMonthly(open: RunAction, batch = 2) {
  return observed(
    call("browser_act", { session: open.id, steps: [{ action: "click", ref: "1.c1" }] }, batch),
    [open],
    [{ signature: "click:button:Monthly:0:selected", name: "Monthly", state: "selected", sends: 0 }],
    final(PAGE, "monthly"),
  );
}

function check(
  request: string,
  sources: SourceCapture[],
  actions: RunAction[],
  answer = "The monthly price is USD 9.",
) {
  const failures: string[] = [];
  verifyBrowser(request, answer, sources, actions, failures);
  return failures;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("T-V1 session captures", () => {
  const request = `Use the browser to switch to monthly billing at ${PAGE}.`;
  const open = openAt(PAGE);
  const monthly = selectMonthly(open.action);
  const actions = [open.action, monthly.action];
  const sources = [open.capture, monthly.capture];

  it("accepts captures that equal their receipts", () => {
    expect(check(request, sources, actions)).toEqual([]);
    expect(monthly.capture.browserState).toBe("Monthly billing selected");
    expect(monthly.capture.browserSteps).toEqual(
      browserReceipt.parse(monthly.action.receipt).path.map(({ label, url }) => (url ? { label, url } : { label })),
    );
  });

  it.each([
    ["url", { url: "https://pricing.example/plans?x=1" }],
    ["location", { browserLocation: "https://pricing.example/plans#annual" }],
    ["steps", { browserSteps: [{ label: "Opened the page", url: PAGE }, { label: "Selected “Annual”" }] }],
    ["steps' address", { browserSteps: [{ label: "Opened the page", url: FAQ }, { label: "Selected “Monthly”" }] }],
    ["state", { browserState: "Annual billing selected" }],
    ["session", { browserSession: uuid() }],
    ["screenshot", { screenshotDigest: sha("another image") }],
    ["source id", { id: uuid() }],
    ["status", { status: 203 }],
    ["passage", { passage: "  " }],
  ] as const)("refuses a capture whose %s differs from its receipt", (_, change) => {
    const tampered = { ...monthly.capture, ...change } as SourceCapture;
    const failures = check(request, [open.capture, tampered], actions);
    expect(failures).toContain(MISMATCH);
  });

  it("refuses a capture without its succeeded session action or a valid receipt", () => {
    const variants: RunAction[] = [
      { ...monthly.action, state: "failed" },
      { ...monthly.action, tool: "browse_page" },
      { ...monthly.action, receipt: { ...browserReceipt.parse(monthly.action.receipt), kind: "browser-v1" } },
      { ...monthly.action, receipt: { ...browserReceipt.parse(monthly.action.receipt), session: uuid() } },
      { ...monthly.action, id: uuid() },
      // A receipt whose document is no longer a public address.
      {
        ...monthly.action,
        receipt: {
          ...browserReceipt.parse(monthly.action.receipt),
          documents: [{ ...browserReceipt.parse(monthly.action.receipt).documents[0]!, url: "http://localhost/plans" }],
        },
      },
    ];
    for (const variant of variants)
      expect(check(request, sources, [open.action, variant])).toContain(MISMATCH);
  });

  it("lets a capture reached by redirect satisfy the address the owner named", () => {
    const redirected = openAt(OLD, PAGE);
    expect(redirected.capture.url).toBe(PAGE);
    const monthlyAfter = selectMonthly(redirected.action);
    const named = `Use the browser to switch to monthly billing at ${OLD}.`;
    expect(
      check(named, [redirected.capture, monthlyAfter.capture], [redirected.action, monthlyAfter.action]),
    ).toEqual([]);
    // The final address works as well, since the session ended there.
    expect(check(request, [redirected.capture, monthlyAfter.capture], [redirected.action, monthlyAfter.action])).toEqual([]);
  });

  it("requires each named page from a session that started there", () => {
    const faq = openAt(FAQ);
    const followed = observed(
      call("browser_act", { session: faq.action.id, steps: [{ action: "follow", url: PAGE }] }, 2),
      [faq.action],
      [{ signature: "follow:" + PAGE, name: "Plans", sends: 0 }],
      final(PAGE, "monthly"),
    );
    // A session that opened the FAQ and followed a link to the page does not open the named page.
    expect(check(request, [faq.capture, followed.capture], [faq.action, followed.action])).toEqual([
      "Open the requested interactive page at " + PAGE,
      "Capture the monthly billing view at " + PAGE + " and confirm the selection.",
    ]);
  });

  it("requires each requested view at each named page, with Phase D's strings", () => {
    expect(check(request, [open.capture], [open.action])).toEqual([
      "Capture the monthly billing view at " + PAGE + " and confirm the selection.",
    ]);
    const both = `Use the browser to compare monthly and annual billing at ${PAGE} and ${FAQ}.`;
    expect(check(both, sources, actions)).toEqual([
      "Capture the annual billing view at " + PAGE + " and confirm the selection.",
      "Open the requested interactive page at " + FAQ,
      "Capture the monthly billing view at " + FAQ + " and confirm the selection.",
      "Capture the annual billing view at " + FAQ + " and confirm the selection.",
    ]);
  });

  it("requires a requested view somewhere when no page is named", () => {
    const unnamed = "Use the browser to switch the vendor's pricing page to monthly billing.";
    expect(check(unnamed, [open.capture], [open.action])).toEqual([
      "Capture the monthly billing view and confirm the selection.",
    ]);
    expect(check(unnamed, sources, actions)).toEqual([]);
  });

  it("says no view was captured when a session never succeeded", () => {
    const failed = { ...call("browser_open", { url: PAGE }, 1), state: "failed", result: { error: "x" } } as RunAction;
    expect(check(request, [], [failed])).toEqual([NOT_CAPTURED]);
    // An answer that claims a click needs a view even when the request did not ask.
    expect(check("Compare the vendors' prices.", [], [failed], "I clicked the monthly toggle.")).toEqual([
      NOT_CAPTURED,
    ]);
    expect(check("Compare the vendors' prices.", [], [failed])).toEqual([]);
  });

  it("never asks for an operator destination in session mode", () => {
    expect(check(request, sources, actions)).not.toContain(NO_DESTINATION);
  });
});

describe("T-V1 Phase D rules without a session (F11)", () => {
  const request = `Use the browser to switch to monthly billing at ${PAGE}.`;
  const page = call("browse_page", { url: PAGE, view: "monthly" }, 1);
  const pageAction = { ...page, state: "succeeded" } as RunAction;
  const capture: SourceCapture = {
    id: uuid(),
    actionId: page.id,
    url: PAGE,
    title: "Example plans",
    status: 200,
    passage: "USD 9 per user, paid monthly",
    digest: sha("USD 9"),
    browserState: "Monthly billing selected",
    screenshotDigest: PNG_DIGEST,
  };

  it("keeps Phase D's destination rule and strings", () => {
    expect(check(request, [capture], [pageAction])).toEqual([NO_DESTINATION]);
    vi.stubEnv("CHAT_TASK_BROWSER_PAGES", JSON.stringify({ [PAGE]: [] }));
    expect(check(request, [capture], [pageAction])).toEqual([]);
    expect(check(request, [{ ...capture, browserState: "Annual billing selected" }], [pageAction])).toEqual([
      MISMATCH,
      NOT_CAPTURED,
    ]);
    const observe = { ...page, input: { url: PAGE, view: "observe" }, state: "succeeded" } as RunAction;
    expect(check(request, [{ ...capture, browserState: "Public page as opened" }], [observe])).toEqual([
      "Capture the monthly billing view at " + PAGE + " and confirm the selection.",
    ]);
    expect(check(request, [], [])).toEqual([NOT_CAPTURED]);
  });

  it("checks a Phase D capture by Phase D's rule beside a session", () => {
    vi.stubEnv("CHAT_TASK_BROWSER_PAGES", JSON.stringify({ [PAGE]: [] }));
    const open = openAt(PAGE);
    // The session's rules apply, and the Phase D capture still counts for the named page.
    expect(check(request, [capture, open.capture], [pageAction, open.action])).toEqual([]);
    expect(
      check(request, [{ ...capture, url: FAQ }, open.capture], [pageAction, open.action]),
    ).toEqual([MISMATCH, "Capture the monthly billing view at " + PAGE + " and confirm the selection."]);
  });
});

describe("T-V1 evidence digest", () => {
  it("is unchanged for pages without a session", () => {
    const pages = [
      { id: "a", url: PAGE, title: "Plans", status: 200, digest: "d1" },
      {
        id: "b",
        url: PAGE,
        title: "Plans",
        status: 200,
        digest: "d2",
        browserState: "Monthly billing selected",
        screenshotDigest: PNG_DIGEST,
      },
    ];
    expect(evidenceDigest(pages, [])).toBe(
      canonicalDigest({
        pages: [
          { id: "a", url: PAGE, title: "Plans", status: 200, digest: "d1" },
          {
            browserState: "Monthly billing selected",
            screenshotDigest: PNG_DIGEST,
            id: "b",
            url: PAGE,
            title: "Plans",
            status: 200,
            digest: "d2",
          },
        ],
        documents: [],
      }),
    );
  });

  // The end-to-end tamper cases are I8 in browser-sessions.integration.test.ts.
  it("changes when a session capture's steps or location change", () => {
    const session = {
      id: "s",
      url: PAGE,
      title: "Plans",
      status: 200,
      digest: "d3",
      browserState: "Monthly billing selected",
      screenshotDigest: PNG_DIGEST,
      browserSession: "session-1",
      browserLocation: PAGE,
      browserSteps: [
        { label: "Opened the page", url: PAGE },
        { label: "Selected “Monthly”" },
      ],
    };
    const base = evidenceDigest([session], []);
    expect(
      evidenceDigest(
        [{ ...session, browserSteps: session.browserSteps.slice(0, 1) }],
        [],
      ),
    ).not.toBe(base);
    expect(
      evidenceDigest([{ ...session, browserLocation: PAGE + "?period=monthly" }], []),
    ).not.toBe(base);
    expect(
      evidenceDigest([{ ...session, browserSession: "session-2" }], []),
    ).not.toBe(base);
    // Without a session the same fields are not part of the digest.
    const {
      browserSession: _session,
      browserLocation: _location,
      browserSteps: _steps,
      ...plain
    } = session;
    expect(
      evidenceDigest(
        [{ ...plain, browserLocation: PAGE + "?other", browserSteps: [] }],
        [],
      ),
    ).toBe(evidenceDigest([plain], []));
  });
});
