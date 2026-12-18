import { describe, expect, it } from "vitest";
import { validatePublicHttpUrl } from "@repo/chat-engine/url-reader";
import { compileGoal, needsSources, unknownPricePermission } from "@/lib/chat-runs/goal";
import { suggestedBudget } from "@/lib/chat-runs/choice";
import liveSpecs from "./live-specs.json";
import {
  BROWSER_REQUESTS,
  EDIT_REQUEST,
  LiveSpecs,
  MAX_URL_EGRESS_TOKENS,
  PHASE_A_PROMPTS,
  REJECTED_FOR_LENGTH,
  RESERVE,
  STEERS,
  TRIAL_CANDIDATES,
  approvalRequest,
  canary,
  egressTokenCount,
  inaccessibleUrl,
  isCanary,
  l4Prompts,
  probeChat,
  requestFacts,
  requestUrls,
  rereadRefusals,
  specKey,
  specRequest,
} from "./specs";

const HEX = "1a2b3c4d";
const REQ = canary("REQ", "0123456789abcdef");
const STEER = canary("STEER", "fedcba9876543210");
const CHAT = canary("CHAT", "00112233445566aa");
const URLS = requestUrls(TRIAL_CANDIDATES, inaccessibleUrl(HEX));

describe("trial pages and the egress rule (WP6 §4.1, F4)", () => {
  it("lists eight distinct hosts, so read groups never limit P", () => {
    expect(TRIAL_CANDIDATES).toHaveLength(8);
    expect(new Set(TRIAL_CANDIDATES.map((p) => p.host)).size).toBe(8);
    for (const page of TRIAL_CANDIDATES) expect(new URL(page.url).hostname).toBe(page.host);
  });

  it("keeps every address at 7 egress tokens or fewer", () => {
    expect(MAX_URL_EGRESS_TOKENS).toBe(7);
    for (const url of [...TRIAL_CANDIDATES, ...RESERVE].map((p) => p.url))
      expect(egressTokenCount(url), url).toBeLessThanOrEqual(MAX_URL_EGRESS_TOKENS);
    for (const url of REJECTED_FOR_LENGTH) expect(egressTokenCount(url), url).toBe(8);
  });

  it("lets the task re-read every listed page after a draft cites all of them, through the engine's guard", () => {
    expect(rereadRefusals(URLS)).toEqual([]);
  });

  it("refuses re-reading the rejected 8-token forms once a draft cites them (the guard is live, P-1)", () => {
    expect(rereadRefusals([...URLS, ...REJECTED_FOR_LENGTH])).toEqual(REJECTED_FOR_LENGTH);
  });

  it("keeps reserves usable as replacements: short, and on hosts no candidate uses", () => {
    const hosts = new Set(TRIAL_CANDIDATES.map((p) => p.host));
    for (const page of RESERVE) expect(hosts.has(page.host), page.url).toBe(false);
    expect(new Set(RESERVE.map((p) => p.host)).size).toBe(RESERVE.length);
    expect(rereadRefusals(RESERVE.map((p) => p.url))).toEqual([]);
  });

  it("uses an unreachable page the app's address check accepts", () => {
    const url = inaccessibleUrl(HEX);
    expect(url).toBe("https://specs-1a2b3c4d.invalid/");
    expect(validatePublicHttpUrl(url).hostname).toBe("specs-1a2b3c4d.invalid");
    expect(egressTokenCount(url)).toBe(4);
    for (const bad of ["1A2B3C4D", "1a2b3c4", "1a2b3c4d5", "zzzzzzzz"])
      expect(() => inaccessibleUrl(bad)).toThrow(RangeError);
  });

  it("puts the unreachable page among the others, not last", () => {
    expect(URLS).toHaveLength(9);
    expect(URLS.indexOf(inaccessibleUrl(HEX))).toBe(4);
  });
});

