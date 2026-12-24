"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { Check } from "@/components/ui/check";
import { pushState, turnPushOff, turnPushOn, type PushState } from "@/lib/push-client";

const STATES: Record<PushState, string> = {
  on: "",
  off: "",
  denied:
    "Your browser blocks notifications from SignLoop. Allow them in the browser’s settings for this site, then reload the page.",
  unsupported: "This browser can’t receive notifications from SignLoop.",
};

/** Notifications about replies. The first choice is this browser's, the second the account's. */
export function ChatNotifications({
  titles,
  saving,
  onTitles,
}: {
  titles: boolean;
  saving: boolean;
  onTitles: (titles: boolean) => void;
}) {
  const userId = useAuth().user?.id;
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!userId) return;
    let left = false;
    pushState(userId)
      .catch((): PushState => "off")
      .then((now) => {
        if (!left) setState(now);
      });
    return () => {
      left = true;
    };
  }, [userId]);
  const change = async (on: boolean) => {
    if (!userId) return;
    setBusy(true);
    setError("");
    try {
      setState(await (on ? turnPushOn(userId) : turnPushOff()));
    } catch (failure) {
      setError(
        failure instanceof Error && failure.name === "Error"
          ? failure.message
          : "This browser could not turn notifications on. Try again later.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset className="space-y-2">
      <legend className="text-[13px] font-medium text-subtle-foreground">Notifications</legend>
      <Check
        checked={state === "on"}
        disabled={busy || state === null || state === "denied" || state === "unsupported"}
        onChange={(on) => void change(on)}
        label="Notify me in this browser"
        description="When a reply is ready or waits for you, unless you are looking at it. Signing out ends this."
      />
      <p role="status" className="text-sm text-subtle-foreground empty:hidden">
        {state ? STATES[state] : ""}
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Check
        checked={titles}
        disabled={saving}
        onChange={onTitles}
        label="Name the chat in notifications"
        description="In every browser you turned them on in. Without this, a notification shows nothing from your chats."
      />
    </fieldset>
  );
}
