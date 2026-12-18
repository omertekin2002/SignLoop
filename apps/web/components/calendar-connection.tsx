"use client";

import { Suspense, useEffect, useId, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, Loader2 } from "lucide-react";
import { apiClient, getApiErrorMessage } from "@/lib/api-client";
import type { CalendarAccount } from "@/lib/chat-runs/calendar/types";
import { syncUsage } from "@/lib/usage-client";
import { isRecord, isUuid } from "@/lib/utils";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

// Settings side of GET/POST/DELETE /api/calendar. The pilot is off by default: with it off and
// nothing connected, or when the route is missing or fails, the card renders nothing.

export const CALENDAR_QUERY_KEY = ["calendar"] as const;

export type CalendarSettings = {
  enabled: boolean;
  sendEnabled: boolean;
  account: CalendarAccount | null;
};

/** Google's OAuth 2.0 authorization endpoint, the only page Connect may open. */
export const GOOGLE_AUTHORIZATION_ENDPOINT =
  "https://accounts.google.com/o/oauth2/v2/auth";
/** Where an owner removes an app's access to their Google Account themselves. */
export const GOOGLE_CONNECTIONS_URL =
  "https://myaccount.google.com/connections";

/** Leaves the page for Google. An object, so tests can watch the address instead of navigating. */
export const calendarNavigation = {
  assign: (url: string) => window.location.assign(url),
};

/** What `GET /api/calendar/callback` put in `?calendar=`. It names a fixed message, never a fact. */
type CallbackResult = "connected" | "failed" | "in-use";

function parseAccount(value: unknown): CalendarAccount | null | undefined {
  if (value === null) return null;
  // Any address the server stores (up to 320 characters), so a connection can always be removed.
  return isRecord(value) &&
    typeof value.id === "string" &&
    isUuid(value.id) &&
    typeof value.email === "string" &&
    value.email.trim() &&
    value.email.length <= 320 &&
    typeof value.send === "boolean"
    ? { id: value.id, email: value.email, send: value.send }
    : undefined;
}

export function parseCalendarSettings(
  payload: unknown,
): CalendarSettings | null {
  const data = isRecord(payload) ? payload.data : undefined;
  if (
    !isRecord(data) ||
    typeof data.enabled !== "boolean" ||
    typeof data.sendEnabled !== "boolean"
  )
    return null;
  const account = parseAccount(data.account);
  return account === undefined
    ? null
    : { enabled: data.enabled, sendEnabled: data.sendEnabled, account };
}

/**
 * The address to open, only when it is Google's authorization endpoint over HTTPS with a query
 * and nothing that could carry the browser or credentials elsewhere.
 */
export function googleAuthorizationUrl(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    !value.startsWith(GOOGLE_AUTHORIZATION_ENDPOINT + "?")
  )
    return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.origin + url.pathname === GOOGLE_AUTHORIZATION_ENDPOINT &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.search.length > 1
    ? url.href
    : null;
}

async function fetchCalendarSettings(signal?: AbortSignal) {
  const { data } = await apiClient.get<unknown>("/calendar", { signal });
  const settings = parseCalendarSettings(data);
  if (!settings) throw new Error("Calendar settings were malformed.");
  return settings;
}

class UnsafeAuthorizationUrl extends Error {}

const CONNECT_ERROR =
  "Google Calendar couldn't be connected right now. Try again.";
const UNSAFE_URL_ERROR =
  "SignLoop didn't open the sign-in page because its address wasn't Google's. Nothing was connected.";
const DISCONNECT_ERROR =
  "Google Calendar couldn't be disconnected right now. Try again.";

