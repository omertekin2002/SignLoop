import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Reads the theme tokens from app/globals.css and checks that accent text (`--primary-text`)
// keeps WCAG AA (4.5:1) on every surface it sits on, in both themes, so a palette edit cannot
// silently regress it. Colours mix the way Tailwind's opacity modifiers do (color-mix in sRGB).

const CSS = readFileSync(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../app/globals.css",
  ),
  "utf8",
);

type Rgb = [number, number, number];

function declarations(selector: string): Map<string, string> {
  const start = CSS.search(
    new RegExp(`^\\s*${selector.replace(".", "\\.")}\\s*\\{`, "m"),
  );
  if (start < 0) throw new Error(`No ${selector} block in globals.css`);
  const open = CSS.indexOf("{", start);
  const close = CSS.indexOf("}", open);
  const body = CSS.slice(open + 1, close).replace(/\/\*[\s\S]*?\*\//g, "");
  const tokens = new Map<string, string>();
  for (const [, name = "", value = ""] of body.matchAll(
    /(--[\w-]+)\s*:\s*([^;]+);/g,
  )) {
    tokens.set(name, value.trim());
  }
  return tokens;
}

const ROOT = declarations(":root");
const THEMES = {
  dark: ROOT,
  light: new Map([...ROOT, ...declarations(".light")]),
};

function resolve(tokens: Map<string, string>, name: string): Rgb {
  let value = tokens.get(name);
  for (let depth = 0; value?.startsWith("var("); depth += 1) {
    if (depth > 5) throw new Error(`${name} does not resolve`);
    value = tokens.get(value.slice(4, -1).trim());
  }
  const hex = value?.match(/^#([0-9a-f]{6})$/i)?.[1];
  if (!hex) throw new Error(`${name} is not a 6-digit hex colour: ${value}`);
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

function hexRgb(hex: string): Rgb {
  return resolve(new Map([["--x", hex]]), "--x");
}

/** `color-mix(in srgb, top <alpha>, transparent)` painted over `under`. */
function over(top: Rgb, alpha: number, under: Rgb): Rgb {
  return top.map(
    (channel, i) => channel * alpha + (under[i] ?? 0) * (1 - alpha),
  ) as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function surfaces(tokens: Map<string, string>): Record<string, Rgb> {
  const card = resolve(tokens, "--card");
  return {
    background: resolve(tokens, "--background"),
    card,
    popover: resolve(tokens, "--popover"),
    muted: resolve(tokens, "--muted"),
    // PICKER_ITEM_CLASS and similar rows: `hover:bg-foreground/[0.03]` on a card.
    "3% foreground hover tint": over(
      resolve(tokens, "--foreground"),
      0.03,
      card,
    ),
    // Selection tint, including a margin for hover.
    "15% primary tint": over(resolve(tokens, "--primary"), 0.15, card),
    // Its own tint, in case a badge or chip is tinted with the text colour.
    "15% primary-text tint": over(
      resolve(tokens, "--primary-text"),
      0.15,
      card,
    ),
  };
}

describe("theme contrast", () => {
  it("measures Electric Iris the way the design notes do", () => {
    const iris = hexRgb("#8052ff");
    expect(contrast(iris, hexRgb("#ffffff"))).toBeCloseTo(4.6, 1);
    expect(contrast(hexRgb("#ffffff"), iris)).toBeCloseTo(4.6, 1);
    expect(
      contrast(iris, over(hexRgb("#0a0a0a"), 0.03, hexRgb("#ffffff"))),
    ).toBeLessThan(4.5);
  });

  for (const [theme, tokens] of Object.entries(THEMES)) {
    describe(`${theme} theme`, () => {
      for (const [surface, background] of Object.entries(surfaces(tokens))) {
        it(`keeps --primary-text at 4.5:1 or more on ${surface}`, () => {
          expect(
            contrast(resolve(tokens, "--primary-text"), background),
          ).toBeGreaterThanOrEqual(4.5);
        });
      }

      it("keeps filled buttons legible at rest, on hover and while pressed", () => {
        const ink = resolve(tokens, "--primary-foreground");
        for (const opacity of [1, 0.9, 0.8]) {
          for (const surface of Object.values(surfaces(tokens))) {
            const fill = over(resolve(tokens, "--primary"), opacity, surface);
            expect(contrast(ink, fill)).toBeGreaterThanOrEqual(4.5);
          }
        }
      });

      for (const surface of [
        "--background",
        "--card",
        "--popover",
        "--muted",
        "--accent",
      ]) {
        it(`keeps labels and keyboard focus visible on ${surface}`, () => {
          const base = resolve(tokens, surface);
          expect(
            contrast(resolve(tokens, "--ring"), base),
          ).toBeGreaterThanOrEqual(3);
          for (const text of [
            "--foreground",
            "--muted-foreground",
            "--subtle-foreground",
            "--primary-text",
          ]) {
            expect(
              contrast(resolve(tokens, text), base),
            ).toBeGreaterThanOrEqual(4.5);
          }
        });
      }
    });
  }
});
