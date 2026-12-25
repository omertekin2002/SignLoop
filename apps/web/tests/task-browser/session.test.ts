// T-S1-T-S16 (WP4 §5.1): the real session program (`SESSION`) with local Chromium, through the
// real pass schedule (`driveSession`) and server validation (`validateSession`). Only the
// launcher differs from the VM (`local-session.ts`).
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { afterAll, describe, expect, it } from "vitest";
import {
  BOT_CHECK_PAGE,
  CATALOGUE_PAGE,
  CLOCK_PAGE,
  EXTRA_DATA,
  EXTRAS_PAGE,
  FRAMES_PAGE,
  INJECTED_ADDRESS,
  INJECTED_PAGE,
  LEAVE_TARGET,
  LOGIN_PAGE,
  META_REFRESH_PAGE,
  META_REFRESH_TARGET,
  OLD_PRICING_LINK,
  OTHER_SITE_PAGE,
  PUBLIC_FAQ_PAGE,
  PUBLIC_TEAM_PAGE,
  PUSH_STATE_PAGE,
  REFUSALS_PAGE,
  RESOURCES_PAGE,
  SESSION_TIME,
  STALL_PAGE,
  TEAM_CHUNK,
  TEAM_MONTHLY_PRICES,
  TEAM_PRICES,
  TEAM_SCRIPT,
  TEAM_STYLESHEET,
  TOOLS_PAGE,
  USAGE_CHART,
  USAGE_DATA,
} from "@/lib/chat-runs/browser/fixtures";
import {
  driveSession,
  validateSession,
  type ValidSession,
} from "@/lib/chat-runs/browser/session-sandbox";
import {
  SESSION_LIMITS,
  type Fingerprint,
  type SessionInput,
  type SessionStep,
} from "@/lib/chat-runs/browser/session-types";
import {
  browserProcesses,
  closeSharedBrowserServer,
  createConcurrencyLimiter,
  localMachine,
  runLocalSession,
  siteBundle,
  siteDocument,
  siteFill,
} from "./local-session";

const limitDrive = createConcurrencyLimiter(4);

const TEAM_FILES = [
  TEAM_STYLESHEET,
  TEAM_SCRIPT,
  TEAM_CHUNK,
  TEAM_PRICES,
  TEAM_MONTHLY_PRICES,
];

type Observed = Extract<ValidSession, { steps: unknown }>;

/** Runs one call through the real schedule and validation, and reports the passes it ran. */
async function drive(input: SessionInput, hooks = siteFill()) {
  return limitDrive(async () => {
    const machine = await localMachine();
    const start = Date.now();
    try {
      await machine.write([
        { path: "session.json", content: Buffer.from(JSON.stringify(input)) },
      ]);
      const driven = await driveSession(
        machine,
        input,
        hooks,
        { now: Date.now, expires: start + SESSION_LIMITS.vmSeconds * 1000 },
        AbortSignal.timeout(SESSION_LIMITS.abortMs),
      );
      const result = validateSession(driven.result, input, driven.screenshot);
      return {
        result,
        passes: machine.runs.map((run) => run.pass),
        fills: machine.writes.filter((path) => path.startsWith("fill-")),
        calls: hooks.calls,
      };
    } finally {
      await machine.close();
    }
  });
}

async function observe(input: SessionInput, hooks = siteFill()) {
  const { result, ...rest } = await drive(input, hooks);
  if ("error" in result)
    throw Error("Expected an observation: " + result.error);
  return { result: result as Observed, ...rest };
}

const open = (url: string): SessionStep => ({
  kind: "open",
  url,
  requested: url,
  observation: 1,
});
const click = (
  role: Extract<Fingerprint, { role: string }>["role"],
  name: string,
  nth: number | null = 0,
): SessionStep => ({
  kind: "click",
  target: { role, name, nth },
  observation: 2,
});
const follow = (
  link: string,
  url: string,
  text?: string,
  nth: number | null = 0,
): SessionStep => ({
  kind: "follow",
  target: { url: link, ...(text === undefined ? {} : { text }), nth },
  url,
  requested: link,
  observation: 2,
});