function ConnectGoogleCalendar({ sendEnabled }: { sendEnabled: boolean }) {
  const [send, setSend] = useState(false);
  const grantId = useId();
  const connect = useMutation({
    mutationFn: async (allowSend: boolean) => {
      const { data } = await apiClient.post<unknown>("/calendar", {
        send: allowSend,
      });
      const url = googleAuthorizationUrl(
        isRecord(data) && isRecord(data.data) ? data.data.url : undefined,
      );
      if (!url) throw new UnsafeAuthorizationUrl();
      return url;
    },
    onSuccess: (url) => calendarNavigation.assign(url),
  });
  // The page stays busy until the browser leaves for Google.
  const leaving = connect.isPending || connect.isSuccess;
  const allowSend = sendEnabled && send;
  return (
    <div className="space-y-4">
      <ul className="space-y-2 text-sm text-subtle-foreground">
        <li>
          <span className="font-medium text-foreground">
            Availability, read-only.
          </span>{" "}
          A task can check when your primary calendar is free or busy to suggest
          a time. This permission can&apos;t change your calendar.
        </li>
        {sendEnabled ? (
          <li>
            <span className="font-medium text-foreground">
              Invitations, optional.
            </span>{" "}
            Only if you tick the box below. Each invitation waits for your
            approval in its task before SignLoop sends it.
          </li>
        ) : null}
      </ul>
      {sendEnabled ? (
        <label className="flex min-h-11 cursor-pointer items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1 size-4 shrink-0 accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            checked={send}
            disabled={leaving}
            onChange={(event) => setSend(event.target.checked)}
          />
          <span>
            Also allow sending invitations
            <span className="block text-xs text-muted-foreground">
              Adds Google&apos;s permission to create events. SignLoop uses it
              only to add an invitation you approved to your primary calendar,
              and Google then emails its guests.
            </span>
          </span>
        </label>
      ) : null}
      <p className="text-caption text-muted-foreground">
        Google&apos;s consent screen describes each permission in Google&apos;s
        words, which can cover more than SignLoop uses. SignLoop does only what
        this card describes. Choose the Google account whose primary calendar
        you want to use. You can connect one account, and connecting it
        doesn&apos;t change how you sign in to SignLoop.
      </p>
      <div className="space-y-2">
        <Button
          type="button"
          variant="outline"
          aria-describedby={grantId}
          aria-busy={leaving}
          disabled={leaving}
          onClick={() => connect.mutate(allowSend)}
        >
          {leaving ? (
            <>
              <Loader2 className="animate-spin" aria-hidden />
              Opening Google…
            </>
          ) : (
            "Connect Google Calendar"
          )}
        </Button>
        <p id={grantId} className="text-caption text-muted-foreground">
          {allowSend
            ? "You'll grant availability and sending invitations."
            : "You'll grant availability only."}
        </p>
      </div>
      {connect.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {connect.error instanceof UnsafeAuthorizationUrl
            ? UNSAFE_URL_ERROR
            : getApiErrorMessage(connect.error, CONNECT_ERROR)}
        </p>
      ) : null}
    </div>
  );
}

function Detail({ label, children }: { label: string; children: string }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-3">
      <dt className="text-[13px] font-medium text-subtle-foreground">
        {label}
      </dt>
      <dd className="text-sm text-foreground [overflow-wrap:anywhere]">
        {children}
      </dd>
    </div>
  );
}

/** What SignLoop does with the connection today, which can be less than Google granted. */
function connectedNote(settings: CalendarSettings, account: CalendarAccount) {
  if (!settings.enabled)
    return "The calendar pilot is off right now, so tasks don't use this connection. You can still disconnect it.";
  if (account.send)
    return settings.sendEnabled
      ? "Each invitation waits for your approval in its task before SignLoop sends it."
      : "Sending invitations is off in SignLoop right now. Tasks can still check your availability.";
  return settings.sendEnabled
    ? "To allow sending invitations, disconnect and connect again with that option."
    : "Tasks can check your availability. They can't send invitations.";
}

