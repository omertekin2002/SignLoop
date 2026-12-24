import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { taskAccess, taskCalendarEnabled, turnFilesEnabled, turnPushEnabled, turnPythonEnabled, turnsEnabled } from "@/lib/chat-runs/policy";
import { configuredVapidKeys } from "@/lib/push";
import { getInferenceQuota, getUserSettingsByUserId } from "@/lib/server-db";
import {
  INFERENCE_POLICY,
  rateLimitHeaders,
  type UsageResponse,
} from "@/lib/inference-policy";

const NO_STORE = { "Cache-Control": "private, no-store" };

// Reports the signed-in account's shared chat/analysis quota. Reading it never claims any.
export async function GET() {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) {
    authed.headers.set("Cache-Control", NO_STORE["Cache-Control"]);
    return authed;
  }
  try {
    const { account, service } = await getInferenceQuota(authed.userId);
    let tasks: UsageResponse["tasks"] = taskAccess(authed.userId);
    if (tasks && taskCalendarEnabled(authed.userId)) {
      const { calendarConfigured, calendarAccount } = await import("@/lib/chat-runs/calendar/connection");
      if (calendarConfigured()) {
        const calendar = await calendarAccount(authed.userId);
        if (calendar) {
          const { allowsInvitations } = await import("@/lib/chat-runs/calendar/access");
          tasks = {...tasks,calendar:{...calendar,send:calendar.send && allowsInvitations(authed.userId)}};
        }
      }
    }
    if (tasks) {
      // The operator closed new starts (docs/agent-loop-runbook.md): offer quick replies only.
      const { taskStartsOpen } = await import("@/lib/chat-runs/runtime-fence");
      if (!(await taskStartsOpen()))
        tasks = { ...tasks, automatic: false, paused: "closed" };
      else {
        // Today's Workflow allowance is used up (Vercel only): new starts would be refused.
        const { workflowStartsAllowed } = await import(
          "@/lib/chat-runs/workflow-allowance"
        );
        if (!(await workflowStartsAllowed()))
          tasks = { ...tasks, automatic: false, paused: "allowance" };
      }
    }
    let turns: UsageResponse["turns"];
    if (turnsEnabled(authed.userId)) {
      const { turnStartsOpen } = await import("@/lib/chat-runs/runtime-fence");
      const [open, settings] = await Promise.all([
        turnStartsOpen(),
        getUserSettingsByUserId(authed.userId),
      ]);
      turns = {
        ...(open ? {} : { paused: "closed" as const }),
        ...(settings?.followUp === "queue" ? { followUp: "queue" as const } : {}),
        ...(turnPythonEnabled(authed.userId)
          ? { python: settings?.codeExecution ?? "auto" }
          : {}),
        ...(turnFilesEnabled(authed.userId) ? { files: true as const } : {}),
        ...(turnPushEnabled(authed.userId) && configuredVapidKeys() ? { push: true as const } : {}),
      };
    }
    const body: UsageResponse = {
      account,
      shared: INFERENCE_POLICY.shared,
      tasks,
      ...(turns ? { turns } : {}),
      service,
    };
    return NextResponse.json(body, {
      headers: { ...NO_STORE, ...rateLimitHeaders(account) },
    });
  } catch (error) {
    console.error("Usage lookup failed:", error);
    return NextResponse.json(
      { error: "Usage is temporarily unavailable. Please try again shortly." },
      { status: 503, headers: NO_STORE },
    );
  }
}
