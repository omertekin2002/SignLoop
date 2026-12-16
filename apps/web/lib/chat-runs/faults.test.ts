import { describe, expect, it } from "vitest";
import { FAULT_LIMIT, countableFault } from "./faults";
import { RunError } from "./store";

const withCode = (message: string, code: string) =>
  Object.assign(new Error(message), { code });

describe("countableFault", () => {
  it("pins FAULT_LIMIT to 4", () => {
    expect(FAULT_LIMIT).toBe(4);
  });

  it("excludes every RunError, including a synthetic fenced code", () => {
    const codes = [
      "calendar",
      "gone",
      "conflict",
      "stale",
      "budget",
      "invalid",
      "quota",
      "capacity",
      "unverified",
      "unsettled",
      "decided",
      "narrow",
    ] as const;
    for (const code of codes) {
      expect(countableFault(new RunError(code))).toBe(false);
    }
    const syntheticFenced = new RunError("fenced" as never);
    expect(countableFault(syntheticFenced)).toBe(false);
  });

  it("excludes PostgreSQL transient SQLSTATE classes 08, 40, 53, 57 and code 55P03", () => {
    for (const code of [
      "08006",
      "08003",
      "40001",
      "40P01",
      "53300",
      "53200",
      "57014",
      "57P01",
      "55P03",
    ]) {
      expect(countableFault(withCode(`pg ${code}`, code)), code).toBe(false);
    }
    // Non-transient SQLSTATE (e.g. check violation 23514 or syntax error 42601) counts.
    expect(countableFault(withCode("check violation", "23514"))).toBe(true);
    expect(countableFault(withCode("syntax error", "42601"))).toBe(true);
  });

  it("excludes Node network codes, UND_ERR_* codes, and TypeError fetch failed", () => {
    for (const code of [
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "EPIPE",
      "ENOTFOUND",
      "EAI_AGAIN",
      "UND_ERR_SOCKET",
      "UND_ERR_CONNECT_TIMEOUT",
    ]) {
      expect(countableFault(withCode(`net ${code}`, code)), code).toBe(false);
    }
    expect(countableFault(new TypeError("fetch failed"))).toBe(false);
  });

  it("excludes AbortError and TimeoutError", () => {
    expect(countableFault(new DOMException("Aborted", "AbortError"))).toBe(
      false,
    );
    expect(countableFault(new DOMException("Timed out", "TimeoutError"))).toBe(
      false,
    );
    const abortErr = Object.assign(new Error("aborted"), {
      name: "AbortError",
    });
    expect(countableFault(abortErr)).toBe(false);
    expect(countableFault(withCode("aborted", "ABORT_ERR"))).toBe(false);
  });

  it("excludes an error whose cause chain matches an excluded class", () => {
    const netWrapped = new Error("upstream call failed", {
      cause: withCode("socket hang up", "ECONNRESET"),
    });
    expect(countableFault(netWrapped)).toBe(false);

    const deepWrapped = new Error("outer", {
      cause: new Error("middle", {
        cause: withCode("deadlock detected", "40P01"),
      }),
    });
    expect(countableFault(deepWrapped)).toBe(false);

    const fencedWrapped = new Error("step aborted", {
      cause: new RunError("fenced" as never),
    });
    expect(countableFault(fencedWrapped)).toBe(false);

    const fetchWrapped = new Error("request failed", {
      cause: new TypeError("fetch failed"),
    });
    expect(countableFault(fetchWrapped)).toBe(false);

    // Cyclic cause chain does not loop and counts when nothing in it is excluded.
    const cyclic: Error & { cause?: unknown } = new Error("cycle");
    cyclic.cause = cyclic;
    expect(countableFault(cyclic)).toBe(true);
  });

  it("counts a plain TypeError and other unexpected errors", () => {
    expect(
      countableFault(new TypeError("Cannot read properties of undefined")),
    ).toBe(true);
    expect(countableFault(new Error("Unexpected invariant failure"))).toBe(
      true,
    );
    expect(countableFault(new RangeError("Invalid array length"))).toBe(true);
    expect(countableFault("raw string error")).toBe(true);
  });
});
