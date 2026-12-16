import { randomInt } from "node:crypto";
import type { Draw } from "./retry-policy";

/**
 * The production draw for retry-policy.ts: node:crypto's randomInt, called with exactly the
 * arguments it is given (randomInt(max) or randomInt(min, max)), so code and tests that mock
 * `node:crypto` see the same calls as before the policy existed.
 */
export const nodeDraw = ((min: number, max?: number) =>
  max === undefined ? randomInt(min) : randomInt(min, max)) as Draw;
