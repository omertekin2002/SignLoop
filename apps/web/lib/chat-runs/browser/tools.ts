import { randomUUID } from "node:crypto";
import { tool } from "ai";
import { z } from "zod";
import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
import { reserveDailySandbox } from "../admission";
import { reserveUsage } from "../budget";
import { acknowledgeRemoval, DailySandboxLimit } from "../compute/cleanup";
import { SANDBOX_SECONDS } from "../compute/sandbox";
import type { TaskContext } from "../context";
import { requestFor } from "../goal";
import { isAttemptCurrent, lockedAttempt } from "../operations";
import { taskBrowserEnabled } from "../policy";
import { cleanPassage, cleanTitle } from "../research";
import { milestone, runTransaction, RunError } from "../store";
import type { Capability, ToolOutcome } from "../task-tools";
import type { Lease, RunRow } from "../types";
import {
  browseInput,
  browserDestinations,
  loadPage,
  PageUnavailable,
} from "./pages";
import { MAX_SCREENSHOT } from "./png";
import { visitPage, fitsBundle } from "./sandbox";

import { messages } from "./messages";

function failed(
  reason: keyof typeof messages,
  pageReads = 0,
  httpFetches = 0,
  sandboxSeconds = 0,
): ToolOutcome {
  const message = messages[reason];
  return {
    failed: true,
    message,
    output: { error: message },
    usage: { pageReads, httpFetches, sandboxSeconds },
  };
}

async function reserveBrowser(lease: Lease, signal: AbortSignal) {
  return runTransaction(async (db) => {
    const run = await lockedAttempt(db, lease);
    if (
      run.input.compute ||
      run.input.focusContractId ||
      !taskBrowserEnabled(run.userId) ||
      !lease.actionId ||
      run.expiresAt ||
      run.remainingMs <= 0 ||
      run.status === "stopping" ||
      !(
        await db.query(
          "SELECT id FROM chat_run_actions WHERE run_id=$1 AND id=$2 AND goal_version=$3 AND state='executing' AND effect='read' AND tool='browse_page'",
          [run.id, lease.actionId, run.goalVersion],
        )
      ).rowCount
    )
      throw new RunError("stale");
    const name = "sl-c-" + randomUUID();
    await db.query(
      "INSERT INTO chat_sandbox_cleanup(name,run_id) VALUES($1,$2)",
      [name, run.id],
    );
    await db.query(
      "UPDATE chat_runs SET last_message='Opening an isolated public page' WHERE id=$1",
      [run.id],
    );
    await milestone(db, run.id);
    if (!(await reserveDailySandbox(db, run.userId)))
      throw new DailySandboxLimit();
    return name;
  }, signal);
}

export function composeBrowser(
  run: RunRow,
  ctx: TaskContext,
  signal: AbortSignal,
  capabilities: Map<string, Capability>,
) {
  if (
    !taskBrowserEnabled(run.userId) ||
    run.input.compute ||
    run.input.focusContractId
  )
    return;
  const request = requestFor(run);
  const allowed = () => browserDestinations(request, ctx.guard);
  const pages = allowed().filter((page) =>
    reserveUsage(run.usage, { httpFetches: page.assets.length }),
  );
  if (!pages.length) return;
  const amount = {
    pageReads: 1,
    httpFetches: Math.max(...pages.map((p) => p.assets.length)),
    sandboxSeconds: SANDBOX_SECONDS,
    storedBytes: MAX_SCREENSHOT + 36_500,
  };
  if (!reserveUsage(run.usage, amount)) return;
  capabilities.set("browse_page", {
    effect: "read",
    amount,
    schema: tool({
      description:
        "Open an explicitly permitted public URL in a new read-only browser. Observe visible text and a screenshot, optionally selecting monthly or annual billing. No forms, passwords, downloads, additional sites or external changes. The observed state and URL are saved with the source.",
      inputSchema: browseInput.extend({ url: z.enum(pages.map((p) => p.url)) }),
    }),
    async run(input, lease) {
      const data = browseInput.safeParse(input).data;
      const page = allowed().find((p) => p.url === data?.url);
      if (
        !lease?.actionId ||
        !data ||
        !page ||
        page.assets.length > amount.httpFetches ||
        !taskBrowserEnabled(run.userId) ||
        !(await isAttemptCurrent(lease))
      )
        return failed("refused");
      let loaded;
      let requestedAssets = 0;
      try {
        loaded = await loadPage(
          page,
          data.view,
          signal,
          () => requestedAssets++,
        );
      } catch (error) {
        signal.throwIfAborted();
        return failed(
          error instanceof PageUnavailable ? error.reason : "unavailable",
          1,
          requestedAssets,
        );
      }
      signal.throwIfAborted();
      if (!fitsBundle(loaded)) return failed("unavailable", 1, requestedAssets);
      let name: string;
      try {
        name = await reserveBrowser(lease, signal);
      } catch (error) {
        if (error instanceof DailySandboxLimit)
          return failed("limit", 1, page.assets.length);
        throw error;
      }
      const { result, removed, seconds } = await visitPage(
        name,
        loaded,
        signal,
      );
      if (removed) await acknowledgeRemoval(name).catch(() => {});
      signal.throwIfAborted();
      if (
        !taskBrowserEnabled(run.userId) ||
        !removed ||
        !result ||
        "error" in result
      )
        return failed(
          result && "error" in result ? result.error : "unavailable",
          1,
          page.assets.length,
          seconds,
        );
      const id = randomUUID();
      const browserState =
        result.view === "monthly"
          ? "Monthly billing selected"
          : result.view === "annual"
            ? "Annual billing selected"
            : "Public page as opened";
      const { passage } = cleanPassage(result.text);
      if (!passage)
        return failed("unavailable", 1, page.assets.length, seconds);
      const title = cleanTitle(result.title, new URL(result.url).hostname);
      return {
        message: "Captured a public page and its visible state",
        output: {
          sourceId: id,
          url: result.url,
          browserState,
          screenshot: true,
          content: fenceUntrusted(passage),
        },
        sources: [
          {
            id,
            url: result.url,
            status: 200,
            passage,
            title,
            browserState,
            screenshot: result.screenshot,
          },
        ],
        usage: {
          pageReads: 1,
          httpFetches: page.assets.length,
          sandboxSeconds: seconds,
        },
      };
    },
  });
}
