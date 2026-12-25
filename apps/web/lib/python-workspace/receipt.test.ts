import { expect, it } from "vitest";
import type { Receipt } from "./guest-protocol";
import { errorOf, statusOf } from "./receipt";

const receipt = (outcome: Receipt["observed"]["outcome"], kernelReplaced: boolean, status: "ok" | "error" = "ok") =>
  ({
    observed: { outcome, kernelReplaced },
    reported: { status, error: status === "error" ? { name: "KeyError", message: "'a'", traceback: "KeyError: 'a'" } : null },
  }) as Receipt;

it("says that Python was restarted only when it was", () => {
  expect(statusOf(receipt("exited", false))).toBe("ok");
  expect(statusOf(receipt("exited", false, "error"))).toBe("error");
  expect(statusOf(receipt("timeout", false))).toBe("timeout");
  expect(statusOf(receipt("interrupted", false))).toBe("interrupted");
  for (const outcome of ["oom", "timeout", "killed", "interrupted"] as const)
    expect(statusOf(receipt(outcome, true)), outcome).toBe("restarted");
  // A conversion that used too much memory ends alone. The variables are still there.
  const child = receipt("oom", false);
  expect(statusOf(child)).toBe("error");
  expect(errorOf(child)!.line).toContain("still there");
  expect(errorOf(receipt("oom", true))!.line).toContain("restarted");
});