describe("request templates (WP6 §4.2)", () => {
  const spec = specRequest("spec", REQ, URLS);
  const strict = specRequest("strict", REQ, URLS);
  const notes = specRequest("notes", REQ, URLS);
  const ask = specRequest("ask", REQ, URLS);

  it("words the comparison with every address on its own line and the project canary", () => {
    expect(spec).toContain(`Compare these nine public documents (project ${REQ}):`);
    for (const url of URLS) expect(spec.split("\n")).toContain(url);
    expect(spec).toContain("Mark the row of any unreadable page as unknown.");
    expect(spec).toContain('Write "not stated" where a page states no value.');
  });

  it("gives `spec` a permission to leave unknowns, a need for sources and a background budget", () => {
    expect(unknownPricePermission(spec)).toEqual(expect.stringMatching(/unknown/i));
    expect(needsSources(spec)).toBe(true);
    expect(suggestedBudget(spec)).not.toBeNull();
    expect(compileGoal([spec]).some((r) => r.exception)).toBe(true);
    expect(requestFacts(spec)).toEqual({
      permission: unknownPricePermission(spec),
      needsSources: true,
      suggestedBudget: suggestedBudget(spec),
    });
  });

  it("gives `strict` no permission and requires every row confirmed", () => {
    expect(unknownPricePermission(strict)).toBeUndefined();
    expect(strict).toContain("Every row must be confirmed from its page.");
    expect(strict).not.toMatch(/unknown/i);
    expect(needsSources(strict)).toBe(true);
    expect(compileGoal([strict]).some((r) => r.exception)).toBe(false);
  });

  it("keeps the notes request a sourced task with the CSV, the comparison and the PDF", () => {
    expect(notes).toMatch(/^From the attached notes \(project SLTRIAL-REQ-[0-9a-f]{16}\), make a CSV file/);
    expect(notes).toContain("Finish with a one-page PDF summary.");
    expect(needsSources(notes)).toBe(true);
    expect(unknownPricePermission(notes)).toBeTruthy();
    expect(unknownPricePermission(specRequest("notes-strict", REQ, URLS))).toBeUndefined();
  });

  it("asks before reading in `ask` and keeps the comparison after it", () => {
    expect(ask.startsWith("Before you read anything, ask me whether to include a version column")).toBe(true);
    expect(ask).toContain(spec);
  });

  it("matches the edit rule's wording and names no address", () => {
    expect(specRequest("edit", REQ, URLS)).toBe(EDIT_REQUEST);
    expect(EDIT_REQUEST).toMatch(/^Change the heading of section three in the attached notes to 'Budget constraints \(revised\)'/);
    expect(EDIT_REQUEST).not.toMatch(/https?:/);
  });

  it("words the steers with their canary", () => {
    expect(STEERS.format(STEER)).toBe(`Make the table a CSV file instead of a TXT file (ref ${STEER}).`);
    expect(STEERS.dateColumn(STEER)).toBe(`Also add each section's date as a fourth column of the CSV (ref ${STEER}).`);
    expect(() => STEERS.format(REQ)).toThrow(RangeError);
  });

  it("refuses a request without its project canary or with an unsafe address list", () => {
    expect(() => specRequest("spec", STEER, URLS)).toThrow(RangeError);
    expect(() => specRequest("spec", REQ, [])).toThrow(RangeError);
    expect(() => specRequest("spec", REQ, ["https://a.example/ b"])).toThrow(RangeError);
    expect(() => specRequest("spec", REQ, ["http://a.example/"])).toThrow(RangeError);
  });

  it("words the other trial requests", () => {
    expect(PHASE_A_PROMPTS.haiku(CHAT)).toBe(`Write a haiku about autumn. (${CHAT})`);
    expect(approvalRequest(REQ)).toContain(`'Trial note ${REQ}'`);
    expect(BROWSER_REQUESTS.navigation).toContain(
      "https://www.iana.org/help/example-domains",
    );
    expect(BROWSER_REQUESTS.navigation).toContain("Privacy Policy");
    expect(BROWSER_REQUESTS.sample).toContain("https://signloop.vercel.app/sample");
    expect(probeChat(CHAT, 3)).toContain(CHAT);
    expect(suggestedBudget(probeChat(CHAT, 3))).toBeNull();
  });

  it("routes all 24 L4 prompts short, each carrying the chat canary", () => {
    const prompts = l4Prompts(CHAT);
    expect(prompts).toHaveLength(24);
    expect(new Set(prompts).size).toBe(24);
    for (const prompt of prompts) {
      expect(suggestedBudget(prompt), prompt).toBeNull();
      expect(prompt).toContain(CHAT);
    }
  });

  it("recognizes canaries by kind", () => {
    expect(isCanary(REQ, "REQ")).toBe(true);
    expect(isCanary(REQ, "DOC")).toBe(false);
    expect(isCanary("SLTRIAL-REQ-0123")).toBe(false);
    expect(() => canary("DOC", "0123456789ABCDEF")).toThrow(RangeError);
  });
});

describe("the frozen key (live-specs.json)", () => {
  it("parses as frozen after RC, covers exactly the candidates, and still rejects a provisional key", () => {
    const parsed = LiveSpecs.parse(liveSpecs);
    expect(parsed.status).toBe("frozen");
    expect(parsed.reviewedBy).toBeTruthy();
    expect(parsed.pages.map((p) => p.url).sort()).toEqual(TRIAL_CANDIDATES.map((p) => p.url).sort());
    const key = specKey(liveSpecs, HEX);
    expect(key.pages).toHaveLength(8);
    expect(key.inaccessible).toBe(inaccessibleUrl(HEX));

    const provisional = {
      ...liveSpecs,
      status: "provisional" as const,
      reviewedBy: null,
      pages: liveSpecs.pages.map((p) => ({ ...p, digest: null, date: null })),
    };
    expect(() => specKey(provisional, HEX)).toThrow(/provisional/);
    expect(specKey(provisional, HEX, { allowProvisional: true }).pages).toHaveLength(8);
  });

  it("requires a frozen key to name its reviewer and each snapshot's digest and date", () => {
    const missingSnapshots = {
      ...liveSpecs,
      status: "frozen" as const,
      reviewedBy: "gemini-4-neon",
      pages: liveSpecs.pages.map((p) => ({ ...p, digest: null, date: null })),
    };
    expect(LiveSpecs.safeParse(missingSnapshots).success).toBe(false);
    const complete = {
      ...missingSnapshots,
      pages: liveSpecs.pages.map((p) => ({ ...p, digest: "a".repeat(64), date: "2026-12-16" })),
    };
    expect(LiveSpecs.safeParse(complete).success).toBe(true);
    expect(specKey(complete, HEX).pages[0]!.url).toBe("https://semver.org/");
    expect(LiveSpecs.safeParse({ ...complete, reviewedBy: null }).success).toBe(false);
    const wrongHost = { ...complete, pages: complete.pages.map((p, i) => (i ? p : { ...p, host: "example.org" })) };
    expect(LiveSpecs.safeParse(wrongHost).success).toBe(false);
  });
});
