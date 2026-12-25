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
const banned = new Set(${JSON.stringify(FORBIDDEN_ELEMENTS)});
const { defineProperty, getOwnPropertyDescriptor } = Object;
const has = Function.prototype.call.bind(Set.prototype.has);
const lower = Function.prototype.call.bind(String.prototype.toLowerCase);
const cut = Function.prototype.call.bind(String.prototype.slice);
const at = Function.prototype.call.bind(String.prototype.lastIndexOf);
const isBanned = (name) => { const s = lower(String(name)); return has(banned, cut(s, at(s, ":") + 1)); };
const no = (what) => { throw new Error(what + " is not available in a visual"); };
const lock = (target, name, value) => {
  if (target && name in target) defineProperty(target, name, { value, writable: false, configurable: false });
};
const parent = window.parent;
const post = parent.postMessage.bind(parent);
const send = (message) => post({ signloopVisual: 1, ...message }, "*");

for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection", "RTCDataChannel",
  "RTCIceTransport", "RTCDtlsTransport", "WebTransport", "WebSocket", "WebSocketStream", "EventSource", "Worker", "SharedWorker",
  "XSLTProcessor", "PaymentRequest", "PresentationRequest"]) lock(window, name, undefined);
for (const name of ["credentials", "serviceWorker", "sendBeacon", "share", "getUserMedia", "mediaDevices"]) lock(navigator, name, undefined);
lock(window, "open", () => null);

const D = Document.prototype, E = Element.prototype;
const createElement = D.createElement, createElementNS = D.createElementNS;
const walker = D.createTreeWalker, append = E.append, clear = E.replaceChildren;
const importNode = D.importNode, namespace = getOwnPropertyDescriptor(E, "namespaceURI").get;
const localName = getOwnPropertyDescriptor(E, "localName").get;
const removeSelf = E.remove, attributes = E.getAttributeNames, removeAttribute = E.removeAttribute, getAttribute = E.getAttribute;
const nextNode = TreeWalker.prototype.nextNode;
const content = getOwnPropertyDescriptor(HTMLTemplateElement.prototype, "content").get;
const setHtml = getOwnPropertyDescriptor(E, "innerHTML").set;
const childNodes = getOwnPropertyDescriptor(Node.prototype, "childNodes").get;
const firstChild = getOwnPropertyDescriptor(Node.prototype, "firstChild").get;
let trust = (html) => html;
if (window.trustedTypes) {
  const policy = trustedTypes.createPolicy("signloop", { createHTML: (html) => html });
  trust = (html) => policy.createHTML(html);
  lock(window, "trustedTypes", undefined);
}
const inert = document.implementation.createHTMLDocument("");
const clean = (root) => {
  const found = [];
  const walk = walker.call(root.ownerDocument || document, root, 1);
  for (let node = nextNode.call(walk); node; node = nextNode.call(walk)) found.push(node);
  for (const node of found) {
    if (isBanned(localName.call(node))) { removeSelf.call(node); continue; }
    if (node instanceof HTMLTemplateElement) clean(content.call(node));
  }
  return root;
};
/** The children of some markup, as they would be parsed inside \`context\`. */
const parse = (html, context) => {
  const template = createElement.call(inert, "template");
  const ns = context && namespace.call(context);
  const foreign = ns === "http://www.w3.org/2000/svg" ? "svg" : ns === "http://www.w3.org/1998/Math/MathML" ? "math" : "";
  setHtml.call(template, trust(foreign ? "<" + foreign + ">" + html + "</" + foreign + ">" : String(html)));
  const made = content.call(template);
  clean(made);
  if (!foreign) return made;
  const inner = document.createDocumentFragment();
  const wrapper = firstChild.call(made);
  if (wrapper) while (firstChild.call(wrapper)) inner.appendChild(firstChild.call(wrapper));
  return inner;
};
lock(D, "createElement", function (name, options) {
  if (isBanned(name) || (options && (typeof options === "string" || options.is))) no("<" + name + ">");
  return createElement.call(this, name);
});
lock(D, "createElementNS", function (ns, name) {
  if (isBanned(name)) no("<" + name + ">");
  return createElementNS.call(this, ns, name);
});
const accessor = (target, name, set) => {
  const own = target && getOwnPropertyDescriptor(target, name);
  if (own) defineProperty(target, name, { get: own.get, set, enumerable: own.enumerable, configurable: false });
};
for (const target of [E, HTMLElement.prototype, ShadowRoot.prototype]) {
  accessor(target, "innerHTML", function (html) {
    const into = this instanceof HTMLTemplateElement ? content.call(this) : this;
    const made = parse(html == null ? "" : html, this instanceof Element ? this : null);
    clear.call(into === this && this instanceof Element ? this : into);
    into.appendChild(importNode.call(document, made, true));
  });
  accessor(target, "outerHTML", function (html) { this.replaceWith(importNode.call(document, parse(html, this.parentElement), true)); });
}
lock(E, "insertAdjacentHTML", function (where, html) {
  const spot = lower(String(where));
  const outside = spot === "beforebegin" || spot === "afterend";
  const made = importNode.call(document, parse(html, outside ? this.parentElement : this), true);
  if (spot === "beforebegin") this.before(made); else if (spot === "afterend") this.after(made);
  else if (spot === "afterbegin") this.prepend(made); else append.call(this, made);
});
lock(Range.prototype, "createContextualFragment", (html) => importNode.call(document, parse(html, null), true));
for (const name of ["write", "writeln", "open", "execCommand"]) lock(D, name, () => no("document." + name));
for (const name of ["parseHTMLUnsafe", "parseHTML"]) lock(Document, name, () => no(name));
for (const target of [E, ShadowRoot.prototype]) for (const name of ["setHTML", "setHTMLUnsafe"]) lock(target, name, () => no(name));
lock(DOMParser.prototype, "parseFromString", () => no("DOMParser"));
for (const name of ["createDocument", "createHTMLDocument"]) lock(DOMImplementation.prototype, name, () => no(name));
if (window.customElements) lock(CustomElementRegistry.prototype, "define", () => no("customElements.define"));
for (const name of ["importScripts"]) lock(window, name, undefined);

const text = (value) => cut(String(value), 0, 300);
let failed = false;
const fail = (message) => { if (!failed) { failed = true; send({ type: "error", message: text(message) }); } };
addEventListener("error", (event) => { if (event.message) fail(event.message); }, true);
addEventListener("unhandledrejection", (event) => fail(event.reason && event.reason.message || event.reason));
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element && event.target.closest("a[href], area[href]");
  if (!link) return;
  const href = getAttribute.call(link, "href") || "";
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
  send({ type: "height", height });
};
addEventListener("DOMContentLoaded", () => {
  new ResizeObserver(measure).observe(document.body);
  measure();
});
addEventListener("load", () => { measure(); setTimeout(() => send({ type: "ready" }), 0); });
})();`;
