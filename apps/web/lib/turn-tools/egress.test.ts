import { describe, expect, it } from "vitest";
import type { OutboundRequest } from "@repo/chat-engine";
import { decideOutbound, hasEncodedText, MAX_SEARCH_CHARACTERS, turnOutboundPolicy } from "./egress";

const request = (change: Partial<OutboundRequest> = {}): OutboundRequest => ({
  tool: "search_web", text: "notice period rules", shown: false, shownUrls: new Set(), hasPrivate: false,
  approved: false, ...change,
});
const page = (url: string, change: Partial<OutboundRequest> = {}) =>
  request({ tool: "read_url", text: url, ...change });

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
  it("asks about everything once private material can shape it, even a shown link or a short name", () => {
    for (const item of [
      request({ text: "Ada" }), page("https://a.example/x", { shown: true }),
      request({ tool: "generate_image", text: "a boat" }),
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
  it("refuses what would need approval, and everything once the host has lost its turn", () => {
    let held = true;
    const policy = turnOutboundPolicy({ privateThread: false, mayDispatch: () => held });
    expect(policy(request())).toBe("allow");
    expect(policy(request({ hasPrivate: true }))).toBe("deny");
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
    policy(false)(request({ hasPrivate: true }));
    policy(true)(request());
    policy(false)(page("https://a.example/?q=1"));
    policy(false)(request({ text: "" }));
    held = false;
    policy(false)(request({ hasPrivate: true }));
    expect(reasons).toEqual(["private", "private", "address", "unsafe"]);
  });
});
