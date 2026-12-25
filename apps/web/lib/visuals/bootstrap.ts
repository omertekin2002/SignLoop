// The first script of every visual's page, before anything the model wrote. The page is a sandboxed
// frame with an opaque origin, so it cannot reach SignLoop. Its policy (frame.ts) blocks every request,
// and this closes the ways out that no policy covers in every browser: a peer connection, a DNS lookup
// through <link>, and a nested page, which would have both again. Elements can then only be made here:
// markup set by script is parsed in an inert document and filtered first.
//
// Plain JavaScript in a string, because it runs in the frame and not in the app. The browser suite
// (e2e/visual-frame.spec.ts) attacks it in three engines. Change it only together with that suite.

/** Elements that load, nest or redirect. The server refuses them (check.ts), and so does this. */
export const FORBIDDEN_ELEMENTS = [
  "script", "link", "meta", "base", "iframe", "frame", "frameset", "object", "embed", "applet",
  "portal", "fencedframe", "webview", "noscript",
] as const;

export const BOOTSTRAP = `(() => {
"use strict";
// Everything used later is taken now, and called without looking anything up: a page may replace any
// built-in function, prototype or global. So no method is called on a value below, no array is filled and
// nothing is iterated once a page runs, and a name is turned into text once, before it is judged.
const uncurry = Function.prototype.bind.bind(Function.prototype.call);
const { defineProperty, getOwnPropertyDescriptor, getOwnPropertyNames } = Object;
const getter = (target, name) => uncurry(getOwnPropertyDescriptor(target, name).get);
const has = uncurry(Set.prototype.has), lower = uncurry(String.prototype.toLowerCase);
const cut = uncurry(String.prototype.slice), at = uncurry(String.prototype.lastIndexOf);
const banned = new Set(${JSON.stringify(FORBIDDEN_ELEMENTS)});
const isBanned = (name) => { const s = lower(name); return has(banned, cut(s, at(s, ":") + 1)); };
const no = (what) => { throw new Error(what + " is not available in a visual"); };
const lock = (target, name, value) => {
  if (target && name in target) defineProperty(target, name, { value, writable: false, configurable: false });
};
const post = window.parent.postMessage.bind(window.parent);
const send = (type, height, message) => post({ signloopVisual: 1, type, ...(height === undefined ? {} : { height }), ...(message === undefined ? {} : { message }) }, "*");

for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection", "RTCDataChannel",
  "RTCIceTransport", "RTCDtlsTransport", "WebTransport", "WebSocket", "WebSocketStream", "EventSource", "Worker", "SharedWorker",
  "XSLTProcessor", "PaymentRequest", "PresentationRequest", "importScripts"]) lock(window, name, undefined);
for (const name of ["credentials", "serviceWorker", "sendBeacon", "share", "getUserMedia", "mediaDevices"]) lock(navigator, name, undefined);
lock(window, "open", () => null);
// The policy has been read and stays. The element that brought it must not be there to be turned into another.
for (const element of [...document.querySelectorAll("meta")]) element.remove();
document.currentScript.remove();

const D = Document.prototype, E = Element.prototype, N = Node.prototype;
const create = uncurry(D.createElement), createNS = uncurry(D.createElementNS), importNode = uncurry(D.importNode);
const fragment = uncurry(D.createDocumentFragment), walker = uncurry(D.createTreeWalker), next = uncurry(TreeWalker.prototype.nextNode);
const localName = getter(E, "localName"), namespace = getter(E, "namespaceURI"), firstChild = getter(N, "firstChild");
const removeSelf = uncurry(E.remove), append = uncurry(N.appendChild), removeChild = uncurry(N.removeChild);
const parentElement = getter(N, "parentElement"), content = getter(HTMLTemplateElement.prototype, "content");
const before = uncurry(E.before), after = uncurry(E.after), prepend = uncurry(E.prepend), replaceWith = uncurry(E.replaceWith);
const setHtml = uncurry(getOwnPropertyDescriptor(E, "innerHTML").set);
let trust = (html) => html;
if (window.trustedTypes) {
  const policy = trustedTypes.createPolicy("signloop", { createHTML: (html) => html });
  const make = uncurry(TrustedTypePolicy.prototype.createHTML);
  trust = (html) => make(policy, html);
  lock(window, "trustedTypes", undefined);
}
const doc = document, inert = document.implementation.createHTMLDocument("");
/** A template's content, or null for any other element. */
const inside = (node) => {
  if (localName(node) !== "template") return null;
  try { return content(node); } catch { return null; }
};
const clean = (root) => {
  for (;;) {
    let found = null;
    const walk = walker(inert, root, 1);
    for (let node = next(walk); node; node = next(walk)) {
      if (isBanned(localName(node))) { found = node; break; }
      const inner = inside(node);
      if (inner) clean(inner);
    }
    if (!found) return root;
    removeSelf(found);
  }
};
/** The children of some markup, as they would be parsed inside \`context\`, ready to be put in. */
const parse = (html, context) => {
  const template = create(inert, "template");
  const ns = context ? namespace(context) : "";
  const wrap = ns === "http://www.w3.org/2000/svg" ? "svg" : ns === "http://www.w3.org/1998/Math/MathML" ? "math" : "";
  setHtml(template, trust(wrap ? "<" + wrap + ">" + html + "</" + wrap + ">" : html));
  let made = content(template);
  if (wrap) {
    const outer = firstChild(made);
    made = fragment(inert);
    for (let node = outer && firstChild(outer); node; node = firstChild(outer)) append(made, node);
  }
  // Last of all: what is handed out is what was looked at.
  return clean(importNode(doc, clean(made), true));
};
const name = (value) => "" + value;
lock(D, "createElement", function createElement(tag) {
  const text = name(tag);
  if (isBanned(text)) no("<" + text + ">");
  return create(this, text);
});
lock(D, "createElementNS", function createElementNS(ns, tag) {
  const text = name(tag);
  if (isBanned(text)) no("<" + text + ">");
  return createNS(this, ns, text);
});
const accessor = (target, key, set) => {
  const own = target && getOwnPropertyDescriptor(target, key);
  if (own) defineProperty(target, key, { get: own.get, set, enumerable: own.enumerable, configurable: false });
};
const contextOf = (node) => { try { localName(node); return node; } catch { return null; } };
for (const target of [E, HTMLElement.prototype, ShadowRoot.prototype]) {
  accessor(target, "innerHTML", function (html) {
    const element = contextOf(this);
    const into = (element && inside(element)) || this;
    const made = parse(html === null ? "" : name(html), element);
    for (let node = firstChild(into); node; node = firstChild(into)) removeChild(into, node);
    append(into, made);
  });
  accessor(target, "outerHTML", function (html) { replaceWith(this, parse(name(html), parentElement(this))); });
}
lock(E, "insertAdjacentHTML", function insertAdjacentHTML(where, html) {
  const spot = lower(name(where));
  const made = parse(name(html), spot === "beforebegin" || spot === "afterend" ? parentElement(this) : this);
  if (spot === "beforebegin") before(this, made); else if (spot === "afterend") after(this, made);
  else if (spot === "afterbegin") prepend(this, made); else append(this, made);
});
lock(Range.prototype, "createContextualFragment", (html) => parse(name(html), null));
for (const key of ["write", "writeln", "open", "execCommand"]) lock(D, key, () => no("document." + key));
lock(DOMParser.prototype, "parseFromString", () => no("DOMParser"));
for (const key of ["createDocument", "createHTMLDocument"]) lock(DOMImplementation.prototype, key, () => no(key));
if (window.customElements) lock(CustomElementRegistry.prototype, "define", () => no("customElements.define"));
// Every other way to parse markup, also ones that browsers add later.
const known = new Set(["innerHTML", "outerHTML", "insertAdjacentHTML", "createContextualFragment", "getHTML"]);
for (const target of [Document, D, E, HTMLElement.prototype, N, DocumentFragment.prototype, ShadowRoot.prototype, Range.prototype])
  for (const key of getOwnPropertyNames(target))
    if (/html/i.test(key) && !known.has(key)) lock(target, key, () => no(key));

const text = (value) => cut(name(value), 0, 300);
let failed = false;
const fail = (message) => { if (!failed) { failed = true; send("error", undefined, text(message)); } };
addEventListener("error", (event) => { if (event.message) fail(event.message); }, true);
addEventListener("unhandledrejection", (event) => fail(event.reason && event.reason.message || event.reason));
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element && event.target.closest("a[href], area[href]");
  if (!link) return;
  const href = link.getAttribute("href") || "";
  if (href[0] !== "#") event.preventDefault();
}, true);
addEventListener("submit", (event) => event.preventDefault(), true);
let last = 0, times = 0;
const measure = () => {
  const box = document.body && document.body.getBoundingClientRect();
  const height = Math.ceil(Math.max(box ? box.height : 0, document.body ? document.body.scrollHeight : 0));
  // A page that grows with its frame would never stop.
  if (Math.abs(height - last) < 2 || times > 200) return;
  last = height; times++;
  send("height", height);
};
addEventListener("DOMContentLoaded", () => {
  new ResizeObserver(measure).observe(document.body);
  measure();
});
addEventListener("load", () => { measure(); setTimeout(() => send("ready"), 0); });
})();`;
