import { describe, expect, it } from "vitest";
import {
  isListedParty,
  MAX_PARTY_LENGTH,
  orderPartyChoices,
  parsePartyUpdate,
  partyChoices,
} from "./contract-party";

describe("partyChoices", () => {
  it("keeps each named party once, trimmed, in the analysis's order", () => {
    expect(
      partyChoices([" Example Studio Ltd ", "Client Co", "Example Studio Ltd", "Unknown", "", 7, null]),
    ).toEqual(["Example Studio Ltd", "Client Co"]);
  });

  it("drops a name too long to confirm and anything that is not a list", () => {
    expect(partyChoices(["x".repeat(MAX_PARTY_LENGTH + 1), "y".repeat(MAX_PARTY_LENGTH)])).toEqual([
      "y".repeat(MAX_PARTY_LENGTH),
    ]);
    expect(partyChoices(undefined)).toEqual([]);
    expect(partyChoices("Example Studio Ltd")).toEqual([]);
  });
});

describe("isListedParty", () => {
  it("compares after trimming, and exactly otherwise", () => {
    expect(isListedParty("Example Studio Ltd", ["  Example Studio Ltd"])).toBe(true);
    expect(isListedParty("example studio ltd", ["Example Studio Ltd"])).toBe(false);
    expect(isListedParty(null, ["Example Studio Ltd"])).toBe(false);
  });
});

describe("orderPartyChoices", () => {
  it("lists the earlier draft's party first only when it is one of the choices", () => {
    expect(orderPartyChoices(["A Ltd", "B Ltd", "C Ltd"], "B Ltd")).toEqual(["B Ltd", "A Ltd", "C Ltd"]);
    expect(orderPartyChoices(["A Ltd", "B Ltd"], "Z Ltd")).toEqual(["A Ltd", "B Ltd"]);
    expect(orderPartyChoices(["A Ltd", "B Ltd"], null)).toEqual(["A Ltd", "B Ltd"]);
  });
});

describe("parsePartyUpdate", () => {
  it("accepts exactly { party: string | null }", () => {
    expect(parsePartyUpdate({ party: " Example Studio Ltd " })).toEqual({ party: "Example Studio Ltd" });
    expect(parsePartyUpdate({ party: null })).toEqual({ party: null });
  });

  it.each([
    [{}],
    [{ party: "" }],
    [{ party: 3 }],
    [{ party: "A", jurisdiction: "Ontario" }],
    [{ jurisdiction: "Ontario" }],
    [["A"]],
    [null],
    [{ party: "x".repeat(MAX_PARTY_LENGTH + 1) }],
  ])("refuses %j", (body) => {
    expect(parsePartyUpdate(body)).toBeNull();
  });
});
