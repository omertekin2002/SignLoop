import { Script } from "node:vm";
import { defaultTreeAdapter as tree, html as names, parse, serialize, type DefaultTreeAdapterTypes as T } from "parse5";
import { VISUAL_LIMITS } from "@/lib/chat-visuals";
import { FORBIDDEN_ELEMENTS } from "./bootstrap";

// Reads a page the model wrote, once, before it is stored: refuses what the frame would block anyway, in
// words the model can act on, and writes the rest out again from its tree. This finds mistakes early. What
// keeps a hostile page in is the frame (frame.ts, bootstrap.ts), which does not rely on it.

export type CheckedVisual = { html: string; chart: boolean };

const FORBIDDEN = new Set<string>(FORBIDDEN_ELEMENTS);
/** Left out without a word: they mean no harm and do nothing here. */
const DROPPED = new Set(["meta", "title", "noscript"]);
const LOADS = new Set(["src", "srcset", "poster", "background", "data"]);
const CHART = /\bnew\s+Chart\s*\(/;
const MAX_NODES = 10_000;
const MAX_DEPTH = 200;

const isParent = (node: T.Node): node is T.ParentNode => "childNodes" in node;

export function checkVisual(source: string): CheckedVisual | { error: string } {
  if (source.length > VISUAL_LIMITS.html)
    return { error: `The page is too long: at most ${VISUAL_LIMITS.html.toLocaleString("en")} characters.` };
  if (source.includes("\0")) return { error: "The page holds a null character." };
  const problems = new Set<string>();
  const page = parse(source);
  let chart = false;
  let nodes = 0;
  let visible = false;
  const stack: { parent: T.ParentNode; depth: number }[] = [{ parent: page, depth: 0 }];
  for (let item = stack.pop(); item; item = stack.pop()) {
    const { parent, depth } = item;
    if (depth > MAX_DEPTH) return { error: "The page is nested too deeply." };
    for (const node of [...parent.childNodes]) {
      if (++nodes > MAX_NODES) return { error: `The page has too many elements: at most ${MAX_NODES.toLocaleString("en")}.` };
      if (tree.isCommentNode(node)) {
        tree.detachNode(node);
        continue;
      }
      if (tree.isTextNode(node)) {
        if (node.value.trim() && !(tree.isElementNode(parent as T.Node) && ["style", "script"].includes((parent as T.Element).tagName))) visible = true;
        continue;
      }
      if (!tree.isElementNode(node)) continue;
      const tag = node.tagName.toLowerCase().split(":").at(-1)!;
      if (DROPPED.has(tag)) {
        tree.detachNode(node);
        continue;
      }
      if (tag === "script") {
        if (node.namespaceURI !== names.NS.HTML) problems.add("A <script> cannot stand inside an SVG.");
        const type = tree.getAttrList(node).find(({ name }) => name === "type")?.value.trim().toLowerCase();
        if (tree.getAttrList(node).some(({ name }) => name === "src"))
          problems.add("Scripts cannot be loaded. Chart.js is already there as `Chart`; write everything else inline.");
        if (type && type !== "text/javascript" && type !== "application/javascript")
          problems.add(`A script of type ${JSON.stringify(type.slice(0, 40))} does not run here. Use a plain <script>.`);
        node.attrs = [];
        const code = node.childNodes.map((child) => (tree.isTextNode(child) ? child.value : "")).join("");
        if (CHART.test(code)) chart = true;
        try {
          // Compiles and never runs it.
          new Script(code, { filename: "visual.js" });
        } catch (error) {
          problems.add(`The script does not compile: ${error instanceof Error ? error.message.slice(0, 200) : "syntax error"}.`);
        }
        continue;
      }
      if (FORBIDDEN.has(tag)) {
        problems.add(tag === "link" ? "<link> cannot load anything here. Write styles in <style>." : `<${tag}> does not work here.`);
        continue;
      }
      node.attrs = node.attrs.filter(({ name, value }) => {
        const key = name.toLowerCase();
        // `xlink:href` is read as `href` too. On anything but a link it names what to load.
        if ((LOADS.has(key) || (key === "href" && tag !== "a")) && !/^\s*(?:data:image\/|#|$)/i.test(value))
          problems.add(`${key}="${value.slice(0, 60)}" cannot load: there is no internet. Draw it, or use a data: address.`);
        // A link leads nowhere from inside the frame.
        return !(key === "href" && tag === "a" && !value.startsWith("#"));
      });
      if (["svg", "canvas", "table", "img", "input", "button", "select"].includes(tag)) visible = true;
      if (isParent(node)) stack.push({ parent: node, depth: depth + 1 });
      if (tag === "template") stack.push({ parent: tree.getTemplateContent(node as T.Template), depth: depth + 1 });
    }
  }
  if (problems.size) return { error: [...problems].slice(0, 6).join(" ") };
  const root = page.childNodes.find((node): node is T.Element => tree.isElementNode(node) && node.tagName === "html");
  const part = (name: string) => {
    const found = root?.childNodes.find((node): node is T.Element => tree.isElementNode(node) && node.tagName === name);
    return found ? serialize(found) : "";
  };
  const html = `${part("head")}${part("body")}`.trim();
  const drawn = root?.childNodes.some((node) => tree.isElementNode(node) && node.tagName === "body" && node.childNodes.length > 0);
  if (!drawn || (!visible && !html.includes("<script"))) return { error: "The page shows nothing." };
  return { html, chart };
}