function ConnectedCalendar({
  settings,
  account,
  onDisconnected,
}: {
  settings: CalendarSettings;
  account: CalendarAccount;
  /** Runs once the dialog has closed, so the card may then drop this account and its button. */
  onDisconnected: (revoked: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const revoked = useRef<boolean | null>(null);
  const disconnect = useMutation({
    mutationFn: async () => {
      const { data } = await apiClient.delete<unknown>("/calendar", {
        data: { id: account.id },
      });
      // Without Google's confirmation, the owner is pointed to Google's own page.
      return isRecord(data) && isRecord(data.data)
        ? data.data.revoked === true
        : false;
    },
    onSuccess: (value) => {
      revoked.current = value;
      setOpen(false);
    },
    onError: () =>
      void queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEY }),
  });
  const busy = disconnect.isPending;
  return (
    <div className="space-y-4">
      <dl className="space-y-2.5 text-sm">
        <Detail label="Google account">{account.email}</Detail>
        <Detail label="Calendar">Primary calendar</Detail>
        <Detail label="Permissions">
          {account.send
            ? "Availability (read-only) and sending invitations you approve"
            : "Availability only (read-only)"}
        </Detail>
      </dl>
      <p className="text-caption text-muted-foreground">
        {connectedNote(settings, account)}
      </p>
      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          if (busy) return;
          setOpen(next);
          if (!next) disconnect.reset();
        }}
      >
        <AlertDialogTrigger asChild>
          <Button variant="outline">Disconnect Google Calendar</Button>
        </AlertDialogTrigger>
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            if (revoked.current === null) return;
            // The trigger leaves with the connection, so the result takes focus instead.
            event.preventDefault();
            onDisconnected(revoked.current);
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Google Calendar?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>
                  SignLoop stops using{" "}
                  <span className="[overflow-wrap:anywhere]">
                    {account.email}
                  </span>{" "}
                  and asks Google to revoke its access. Tasks can no longer
                  check your availability or send invitations.
                </p>
                <p>
                  If Google doesn&apos;t confirm, you can remove SignLoop from
                  your Google Account&apos;s third-party connections yourself.
                </p>
                <p>
                  Invitations already sent stay on your calendar and with their
                  guests. Disconnecting doesn&apos;t cancel them.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {disconnect.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {getApiErrorMessage(disconnect.error, DISCONNECT_ERROR)}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel type="button" disabled={busy}>
              Cancel
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              aria-busy={busy}
              disabled={busy || disconnect.isSuccess}
              onClick={() => disconnect.mutate()}
            >
              {busy ? (
                <>
                  <Loader2 className="animate-spin" aria-hidden />
                  Disconnecting…
                </>
              ) : (
                "Disconnect"
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function callbackNotice(
  result: CallbackResult,
  settings: CalendarSettings | undefined,
) {
  if (result === "in-use")
    return "That Google account is already connected to another SignLoop account. Disconnect it there first.";
  const retry = settings?.enabled && !settings.account;
  if (result === "connected" && settings?.account)
    return `Google Calendar is connected as ${settings.account.email}.`;
  if (result === "connected")
    return `SignLoop couldn't confirm a calendar connection.${retry ? " You can try again below." : ""}`;
  return `The Google Calendar connection didn't finish.${retry ? " You can try again below." : ""}`;
}

/**
 * Google Calendar's settings row, in its own settings group. `result` is the callback's
 * `?calendar=` value: it only picks a fixed message, and what the card says is connected comes
 * from the server.
 */
export function CalendarConnection({
  enabled,
  result,
}: {
  enabled: boolean;
  result: CallbackResult | null;
}) {
  const query = useQuery({
    queryKey: CALENDAR_QUERY_KEY,
    queryFn: ({ signal }) => fetchCalendarSettings(signal),
    enabled,
    staleTime: 60_000,
  });
  const queryClient = useQueryClient();
  const [disconnected, setDisconnected] = useState<{ revoked: boolean }>();
  const notice = useRef<HTMLDivElement>(null);
  const finishDisconnect = (revoked: boolean) => {
    setDisconnected({ revoked });
    queryClient.setQueryData<CalendarSettings>(
      CALENDAR_QUERY_KEY,
      (previous) => (previous ? { ...previous, account: null } : previous),
    );
    void queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEY });
    // The composer offers calendar tasks from the usage response.
    void syncUsage(queryClient);
    notice.current?.focus();
  };
  const settings = query.data;
  const account = settings?.account ?? null;
  const loadFailed = !settings && query.isError;
  const loading = !settings && !query.isError;
  // Returning from Google gets an answer even if settings can't load; otherwise stay out of the way.
  // The card shows while they load, so its status region is in place, empty, before the answer
  // fills it: screen readers announce a change to a live region, not one inserted with its text.
  const visible = settings
    ? settings.enabled || !!account || !!result || !!disconnected
    : !!result;
  if (!visible) return null;
  return (
    <div className="settings-group">
      <Card className="settings-row">
        <CardHeader>
          <CardTitle as="h2">
            <CalendarDays aria-hidden />
            Google Calendar
          </CardTitle>
          <CardDescription>
            Optional. Lets a task in a saved chat check when you&apos;re free
            and, if you allow it, send a meeting invitation you approve.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div
            ref={notice}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            // Focus lands here after a disconnect removes its button.
            tabIndex={-1}
            className="rounded-sm text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring [&:not(:empty)]:mb-4"
          >
            {disconnected ? (
              disconnected.revoked ? (
                <p>
                  Google Calendar disconnected. Google confirmed that
                  SignLoop&apos;s access is revoked.
                </p>
              ) : (
                <p>
                  Google Calendar disconnected from SignLoop, but Google
                  didn&apos;t confirm that SignLoop&apos;s access is revoked.
                  Remove SignLoop in your{" "}
                  <a
                    href={GOOGLE_CONNECTIONS_URL}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="text-primary-text underline underline-offset-2"
                  >
                    Google Account&apos;s third-party connections
                  </a>
                  .
                </p>
              )
            ) : result && !loading ? (
              <p>{callbackNotice(result, settings)}</p>
            ) : null}
          </div>
          {loadFailed ? (
            <p className="text-sm text-muted-foreground">
              Calendar settings couldn&apos;t be loaded. Reload the page to
              check the connection.
            </p>
          ) : account && settings ? (
            <ConnectedCalendar
              key={account.id}
              settings={settings}
              account={account}
              onDisconnected={finishDisconnect}
            />
          ) : settings?.enabled ? (
            <ConnectGoogleCalendar sendEnabled={settings.sendEnabled} />
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

function CalendarConnectionFromUrl({ enabled }: { enabled: boolean }) {
  const searchParams = useSearchParams();
  const [result] = useState<CallbackResult | null>(() => {
    const value = searchParams?.get("calendar");
    return value === "connected" || value === "failed" || value === "in-use"
      ? value
      : null;
  });
  // Read once: a reload or a shared link must not repeat the message.
  useEffect(() => {
    if (!result) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("calendar");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, [result]);
  return <CalendarConnection enabled={enabled} result={result} />;
}

/**
 * Settings' Google Calendar group, shown only while the pilot is on or an account is connected.
 * The callback's `?calendar=` is read on the client, so the settings page stays prerendered.
 */
export function CalendarConnectionCard({ enabled }: { enabled: boolean }) {
  return (
    <Suspense fallback={null}>
      <CalendarConnectionFromUrl enabled={enabled} />
    </Suspense>
  );
}