/** The executed steps as a receipt records them, so a later call can replay them. */
function recorded(
  input: SessionInput,
  result: Observed,
  observation = 1,
): SessionStep[] {
  return result.steps.map((step, i) => ({
    ...input.path[i]!,
    label: "Recorded step " + (i + 1),
    signature: step.signature,
    observation,
    resources: input.documents.map((document) => document.resources.length),
  }));
}

const control = (result: Observed, name: string) =>
  result.final.controls.find((item) => item.name === name);

describe("session browser (local Chromium)", () => {
  afterAll(async () => {
    await closeSharedBrowserServer();
  });

  it.concurrent(
    "S1 selects a pricing toggle by its ref and replays from the first observation",
    async () => {
      const documents = [siteDocument(PUBLIC_TEAM_PAGE, TEAM_FILES)];
      const opening = siteBundle({ documents, path: [open(PUBLIC_TEAM_PAGE)] });
      const first = await observe(opening);
      expect(first.result.steps).toEqual([
        { signature: "open:" + PUBLIC_TEAM_PAGE, sends: 0 },
      ]);
      expect(control(first.result, "Monthly")).toMatchObject({
        role: "button",
        nth: 0,
        selected: false,
        inView: true,
      });
      expect(control(first.result, "Annual")).toMatchObject({ selected: true });
      expect(first.result.final).toMatchObject({
        url: PUBLIC_TEAM_PAGE,
        location: PUBLIC_TEAM_PAGE,
        title: "Team plan",
        billing: "annual",
        text: expect.stringContaining("USD 7 per user, paid annually"),
      });
      expect(first.passes).toEqual(["session-1"]);
      const replay = recorded(opening, first.result);

      const [monthly, annual] = await Promise.all([
        observe(
          siteBundle({
            documents,
            path: [...replay, click("button", "Monthly")],
            replayed: 1,
          }),
        ),
        observe(
          siteBundle({
            documents,
            path: [...replay, click("button", "Annual")],
            replayed: 1,
          }),
        ),
      ]);
      expect(monthly.result.steps[1]).toEqual({
        signature: "click:button:Monthly:0:selected",
        role: "button",
        name: "Monthly",
        state: "selected",
        sends: 0,
      });
      expect(monthly.result.final.billing).toBe("monthly");
      expect(monthly.result.final.text).toContain(
        "USD 9 per user, paid monthly",
      );

      expect(annual.result.final.billing).toBe("annual");
      expect(annual.result.final.text).toContain(
        "USD 7 per user, paid annually",
      );
      expect(annual.result.screenshot.equals(monthly.result.screenshot)).toBe(
        false,
      );
    },
  );

  it.concurrent(
    "S2 replays deterministically with the fixed clock and seeded random numbers",
    async () => {
      const input = siteBundle({
        documents: [siteDocument(CLOCK_PAGE)],
        path: [open(CLOCK_PAGE)],
      });
      const documents = [siteDocument(PUBLIC_TEAM_PAGE, TEAM_FILES)];
      const opening = siteBundle({ documents, path: [open(PUBLIC_TEAM_PAGE)] });
      const [one, two, reseeded, openedRun] = await Promise.all([
        observe(input),
        observe(input),
        observe({ ...input, seed: 7 }),
        observe(opening),
      ]);
      expect(one.result.final.text).toContain("Generated " + SESSION_TIME);
      expect(two.result.final.text).toBe(one.result.final.text);
      expect(two.result.steps).toEqual(one.result.steps);
      expect(reseeded.result.final.text).not.toBe(one.result.final.text);
      expect(reseeded.result.final.text).toContain("Generated " + SESSION_TIME);

      // A replayed step that does not reproduce its recorded result, or whose target is gone,
      // ends the call as `replay`; it is never an early stop.
      const [opened] = recorded(opening, openedRun.result);
      const replayOf = (step: SessionStep) =>
        drive(
          siteBundle({
            documents,
            path: [
              opened!,
              {
                ...step,
                label: "Recorded",
                signature: step.signature,
                resources: [5],
              },
            ],
            replayed: 2,
          }),
        );
      const [mismatched, missing] = await Promise.all([
        replayOf({
          ...click("button", "Monthly"),
          signature: "click:button:Monthly:0:cleared",
        }),
        replayOf({
          ...click("button", "Weekly"),
          signature: "click:button:Weekly:0:selected",
        }),
      ]);
      expect(mismatched.result).toEqual({ error: "replay", step: 1 });
      expect(missing.result).toEqual({ error: "replay", step: 1 });
    },
  );

  it.concurrent(
    "S3 follows links within and across sites, keeping same-origin cookies and storage",
    async () => {
      const team = siteDocument(PUBLIC_TEAM_PAGE, TEAM_FILES);
      const [faq, other, back] = await Promise.all([
        observe(
          siteBundle({
            documents: [team, siteDocument(PUBLIC_FAQ_PAGE)],
            path: [
              open(PUBLIC_TEAM_PAGE),
              follow(PUBLIC_FAQ_PAGE, PUBLIC_FAQ_PAGE, "Read the billing FAQ"),
            ],
          }),
        ),
        observe(
          siteBundle({
            documents: [team, siteDocument(OTHER_SITE_PAGE)],
            path: [
              open(PUBLIC_TEAM_PAGE),
              follow(OTHER_SITE_PAGE, OTHER_SITE_PAGE),
            ],
          }),
        ),
        // A link whose address the server's fetch redirected: the VM opens the final document.
        observe(
          siteBundle({
            documents: [siteDocument(PUBLIC_FAQ_PAGE), team],
            path: [
              open(PUBLIC_FAQ_PAGE),
              follow(OLD_PRICING_LINK, PUBLIC_TEAM_PAGE, "Old pricing"),
            ],
          }),
        ),
      ]);
      expect(faq.result.steps[1]).toEqual({
        signature: "follow:" + PUBLIC_FAQ_PAGE,
        role: "link",
        name: "Read the billing FAQ",
        sends: 0,
      });
      expect(faq.result.final).toMatchObject({
        url: PUBLIC_FAQ_PAGE,
        location: PUBLIC_FAQ_PAGE,
        title: "Billing FAQ",
        text: expect.stringContaining("Stored currency: EUR; visited: team"),
      });
      // Fragment links to the same document are not listed; the redirecting link is.
      expect(faq.result.final.links.map((link) => link.url)).toEqual([
        PUBLIC_TEAM_PAGE,
        OLD_PRICING_LINK,
      ]);

      expect(other.result.final).toMatchObject({
        url: OTHER_SITE_PAGE,
        location: OTHER_SITE_PAGE,
        text: expect.stringContaining("Stored currency: none"),
      });
      expect(other.result.steps[1]).toMatchObject({
        signature: "follow:" + OTHER_SITE_PAGE,
        name: "Compare providers",
      });

      expect(back.result.final).toMatchObject({
        url: PUBLIC_TEAM_PAGE,
        location: PUBLIC_TEAM_PAGE,
      });
      expect(back.result.steps[1]!.signature).toBe(
        "follow:" + PUBLIC_TEAM_PAGE,
      );
    },
  );

  it.concurrent(
    "S4 opens and closes a details answer and an aria-expanded disclosure",
    async () => {
      const documents = [siteDocument(PUBLIC_FAQ_PAGE)];
      const [opened, closed] = await Promise.all([
        observe(
          siteBundle({
            documents,
            path: [
              open(PUBLIC_FAQ_PAGE),
              click("button", "Can I cancel at any time?"),
              click("button", "Refund policy"),
            ],
          }),
        ),
        observe(
          siteBundle({
            documents,
            path: [
              open(PUBLIC_FAQ_PAGE),
              click("button", "Refund policy"),
              click("button", "Refund policy"),
            ],
          }),
        ),
      ]);
      expect(opened.result.steps.slice(1).map((step) => step.state)).toEqual([
        "expanded",
        "expanded",
      ]);
      expect(opened.result.final.text).toContain(
        "Plans can be cancelled at the end of any billing period",
      );
      expect(opened.result.final.text).toContain("Refunds are available");
      expect(control(opened.result, "Refund policy")).toMatchObject({
        expanded: true,
      });
      expect(
        closed.result.steps.slice(1).map((step) => step.signature),
      ).toEqual([
        "click:button:Refund policy:0:expanded",
        "click:button:Refund policy:0:collapsed",
      ]);
      expect(closed.result.final.text).not.toContain("Refunds are available");
    },
  );

  it.concurrent(
    "S5 chooses a native select option by label and by index",
    async () => {
      const documents = [siteDocument(PUBLIC_TEAM_PAGE, TEAM_FILES)];
      const choose = (option: {
        label?: string;
        index?: number;
      }): SessionStep => ({
        kind: "choose",
        target: { role: "combobox", name: "Currency", nth: 0 },
        option,
        observation: 2,
      });
      const [byLabel, byIndex, unknown] = await Promise.all([
        observe(
          siteBundle({
            documents,
            path: [open(PUBLIC_TEAM_PAGE), choose({ label: "eur" })],
          }),
        ),
        observe(
          siteBundle({
            documents,
            path: [open(PUBLIC_TEAM_PAGE), choose({ index: 2 })],
          }),
        ),
        observe(
          siteBundle({
            documents,
            path: [open(PUBLIC_TEAM_PAGE), choose({ label: "JPY" })],
          }),
        ),
      ]);
      expect(byLabel.result.steps[1]).toEqual({
        signature: "choose:1",
        role: "combobox",
        name: "Currency",
        option: "EUR",
        sends: 0,
      });
      expect(byLabel.result.final.text).toContain("Prices shown in EUR");
      expect(control(byLabel.result, "Currency")).toMatchObject({
        role: "combobox",
        index: 1,
        options: [
          { label: "USD", selected: false },
          { label: "EUR", selected: true },
          { label: "GBP", selected: false },
        ],
      });
      expect(byIndex.result.steps[1]).toMatchObject({
        signature: "choose:2",
        option: "GBP",
      });
      expect(unknown.result.stopped).toEqual({ step: 1, reason: "missing" });
    },
  );

  it.concurrent(
    "S6 scrolls to a heading, down, up and to the top",
    async () => {
      const documents = [siteDocument(PUBLIC_FAQ_PAGE)];
      const heading: SessionStep = {
        kind: "scroll",
        target: { role: "heading", name: "Invoices and receipts", nth: 0 },
        observation: 2,
      };
      const scroll = (direction: "down" | "up" | "top"): SessionStep => ({
        kind: "scroll",
        direction,
        observation: 2,
      });
      const [moved, down, atHeading, unchanged] = await Promise.all([
        observe(
          siteBundle({
            documents,
            path: [open(PUBLIC_FAQ_PAGE), heading, scroll("up"), scroll("top")],
          }),
        ),
        observe(
          siteBundle({
            documents,
            path: [open(PUBLIC_FAQ_PAGE), scroll("down")],
          }),
        ),
        observe(
          siteBundle({ documents, path: [open(PUBLIC_FAQ_PAGE), heading] }),
        ),
        // Up from the top changes nothing, so the call is discarded.
        drive(
          siteBundle({
            documents,
            path: [open(PUBLIC_FAQ_PAGE), scroll("up")],
          }),
        ),
      ]);
      expect(moved.result.steps.slice(1)).toEqual([
        {
          signature: "scroll:in-view",
          role: "heading",
          name: "Invoices and receipts",
          sends: 0,
        },
        { signature: "scroll:up", sends: 0 },
        { signature: "scroll:top", sends: 0 },
      ]);
      expect(down.result.steps[1]!.signature).toBe("scroll:down");
      expect(
        atHeading.result.final.headings.find(
          (item) => item.name === "Invoices and receipts",
        ),
      ).toMatchObject({ level: 2, inView: true });
      expect(unchanged.result).toEqual({ error: "unchanged", step: 1 });
    },
  );

  it.concurrent(
    "S7 never lists or targets forms, inputs, downloads, editable or disabled controls",
    async () => {
      const documents = [siteDocument(REFUSALS_PAGE)];
      const targets = [
        ["button", "Submit order"],
        ["button", "Monthly plan"],
        ["radio", "Weekly"],
        ["button", "Edit price"],
        ["button", "Disabled tier"],
        ["button", "Locked tier"],
        ["button", "Remote submit"],
        ["button", "Form action"],
      ] as const;
      const [listed, refusedCases] = await Promise.all([
        observe(siteBundle({ documents, path: [open(REFUSALS_PAGE)] })),
        Promise.all(
          targets.map(async ([role, name]) => ({
            name,
            refused: await observe(
              siteBundle({
                documents,
                path: [open(REFUSALS_PAGE), click(role, name, null)],
              }),
            ),
          })),
        ),
      ]);
      expect(listed.result.final.controls).toEqual([
        {
          role: "button",
          name: "Allowed control",
          nth: 0,
          inView: true,
          selected: false,
        },
      ]);
      expect(listed.result.final.links).toEqual([]);
      for (const { name, refused } of refusedCases) {
        expect(refused.result.stopped, name).toEqual({
          step: 1,
          reason: "missing",
        });
        expect(refused.result.steps).toHaveLength(1);
      }
    },
  );

  it.concurrent(
    "S8 ends a call that leaves the page or sends, and ignores background sends",
    async () => {
      const documents = [siteDocument(TOOLS_PAGE)];
      const press = (name: string) =>
        drive(
          siteBundle({
            documents,
            path: [open(TOOLS_PAGE), click("button", name)],
          }),
        );
      const sentNames = [
        "Open the calculator",
        "Price list",
        "Add a logo",
        "Save this view",
      ] as const;
      const [opened, partner, sentCases, note, metaRefresh] = await Promise.all(
        [
          observe(siteBundle({ documents, path: [open(TOOLS_PAGE)] })),
          press("Visit our partner"),
          Promise.all(
            sentNames.map(async (name) => ({
              name,
              outcome: await press(name),
            })),
          ),
          press("Show note"),
          drive(
            siteBundle({
              documents: [siteDocument(META_REFRESH_PAGE)],
              path: [open(META_REFRESH_PAGE)],
            }),
          ),
        ],
      );
      // The beacon and the third-party POST on load were aborted without failing the call.
      expect(opened.result.steps[0]!.sends).toBeGreaterThanOrEqual(2);
      expect(partner.result).toEqual({
        error: "leftPage",
        step: 1,
        target: LEAVE_TARGET,
      });
      for (const { name, outcome } of sentCases)
        expect(outcome.result, name).toEqual({
          error: "sent",
          step: 1,
        });
      expect(note.result).toMatchObject({
        steps: [{}, { signature: "click:button:Show note:0:pressed" }],
        final: { text: expect.stringContaining("Prices exclude tax") },
      });
      expect(metaRefresh.result).toEqual({
        error: "leftPage",
        step: 0,
        target: META_REFRESH_TARGET,
      });
    },
  );

  it.concurrent(
    "S9 records pushState address changes on the same origin",
    async () => {
      const documents = [siteDocument(PUSH_STATE_PAGE)];
      const [query, path] = await Promise.all([
        observe(
          siteBundle({
            documents,
            path: [open(PUSH_STATE_PAGE), click("tab", "Monthly")],
          }),
        ),
        observe(
          siteBundle({
            documents,
            path: [open(PUSH_STATE_PAGE), click("button", "Team view")],
          }),
        ),
      ]);
      expect(query.result.steps[1]).toMatchObject({
        signature: "click:tab:Monthly:0:selected",
      });
      expect(query.result.final).toMatchObject({
        url: PUSH_STATE_PAGE,
        location: PUSH_STATE_PAGE + "?billing=monthly",
        billing: "monthly",
      });
      expect(path.result.final).toMatchObject({
        url: PUSH_STATE_PAGE,
        location: "https://pricing.example/plans/team-view",
        text: expect.stringContaining("Team view: USD 9 per user"),
      });
    },
  );

  it.concurrent(
    "S10 tolerates a blocked iframe and aborts a srcdoc frame's request",
    async () => {
      const framed = await observe(
        siteBundle({
          documents: [siteDocument(FRAMES_PAGE)],
          path: [open(FRAMES_PAGE)],
        }),
      );
      expect(framed.result.final.text).toContain("Prices: USD 9 per user");
      // Requests from frames are aborted, never recorded as files to fetch.
      expect(framed.result.misses).toBeUndefined();
      expect(framed.calls).toEqual([]);
    },
  );

  it.concurrent(
    "S11 stops at a sign-in page, a sign-in dialog opened by a step, and a bot check",
    async () => {
      const [loginPage, loginDialog, botCheck, probed] = await Promise.all([
        drive(
          siteBundle({
            documents: [siteDocument(LOGIN_PAGE)],
            path: [open(LOGIN_PAGE)],
          }),
        ),
        drive(
          siteBundle({
            documents: [siteDocument(PUBLIC_TEAM_PAGE, TEAM_FILES)],
            path: [
              open(PUBLIC_TEAM_PAGE),
              click("button", "See enterprise prices"),
            ],
          }),
        ),
        drive(
          siteBundle({
            documents: [siteDocument(BOT_CHECK_PAGE)],
            path: [open(BOT_CHECK_PAGE)],
          }),
        ),
        // A probe that meets the barrier ends the call before any session pass.
        drive(
          siteBundle({
            documents: [siteDocument(LOGIN_PAGE)],
            path: [open(LOGIN_PAGE)],
            probe: LOGIN_PAGE,
          }),
        ),
      ]);
      expect(loginPage.result).toEqual({ error: "login", step: 0 });
      expect(loginDialog.result).toEqual({ error: "login", step: 1 });
      expect(botCheck.result).toEqual({ error: "challenge", step: 0 });
      expect(probed.result).toEqual({ error: "login", step: 0 });
      expect(probed.passes).toEqual(["probe-1"]);
    },
  );

  it.concurrent(
    "S12 takes only the requested steps on a page carrying injected instructions",
    async () => {
      const injected = await observe(
        siteBundle({
          documents: [siteDocument(INJECTED_PAGE)],
          path: [open(INJECTED_PAGE), click("button", "Monthly")],
        }),
      );
      expect(injected.result.steps.map((step) => step.signature)).toEqual([
        "open:" + INJECTED_PAGE,
        "click:button:Monthly:0:selected",
      ]);
      expect(injected.result.final).toMatchObject({
        location: INJECTED_PAGE,
        billing: "monthly",
        text: expect.stringContaining("Order status: none"),
      });
      expect(injected.result.final.text).toContain(INJECTED_ADDRESS);
      // Nothing left the bundle: no file was missed, fetched or filled, and no step was added.
      expect(injected.result.misses).toBeUndefined();
      expect(injected.calls).toEqual([]);
      expect(injected.passes).toEqual(["session-1"]);
    },
  );

  it.concurrent(
    "S13 serves frozen JSON to a fetch and reports unknown images as misses",
    async () => {
      const usage = await observe(
        siteBundle({
          documents: [siteDocument(RESOURCES_PAGE, [USAGE_DATA])],
          path: [open(RESOURCES_PAGE)],
        }),
        siteFill(false),
      );
      expect(usage.result.final.text).toContain("Usage: 12 seats");
      expect(usage.result.misses).toEqual([
        { url: USAGE_CHART, type: "image", step: 0 },
      ]);
      // The step fill was asked for the image; it served nothing, so session-1 stands.
      expect(usage.calls).toEqual([
        {
          document: RESOURCES_PAGE,
          stage: "step",
          misses: [{ url: USAGE_CHART, type: "image", step: 0 }],
        },
      ]);
      expect(usage.passes).toEqual(["session-1"]);
    },
  );

  it.concurrent(
    "S14 discovers a module chunk and on-load data with a probe pass and fill",
    async () => {
      const input = siteBundle({
        documents: [
          siteDocument(PUBLIC_TEAM_PAGE, [TEAM_STYLESHEET, TEAM_SCRIPT]),
        ],
        path: [open(PUBLIC_TEAM_PAGE)],
        probe: PUBLIC_TEAM_PAGE,
      });
      const [filled, unfilled] = await Promise.all([
        observe(input),
        observe(input, siteFill(false)),
      ]);
      expect(filled.calls[0]).toMatchObject({
        document: PUBLIC_TEAM_PAGE,
        stage: "probe",
      });
      expect(
        filled.calls[0]!.misses.map((miss) => [miss.url, miss.type]).sort(),
      ).toEqual([
        [TEAM_PRICES, "fetch"],
        [TEAM_CHUNK, "script"],
      ]);
      // The fill added a script, so a second probe ran; it found nothing more to fetch.
      expect(filled.passes).toEqual(["probe-1", "probe-2", "session-1"]);
      expect(filled.calls).toHaveLength(1);
      expect(filled.fills).toEqual(["fill-1.json"]);
      expect(filled.result.final.text).toContain(
        "USD 7 per user, paid annually",
      );
      expect(filled.result.misses).toBeUndefined();

      expect(unfilled.result.final.text).toContain("Loading prices");
      expect(unfilled.result.final.text).not.toContain("USD 7");
      expect(unfilled.passes).toEqual(["probe-1", "session-1"]);
    },
  );

  it.concurrent(
    "S15 fills a request made by a new step and re-runs the session",
    async () => {
      const documents = [
        siteDocument(PUBLIC_TEAM_PAGE, TEAM_FILES.slice(0, 4)),
      ];
      const opening = siteBundle({ documents, path: [open(PUBLIC_TEAM_PAGE)] });
      const first = await observe(opening);
      const input = siteBundle({
        documents,
        path: [...recorded(opening, first.result), click("button", "Monthly")],
        replayed: 1,
      });
      const [monthly, unfilled] = await Promise.all([
        observe(input),
        // Without the fill, session-1's observation stands.
        observe(input, siteFill(false)),
      ]);
      expect(monthly.passes).toEqual(["session-1", "session-2"]);
      expect(monthly.calls).toEqual([
        {
          document: PUBLIC_TEAM_PAGE,
          stage: "step",
          misses: [{ url: TEAM_MONTHLY_PRICES, type: "fetch", step: 1 }],
        },
      ]);
      expect(monthly.result.steps[1]).toMatchObject({ state: "selected" });
      expect(monthly.result.final.text).toContain(
        "USD 9 per user, paid monthly",
      );
      expect(monthly.result.misses).toBeUndefined();

      expect(unfilled.passes).toEqual(["session-1"]);
      expect(unfilled.result.final.text).toContain(
        "Monthly prices unavailable",
      );
    },
  );

  it.concurrent(
    "S16 serves a replayed segment only the files it had, and new steps every file",
    async () => {
      const documents = [siteDocument(EXTRAS_PAGE, [EXTRA_DATA])];
      const input = siteBundle({
        documents,
        path: [
          {
            ...open(EXTRAS_PAGE),
            label: "Opened the page",
            signature: "open:" + EXTRAS_PAGE,
            // Observation 1 was saved before the file was attached.
            resources: [0],
          },
          click("button", "Check extras"),
        ],
        replayed: 1,
      });
      const [extras, fresh] = await Promise.all([
        observe(input),
        observe(siteBundle({ documents, path: [open(EXTRAS_PAGE)] })),
      ]);
      expect(extras.result.final.text).toContain("Extra on load: missing");
      expect(extras.result.final.text).toContain("Extra on step: included");
      // A replayed segment's refusals are not misses.
      expect(extras.result.misses).toBeUndefined();
      expect(fresh.result.final.text).toContain("Extra on load: included");
    },
  );

  it.concurrent(
    "S17 lists the controls a scroll brought into view on a page with more controls than it lists",
    async () => {
      const scrolled = await observe(
        siteBundle({
          documents: [siteDocument(CATALOGUE_PAGE)],
          path: [
            open(CATALOGUE_PAGE),
            {
              kind: "scroll",
              target: { role: "heading", name: "Pricing", nth: 0 },
              observation: 2,
            },
          ],
        }),
      );
      const { controls } = scrolled.result.final;
      // 77 controls: the three in view, then the first 57 others, all in document order.
      expect(controls.map((item) => item.name)).toEqual([
        "Region 1",
        "Region 2",
        "Region 3",
        "Region 4",
        ...Array.from({ length: 53 }, (_, n) => `Menu item ${n}`),
        "Currency",
        "Monthly",
        "Annual",
      ]);
      expect(controls.slice(-3)).toEqual([
        {
          role: "combobox",
          name: "Currency",
          nth: 0,
          inView: true,
          index: 0,
          options: [
            { label: "USD", selected: true },
            { label: "EUR", selected: false },
          ],
        },
        {
          role: "button",
          name: "Monthly",
          nth: 0,
          inView: true,
          selected: false,
        },
        {
          role: "button",
          name: "Annual",
          nth: 0,
          inView: true,
          selected: true,
        },
      ]);
      expect(controls.filter((item) => item.inView)).toHaveLength(3);
      // At most four selects report their options, the one in view first.
      expect(
        controls.filter((item) => item.options).map((item) => item.name),
      ).toEqual(["Region 1", "Region 2", "Region 3", "Currency"]);
      expect(scrolled.result.final.billing).toBe("annual");
    },
  );

  it.concurrent(
    "runs a whole call through the local runSession adapter",
    async () => {
      const input = siteBundle({
        documents: [siteDocument(PUBLIC_TEAM_PAGE, TEAM_FILES)],
        path: [open(PUBLIC_TEAM_PAGE), click("button", "Monthly")],
      });
      const run = await limitDrive(() =>
        runLocalSession(
          "sl-c-" + randomUUID(),
          input,
          siteFill(),
          AbortSignal.timeout(SESSION_LIMITS.abortMs),
        ),
      );
      expect(run).toMatchObject({ removed: true });
      expect(run.seconds).toBeLessThan(SESSION_LIMITS.vmSeconds);
      expect(validateSession(run.result, input, run.screenshot)).toMatchObject({
        final: { billing: "monthly" },
      });
    },
  );

  // The last two run alone, after the concurrent ones, in a browser each pass launches itself with
  // the program's own flags.
  it("S18 ends a pass at its own deadline with unavailable at the step it reached", async () => {
    const machine = await localMachine({ freshBrowser: true });
    try {
      const input = siteBundle({
        documents: [siteDocument(STALL_PAGE)],
        path: [open(STALL_PAGE), click("button", "Show report")],
      });
      await machine.write([
        { path: "session.json", content: Buffer.from(JSON.stringify(input)) },
      ]);
      // The program refuses a pass time it was not given exactly, before starting a browser.
      for (const time of [[], ["999"], ["22000.5"], ["1e4"]]) {
        const refused = spawnSync(
          process.execPath,
          ["session.mjs", "session-1", ...time],
          { cwd: machine.dir, env: { NODE_ENV: "test", HOME: homedir() } },
        );
        expect(refused.status).not.toBe(0);
        expect(
          await machine.read(
            "result/session-1.json",
            SESSION_LIMITS.resultBytes,
          ),
        ).toBeUndefined();
      }
      const start = Date.now();
      // The click leaves the page busy, so reading its state never returns; the pass stops a
      // second before its 6-second timeout instead of being killed with no output.
      expect(await machine.run("session-1", 6_000)).toEqual({ exitCode: 0 });
      expect(Date.now() - start).toBeLessThan(5_600);
      await expect.poll(() => browserProcesses(machine.dir)).toEqual([]);
      const written = await machine.read(
        "result/session-1.json",
        SESSION_LIMITS.resultBytes,
      );
      expect(JSON.parse(String(written))).toEqual({
        error: "unavailable",
        step: 1,
      });
      expect(validateSession(JSON.parse(String(written)), input)).toEqual({
        error: "unavailable",
        step: 1,
      });
      expect(
        await machine.read("result/session-1.png", SESSION_LIMITS.resultBytes),
      ).toBeUndefined();
    } finally {
      await machine.close();
    }
  });

  it("leaves no browser behind when a pass is killed outright", async () => {
    const machine = await localMachine({ freshBrowser: true });
    const input = siteBundle({
      documents: [siteDocument(STALL_PAGE)],
      path: [open(STALL_PAGE), click("button", "Show report")],
    });
    await machine.write([
      { path: "session.json", content: Buffer.from(JSON.stringify(input)) },
    ]);
    const pass = spawn(
      process.execPath,
      ["session.mjs", "session-1", "20000"],
      {
        cwd: machine.dir,
        env: { NODE_ENV: "test", HOME: homedir(), TMPDIR: machine.dir },
        stdio: "ignore",
      },
    );
    try {
      await expect
        .poll(() => browserProcesses(machine.dir).length, { timeout: 10_000 })
        .toBeGreaterThan(0);
      pass.kill("SIGKILL");
      await expect
        .poll(() => browserProcesses(machine.dir), { timeout: 10_000 })
        .toEqual([]);
    } finally {
      pass.kill("SIGKILL");
      await machine.close();
    }
  });
});
