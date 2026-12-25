import { BOOTSTRAP, FORBIDDEN_ELEMENTS } from "./bootstrap";

// The page a visual is shown as: what the model wrote, behind a policy that lets nothing in or out and
// the script that closes what no policy covers. Browser-safe. The app puts it into an iframe with
// VISUAL_SANDBOX, on a page whose own header (next.config.js) says `frame-src 'none'`: without that the
// frame could still leave for another address, and take text with it.

/** Scripts run, at an opaque origin: no cookies, storage, forms, windows, downloads or dialogs. */
export const VISUAL_SANDBOX = "allow-scripts";

export const VISUAL_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "webrtc 'block'",
  "require-trusted-types-for 'script'",
  "trusted-types signloop",
].join("; ");

export type VisualTheme = { dark: boolean; variables: Record<string, string> };

/** Series colours, checked for colour blindness and contrast on both canvases. Their order is part of it. */
const SERIES = {
  light: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"],
  dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"],
};

const themeCss = ({ dark, variables }: VisualTheme) =>
  `:root{color-scheme:${dark ? "dark" : "light"};${Object.entries({
    ...variables,
    ...Object.fromEntries(SERIES[dark ? "dark" : "light"].map((color, index) => [`--chart-${index + 1}`, color])),
  })
    .filter(([name]) => /^--[a-z0-9-]+$/.test(name))
    .map(([name, value]) => `${name}:${value.replace(/[;{}<>]/g, "")}`)
    .join(";")}}`;

const BASE_CSS = `*,*::before,*::after{box-sizing:border-box}
html{height:auto;overflow-x:hidden}
body{margin:0;padding:4px;height:auto;min-height:0;background:transparent;color:var(--foreground);font:15px/1.5 var(--font-sans);overflow-wrap:break-word}
svg,canvas,img{max-width:100%}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid var(--border);padding:6px 8px;text-align:left}
button,input,select,textarea{font:inherit;color:inherit;background:var(--card);border:1px solid var(--input);border-radius:8px;padding:6px 10px}
button{cursor:pointer}:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;transition-duration:.01ms!important}}`;

/** Gives the chart library the page's colours and type. */
const CHART_SETUP = `(() => { const css = getComputedStyle(document.documentElement), v = (n) => css.getPropertyValue(n).trim();
Chart.defaults.color = v("--muted-foreground"); Chart.defaults.borderColor = v("--border");
Chart.defaults.font.family = v("--font-sans"); Chart.defaults.font.size = 13; Chart.defaults.maintainAspectRatio = false;
if (matchMedia("(prefers-reduced-motion:reduce)").matches) Chart.defaults.animation = false;
const colors = [1,2,3,4,5,6,7,8].map((n) => v("--chart-" + n));
Chart.register({ id: "signloopColors", beforeLayout(chart) { const circle = /pie|doughnut|polarArea/.test(chart.config.type || "");
  chart.data.datasets.forEach((set, i) => { const c = circle ? (set.data || []).map((_, k) => colors[k % 8]) : colors[i % 8];
    if (set.backgroundColor === undefined) set.backgroundColor = c;
    if (set.borderColor === undefined) set.borderColor = circle ? v("--background") : c; }); } });
})();`;

/** A script's text cannot hold its own end tag. */
const inScript = (code: string) => code.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");

export function visualDocument(input: {
  /** What the server checked and stored (check.ts). */
  html: string;
  theme: VisualTheme;
  /** The chart library's text, when the page uses it. */
  library?: string;
}): string {
  return [
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${VISUAL_POLICY}">`,
    `<script>${inScript(BOOTSTRAP)}</script>`,
    `<meta name="viewport" content="width=device-width,initial-scale=1"><style>${themeCss(input.theme)}${BASE_CSS}</style>`,
    input.library ? `<script>${inScript(input.library)}</script><script>${inScript(CHART_SETUP)}</script>` : "",
    `</head><body>${input.html}</body></html>`,
  ].join("");
}

/**
 * Whether the browser itself reads the stored page as the server did: no element that loads, nests or
 * redirects, apart from plain scripts. An inert document runs and loads nothing.
 */
export function browserAgrees(html: string): boolean {
  const page = new DOMParser().parseFromString(html, "text/html");
  const roots: ParentNode[] = [page];
  for (let root = roots.pop(); root; root = roots.pop())
    for (const element of root.querySelectorAll("*")) {
      const name = element.localName.toLowerCase().split(":").at(-1)!;
      if (element instanceof HTMLTemplateElement) roots.push(element.content);
      if (name === "script" ? element.attributes.length > 0 || element.namespaceURI !== "http://www.w3.org/1999/xhtml" : (FORBIDDEN_ELEMENTS as readonly string[]).includes(name))
        return false;
    }
  return true;
}

export type VisualMessage = { type: "height"; height: number } | { type: "ready" } | { type: "error"; message: string };
/** A message of the frame. Everything in it is the model's word. */
export function readVisualMessage(data: unknown): VisualMessage | null {
  if (typeof data !== "object" || data === null || (data as { signloopVisual?: unknown }).signloopVisual !== 1) return null;
  const { type, height, message } = data as Record<string, unknown>;
  if (type === "ready") return { type };
  if (type === "height" && typeof height === "number" && Number.isFinite(height)) return { type, height };
  if (type === "error" && typeof message === "string") return { type, message: message.slice(0, 300) };
  return null;
}
