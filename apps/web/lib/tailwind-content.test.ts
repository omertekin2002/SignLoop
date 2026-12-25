import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import config from "../tailwind.config";

// tailwind.config.ts scans only the lib modules it names. A module that starts to hold class names
// without being named there would lose its styles with no error, so look for the usual ones: a
// theme colour, or a variant or spacing utility beside another class.
const colours = Object.keys(config.theme.extend.colors).join("|");
const CLASS_NAMES = new RegExp(
  [
    `(?<![\\w-])(?:bg|text|border|ring|fill|stroke|divide|outline)-(?:${colours})(?![\\w])`,
    "(?<![\\w-])(?:hover|focus|focus-visible|dark|sm|md|lg|disabled|motion-reduce):[a-z][a-z-]*-[\\w[]",
    "(?<![\\w-])(?:inline-)?flex (?:[\\w-]+ )*(?:items|justify|gap|flex)-",
    "(?<![\\w-])(?:p|px|py|pt|pb|mt|mb|mx|gap|size|w|h)-\\d+ (?:[a-z]+-)+[\\w[]",
  ].join("|"),
);

const appDir = path.resolve(import.meta.dirname, "..");
const libModules = readdirSync(path.join(appDir, "lib"), { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
  .map((file) => `./lib/${file.split(path.sep).join("/")}`);

describe("Tailwind content globs", () => {
  it("name every lib module that holds class names", () => {
    const withClasses = libModules.filter((file) =>
      CLASS_NAMES.test(readFileSync(path.join(appDir, file), "utf8")),
    );
    const scanned = config.content.filter((glob) => glob.startsWith("./lib/"));
    expect(withClasses.sort()).toEqual([...scanned].sort());
  });
});
