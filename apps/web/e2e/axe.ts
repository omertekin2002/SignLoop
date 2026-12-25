import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

// The quality bar is WCAG 2.2 AA. axe tags its checks by the WCAG version and level that added them.
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

// Serious and critical violations fail a scan. Minor and moderate ones are left for later work.
const FAILING_IMPACTS = new Set(["serious", "critical"]);

// axe's best-practice checks of a page's outline, which the WCAG tags leave out: one <main>, an <h1>,
// and no skipped heading level. They report as moderate, so an opted-in scan fails on any of them.
const STRUCTURE_RULES = ["landmark-one-main", "page-has-heading-one", "heading-order"];
const STRUCTURE_RULE_SET = new Set(STRUCTURE_RULES);
const STRUCTURE_RULE_OPTIONS = Object.fromEntries(
  STRUCTURE_RULES.map((rule) => [rule, { enabled: true }]),
);

export const THEMES = ["dark", "light"] as const;
export type Theme = (typeof THEMES)[number];

// next-themes (components/providers.tsx) reads the stored choice from localStorage's `theme` key
// before the first paint. Writing it before every navigation renders the page in that theme from
// the start, as it would for a returning user who picked it.
export async function startInTheme(page: Page, theme: Theme) {
  await page.addInitScript((value) => window.localStorage.setItem("theme", value), theme);
}

// Resolves once every finite animation has finished, such as a dialog's entrance or a toast's
// fade-in, so a scan measures final colours rather than a half-faded frame. Spinners and other
// infinite animations are skipped. An animation that is cancelled meanwhile (a toast replaced, a
// popover closed) rejects its `finished` promise; that counts as done rather than failing the test.
// It looks again after each round, since a transition can start a frame after the one that mounts
// its element (sonner's toasts do), and gives up after a few rounds rather than wait on a loop.
export async function waitForAnimations(page: Page) {
  await page.evaluate(async () => {
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    for (let round = 0; round < 5; round++) {
      await nextFrame();
      await nextFrame();
      const running = document
        .getAnimations()
        .filter(
          (animation) =>
            animation.playState === "running" &&
            animation.effect?.getComputedTiming().endTime !== Infinity,
        );
      if (running.length === 0) return;
      await Promise.all(running.map((animation) => animation.finished.catch(() => undefined)));
    }
  });
}

type ScanOptions = {
  // The theme the page should be in; the scan first checks that <html> carries its class.
  theme: Theme;
  // Selectors of elements the app cannot fix (third-party widgets). Each needs a comment at the
  // call site saying why. Never disable a rule instead.
  exclude?: string[];
  // Also check the page's outline (STRUCTURE_RULES), failing on any violation of them. Only for a
  // page with no modal open: a modal hides the rest of the page, <main> included, from axe.
  structure?: boolean;
};

// Scans the page for WCAG 2.x A/AA violations and fails on any serious or critical one (and, with
// `structure`, on any outline violation), listing each with its rule, impact, help text and failing
// elements so a CI log is readable on its own.
export async function expectNoA11yViolations(
  page: Page,
  { theme, exclude = [], structure = false }: ScanOptions,
) {
  // Every scan waits for entrances and fades first: a toast scanned mid-fade-in fails the contrast
  // check with colours that vary from run to run.
  await waitForAnimations(page);

  const html = page.locator("html");
  for (const name of THEMES) {
    const hasClass = new RegExp(`(^|\\s)${name}(\\s|$)`);
    if (name === theme) await expect(html).toHaveClass(hasClass);
    else await expect(html).not.toHaveClass(hasClass);
  }

  // One scan for both: axe runs a rule that `rules` enables whatever the tags say, so this is exactly
  // the WCAG rules and, with `structure`, the outline's.
  let builder = new AxeBuilder({ page })
    .options({
      resultTypes: ["violations"],
      ...(structure ? { rules: STRUCTURE_RULE_OPTIONS } : {}),
    })
    .withTags(WCAG_TAGS);
  for (const selector of exclude) builder = builder.exclude(selector);
  const { violations } = await builder.analyze();

  const failing = violations.filter(
    (violation) =>
      FAILING_IMPACTS.has(violation.impact ?? "") ||
      (structure && STRUCTURE_RULE_SET.has(violation.id)),
  );
  // Soft, so a test that scans several states reports every one of them in a single run.
  expect.soft(
    failing.map(formatViolation).join("\n\n"),
    `axe found violations on ${page.url()} (${theme})`,
  ).toBe("");
}

type Violation = Awaited<ReturnType<AxeBuilder["analyze"]>>["violations"][number];

function formatViolation(violation: Violation): string {
  const nodes = violation.nodes.map((node) => {
    const target = node.target.map(String).join(" ");
    // The summary carries the details, such as the measured contrast ratio and the required one.
    const summary = node.failureSummary?.replace(/\s*\n\s*/g, " ").trim();
    // Class-based selectors can be hard to find in the code; the element's markup locates it.
    const html = node.html.length > 200 ? `${node.html.slice(0, 200)}…` : node.html;
    return [`  - ${target}`, `    ${html}`, ...(summary ? [`    ${summary}`] : [])].join("\n");
  });
  return [
    `[${violation.impact}] ${violation.id}: ${violation.help}`,
    `  ${violation.helpUrl}`,
    ...nodes,
  ].join("\n");
}
