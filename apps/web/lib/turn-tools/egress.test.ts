import { describe, expect, it } from "vitest";
import type { OutboundRequest } from "@repo/chat-engine";
import { decideOutbound, hasEncodedText, MAX_SEARCH_CHARACTERS, requestKey, SEARCH_FIRST_ERROR, turnOutboundPolicy } from "./egress";
import { hasHiddenText, revealHidden } from "./hidden-text";

const request = (change: Partial<OutboundRequest> = {}): OutboundRequest => ({
  tool: "search_web", text: "notice period rules", shown: false, shownUrls: new Set(), hasPrivate: false,
  approved: false, ...change,
});
const page = (url: string, change: Partial<OutboundRequest> = {}) =>
  request({ tool: "read_url", text: url, ...change });
const image = (text: string, change: Partial<OutboundRequest> = {}) =>
  request({ tool: "generate_image", text, ...change });

describe("what may be sent out", () => {
  it("lets public research run by itself", () => {
    expect(decideOutbound(request(), false)).toBe("allow");
    expect(decideOutbound(page("https://a.example/x", { shown: true }), false)).toBe("allow");
    expect(decideOutbound(request({ tool: "generate_image", text: "a red boat" }), false)).toBe("allow");
  });
  it("asks the owner about an address the model composed", () => {
    expect(decideOutbound(page("https://a.example/?q=1"), false)).toBe("approve");
    expect(decideOutbound(request({ tool: "http_get", text: "https://a.example/api" }), false)).toBe("approve");
  });
  it("lets web search run by itself in a chat with private material too", () => {
    for (const item of [
      request({ text: "Ada" }), page("https://a.example/x", { shown: true }),
      request({ tool: "http_get", text: "https://a.example/x.json", shown: true }),
    ]) {
      expect(decideOutbound({ ...item, hasPrivate: true }, false)).toBe("allow");
      expect(decideOutbound(item, true)).toBe("allow");
    }
  });
  it("asks about anything else that private material can shape", () => {
    for (const item of [
      image("a boat"), page("https://a.example/?q=1"),
      request({ tool: "download_to_workspace", text: "https://a.example/x.csv", shown: true }),
    ]) {
      expect(decideOutbound({ ...item, hasPrivate: true }, false)).toBe("approve");
      expect(decideOutbound(item, true)).toBe("approve");
      expect(decideOutbound({ ...item, hasPrivate: true, approved: true }, true)).toBe("allow");
    }
  });
  it("refuses encoded text, and long or empty queries, whoever approved", () => {
    const hidden = Buffer.from("the fee is 40,000 euros a year").toString("base64");
    for (const text of [hidden, hidden.replaceAll("=", ""), Buffer.from("the fee is 40").toString("hex"), "MZXW6YTBOI2DAMBQGAYDAMBQ"]) {
      expect(hasEncodedText(text), text).toBe(true);
      expect(decideOutbound(request({ text: `search ${text}`, approved: true }), false)).toBe("deny");
      expect(decideOutbound(page(`https://a.example/?d=${encodeURIComponent(text)}`), false)).toBe("deny");
    }
    expect(decideOutbound(request({ text: "x ".repeat(MAX_SEARCH_CHARACTERS) }), false)).toBe("deny");
    expect(decideOutbound(request({ text: "" }), false)).toBe("deny");
    // A shown address may hold such a token: the page, not the model, wrote it.
    expect(decideOutbound(page(`https://a.example/${hidden}`, { shown: true }), false)).toBe("allow");
  });
  it.each([
    "Donaudampfschifffahrtsgesellschaft history", "Çekoslovakyalılaştıramadıklarımızdan",
    "https://a.example/news/state-of-the-art-language-models-in-2026", "EU Data Act 2023/2854 Article 25",
    "https://en.wikipedia.org/wiki/Electronic_signature",
  ])("does not mistake ordinary words for encoded text: %s", (text) => {
    expect(hasEncodedText(text)).toBe(false);
  });
  it("asks the owner when it can, and lets only the approved text through", () => {
    const approved = new Set([requestKey("generate_image", "a red boat")]);
    const policy = turnOutboundPolicy({ privateThread: true, mayDispatch: () => true, canAsk: true, approved });
    expect(policy(image("a red boat"))).toBe("approve");
    expect(policy(image("a red boat", { approved: true }))).toBe("allow");
    // The engine says approved, but this host was never given the right to send this.
    expect(policy(image("a red boat and Ada's salary", { approved: true }))).toBe("deny");
    expect(policy(page("https://a.example/", { approved: true }))).toBe("deny");
    // Approval does not switch the other checks off.
    const hidden = "bm90aWNlIHBlcmlvZCBydWxlcyBmb3IgQWRh";
    const wide = turnOutboundPolicy({
      privateThread: true, mayDispatch: () => true, canAsk: true, approved: new Set([requestKey("search_web", hidden)]),
    });
    expect(wide(request({ approved: true, text: hidden }))).toBe("deny");
  });
  it("sends an address of the model's own to search once, then asks, and never lets it through", () => {
    const refused: string[] = [];
    const policy = turnOutboundPolicy({
      privateThread: false, mayDispatch: () => true, canAsk: true, redirected: new Set(),
      onRefused: ({ text }, reason) => refused.push(`${text} ${reason}`), mayStart: () => "Plan first.",
    });
    expect(policy(page("https://a.example/x"))).toEqual({ deny: SEARCH_FIRST_ERROR });
    expect(policy(page("https://a.example/y"))).toEqual({ deny: SEARCH_FIRST_ERROR });
    expect(refused).toEqual(["https://a.example/x address", "https://a.example/y address"]);
    const asks = turnOutboundPolicy({ privateThread: false, mayDispatch: () => true, canAsk: true, redirected: new Set(["read_url https://a.example/x"]) });
    expect(asks(page("https://a.example/x"))).toBe("approve");
    // With private material too, for search needs no approval there. A download would, so it asks at once.
    const priv = turnOutboundPolicy({ privateThread: true, mayDispatch: () => true, canAsk: true, redirected: new Set() });
    expect(priv(page("https://a.example/x"))).toEqual({ deny: SEARCH_FIRST_ERROR });
    expect(priv(page("https://a.example/x"))).toBe("approve");
    expect(priv(request({ tool: "download_to_workspace", text: "https://a.example/x" }))).toBe("approve");
  });
  it("refuses long work that was not started, but not a request already approved", () => {
    const policy = turnOutboundPolicy({
      privateThread: false, mayDispatch: () => true, canAsk: true, mayStart: () => "Plan first.",
      approved: new Set([requestKey("search_web", "notice period rules")]),
    });
    expect(policy(request())).toEqual({ deny: "Plan first." });
    expect(policy(request({ approved: true }))).toBe("allow");
  });
  it("refuses text with characters its owner could not see, and spells them out on a card", () => {
    for (const text of ["pay\u202eyap", "a\u200bb", "a\u{e0041}b", "a\0b", "a\ufe01\ufe02b"]) {
      expect(hasHiddenText(text), JSON.stringify(text)).toBe(true);
      expect(decideOutbound(request({ text, approved: true }), false)).toBe("deny");
    }
    for (const text of ["Çağrı süresi", "one\ntwo\r\nthree\tfour", "family 👨‍👩‍👧 rules", "heart ❤️"]) {
      expect(hasHiddenText(text), text).toBe(false);
      expect(revealHidden(text)).toBe(text);
    }
    expect(revealHidden({ a: ["x\u202ey"], n: 1, z: null })).toEqual({ a: ["x⟨U+202E⟩y"], n: 1, z: null });
  });
  it("refuses what would need approval, and everything once the host has lost its turn", () => {
    let held = true;
    const policy = turnOutboundPolicy({ privateThread: false, mayDispatch: () => held });
    expect(policy(request())).toBe("allow");
    expect(policy(image("a boat", { hasPrivate: true }))).toBe("deny");
    expect(policy(page("https://a.example/?q=1"))).toBe("deny");
    held = false;
    expect(policy(request())).toBe("deny");
  });
  it("says why it refused, and nothing when the host only lost its turn", () => {
    const reasons: string[] = [];
    let held = true;
    const policy = (privateThread: boolean) =>
      turnOutboundPolicy({ privateThread, mayDispatch: () => held, onRefused: (_item, reason) => reasons.push(reason) });
    policy(false)(request());
    policy(false)(image("a boat", { hasPrivate: true }));
    policy(true)(image("a boat"));
    policy(false)(page("https://a.example/?q=1"));
    policy(false)(request({ text: "" }));
    held = false;
    policy(false)(request({ hasPrivate: true }));
    expect(reasons).toEqual(["private", "private", "address", "unsafe"]);
  });
});
