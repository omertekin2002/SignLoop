import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
  syncUsage: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({
  apiClient: { get: mocks.get, post: mocks.post, delete: mocks.delete },
  getApiErrorMessage: (
    error: { response?: { data?: { error?: string } } },
    fallback: string,
  ) => error?.response?.data?.error ?? fallback,
}));
vi.mock("@/lib/usage-client", () => ({ syncUsage: mocks.syncUsage }));
// The card reads the callback's result from the address bar, as the page does.
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

import {
  CalendarConnectionCard,
  GOOGLE_CONNECTIONS_URL,
  calendarNavigation,
  googleAuthorizationUrl,
  parseCalendarSettings,
} from "@/components/calendar-connection";

const ACCOUNT = {
  id: "6a8c0e2f-4b6d-4f8a-9c1e-3b5d7f9a1c4e",
  email: "owner.calendar@studio.test",
  send: false,
};
const AUTHORIZATION =
  "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc&scope=x";

const ok = (data: unknown) => Promise.resolve({ data });
const refused = (status: number, error?: string) =>
  Promise.reject(
    Object.assign(new Error(error ?? String(status)), {
      response: { status, data: error ? { error } : {} },
    }),
  );
const settings = (
  data: Partial<{
    enabled: boolean;
    sendEnabled: boolean;
    account: typeof ACCOUNT | null;
  }>,
) =>
  ok({
    data: { enabled: true, sendEnabled: false, account: null, ...data },
  });

function renderCard(search = "") {
  window.history.replaceState(null, "", `/settings${search}`);
  const user = userEvent.setup({ delay: null });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <CalendarConnectionCard enabled />
    </QueryClientProvider>,
  );
  return { user, client, ...view };
}

const heading = () =>
  screen.findByRole("heading", { name: "Google Calendar", level: 2 });

/** The card shows as soon as Google sends the owner back; its answer follows once settings load. */
const answered = (text: string) =>
  waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(text));

let assign: MockInstance<(url: string) => void>;
beforeEach(() => {
  assign = vi.spyOn(calendarNavigation, "assign").mockImplementation(() => {});
});
afterEach(() => {
  vi.resetAllMocks();
  assign.mockRestore();
  window.history.replaceState(null, "", "/");
});

describe("googleAuthorizationUrl", () => {
  it("accepts only Google's authorization endpoint with a query", () => {
    expect(googleAuthorizationUrl(AUTHORIZATION)).toBe(AUTHORIZATION);
    for (const value of [
      "http://accounts.google.com/o/oauth2/v2/auth?client_id=test",
      "https://accounts.google.com.evil.test/o/oauth2/v2/auth?client_id=test",
      "https://accounts.google.com@evil.test/o/oauth2/v2/auth?client_id=test",
      "https://user:pass@accounts.google.com/o/oauth2/v2/auth?client_id=test",
      "https://accounts.google.com:8443/o/oauth2/v2/auth?client_id=test",
      "https://accounts.google.com/o/oauth2/v2/auth/../../signin?client_id=test",
      "https://accounts.google.com/o/oauth2/v2/authorize?client_id=test",
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=test#fragment",
      "https://accounts.google.com/o/oauth2/v2/auth?",
      "https://accounts.google.com/o/oauth2/v2/auth",
      "https://evil.test/?next=https://accounts.google.com/o/oauth2/v2/auth?x=1",
      "/api/calendar/callback?calendar=connected",
      "javascript:alert(1)",
      "",
      null,
      { url: AUTHORIZATION },
    ])
      expect(googleAuthorizationUrl(value)).toBeNull();
  });
});

describe("parseCalendarSettings", () => {
  it("reads the route's shape and refuses anything else", () => {
    expect(
      parseCalendarSettings({
        data: { enabled: false, sendEnabled: false, account: ACCOUNT },
      }),
    ).toEqual({ enabled: false, sendEnabled: false, account: ACCOUNT });
    for (const payload of [
      null,
      { enabled: true, sendEnabled: true, account: null },
      { data: { enabled: "yes", sendEnabled: false, account: null } },
      { data: { enabled: true, account: null } },
      { data: { enabled: true, sendEnabled: false } },
      {
        data: {
          enabled: true,
          sendEnabled: false,
          account: { ...ACCOUNT, id: "not-a-uuid" },
        },
      },
      {
        data: {
          enabled: true,
          sendEnabled: false,
          account: { ...ACCOUNT, send: "true" },
        },
      },
      {
        data: {
          enabled: true,
          sendEnabled: false,
          account: { ...ACCOUNT, email: " " },
        },
      },
    ])
      expect(parseCalendarSettings(payload)).toBeNull();
  });

  it("accepts any address the server stores, so a connection can always be removed", () => {
    // 320 characters, the column's limit, past the 254 the Calendar adapter sends from.
    const stored = "a".repeat(64) + "@" + "b".repeat(250) + ".test";
    expect(stored).toHaveLength(320);
    const account = { ...ACCOUNT, email: stored };
    expect(
      parseCalendarSettings({
        data: { enabled: true, sendEnabled: false, account },
      }),
    ).toEqual({ enabled: true, sendEnabled: false, account });
    expect(
      parseCalendarSettings({
        data: {
          enabled: true,
          sendEnabled: false,
          account: { ...ACCOUNT, email: stored + "x" },
        },
      }),
    ).toBeNull();
  });
});

describe("Google Calendar settings", () => {
  it("shows nothing while the pilot is off and nothing is connected", async () => {
    mocks.get.mockReturnValue(settings({ enabled: false }));
    const { container } = renderCard();
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));
    expect(mocks.get).toHaveBeenCalledWith("/calendar", {
      signal: expect.any(AbortSignal),
    });
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it.each([
    ["the route is missing", () => refused(404)],
    ["the route fails", () => refused(500, "Database unavailable")],
    ["the response is malformed", () => ok({ enabled: true })],
  ])("shows nothing, and no error, when %s", async (_, response) => {
    mocks.get.mockImplementation(response);
    const { container } = renderCard();
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("explains availability and connects with availability only by default", async () => {
    mocks.get.mockReturnValue(settings({ sendEnabled: true }));
    mocks.post.mockReturnValue(ok({ data: { url: AUTHORIZATION } }));
    const { user } = renderCard();
    await heading();

    expect(screen.getByText(/Availability, read-only\./)).toBeInTheDocument();
    expect(
      screen.getByText(/describes each permission in Google's words/),
    ).toBeInTheDocument();
    const permission = screen.getByRole("checkbox", {
      name: /Also allow sending invitations/,
    });
    expect(permission).not.toBeChecked();
    const connect = screen.getByRole("button", {
      name: "Connect Google Calendar",
    });
    expect(connect).toHaveAccessibleDescription(
      "You'll grant availability only.",
    );

    await user.click(connect);
    expect(mocks.post).toHaveBeenCalledWith("/calendar", { send: false });
    await waitFor(() => expect(assign).toHaveBeenCalledWith(AUTHORIZATION));
    // The page stays busy until the browser leaves.
    expect(
      screen.getByRole("button", { name: "Opening Google…" }),
    ).toBeDisabled();
  });

  it("asks for invitation permission only when the owner ticks it", async () => {
    mocks.get.mockReturnValue(settings({ sendEnabled: true }));
    mocks.post.mockReturnValue(ok({ data: { url: AUTHORIZATION } }));
    const { user } = renderCard();
    await heading();
    await user.click(
      screen.getByRole("checkbox", { name: /Also allow sending invitations/ }),
    );
    const connect = screen.getByRole("button", {
      name: "Connect Google Calendar",
    });
    expect(connect).toHaveAccessibleDescription(
      "You'll grant availability and sending invitations.",
    );
    await user.click(connect);
    expect(mocks.post).toHaveBeenCalledWith("/calendar", { send: true });
    await waitFor(() => expect(assign).toHaveBeenCalledWith(AUTHORIZATION));
  });

  it("never offers invitation permission while sending is off", async () => {
    mocks.get.mockReturnValue(settings({ sendEnabled: false }));
    mocks.post.mockReturnValue(ok({ data: { url: AUTHORIZATION } }));
    const { user } = renderCard();
    await heading();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByText(/Invitations, optional/)).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Connect Google Calendar" }),
    );
    expect(mocks.post).toHaveBeenCalledWith("/calendar", { send: false });
  });

  it("refuses to open an address that isn't Google's authorization page", async () => {
    mocks.get.mockReturnValue(settings({}));
    mocks.post.mockReturnValue(
      ok({
        data: {
          url: "https://accounts.google.com.evil.test/o/oauth2/v2/auth?x=1",
        },
      }),
    );
    const { user } = renderCard();
    await heading();
    await user.click(
      screen.getByRole("button", { name: "Connect Google Calendar" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "SignLoop didn't open the sign-in page because its address wasn't Google's. Nothing was connected.",
    );
    expect(assign).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Connect Google Calendar" }),
    ).toBeEnabled();
  });

  it("shows the route's reason when a connection can't start", async () => {
    mocks.get.mockReturnValue(settings({}));
    mocks.post.mockImplementation(() =>
      refused(409, "A calendar is already connected."),
    );
    const { user } = renderCard();
    await heading();
    await user.click(
      screen.getByRole("button", { name: "Connect Google Calendar" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A calendar is already connected.",
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it("shows the one connected account and its permissions, with no second Connect", async () => {
    mocks.get.mockReturnValue(
      settings({ sendEnabled: true, account: { ...ACCOUNT, send: true } }),
    );
    renderCard();
    await heading();
    const details = screen.getByText("Google account").closest("dl")!;
    expect(within(details).getByText(ACCOUNT.email)).toBeInTheDocument();
    expect(within(details).getByText("Primary calendar")).toBeInTheDocument();
    expect(
      within(details).getByText(
        "Availability (read-only) and sending invitations you approve",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Each invitation waits for your approval in its task before SignLoop sends it.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Connect Google Calendar" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/token|secret/i)).not.toBeInTheDocument();
  });

  it("disconnects after confirmation, says Google revoked access, refreshes usage and keeps focus", async () => {
    mocks.get.mockReturnValue(settings({ account: ACCOUNT }));
    mocks.delete.mockReturnValue(ok({ data: { revoked: true } }));
    const { user, client } = renderCard();
    await heading();
    expect(
      screen.getByText(
        "Tasks can check your availability. They can't send invitations.",
      ),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Disconnect Google Calendar" }),
    );
    const dialog = screen.getByRole("alertdialog", {
      name: "Disconnect Google Calendar?",
    });
    expect(dialog).toHaveTextContent(
      "Invitations already sent stay on your calendar and with their guests. Disconnecting doesn't cancel them.",
    );
    expect(dialog).toHaveTextContent(
      "remove SignLoop from your Google Account's third-party connections yourself",
    );
    expect(mocks.delete).not.toHaveBeenCalled();
    mocks.get.mockReturnValue(settings({ account: null }));

    await user.click(
      within(dialog).getByRole("button", { name: "Disconnect" }),
    );
    expect(mocks.delete).toHaveBeenCalledWith("/calendar", {
      data: { id: ACCOUNT.id },
    });
    // The open dialog hides the page from assistive technology, so look once it has closed.
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Google Calendar disconnected. Google confirmed that SignLoop's access is revoked.",
      ),
    );
    expect(screen.getByRole("status")).toHaveFocus();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(mocks.syncUsage).toHaveBeenCalledWith(client);
    // With the pilot on, the card offers a fresh connection.
    expect(
      screen.getByRole("button", { name: "Connect Google Calendar" }),
    ).toBeInTheDocument();
  });

  it("points to Google's own page when Google doesn't confirm the revocation", async () => {
    mocks.get.mockReturnValue(settings({ account: ACCOUNT }));
    mocks.delete.mockReturnValue(ok({ data: { revoked: false } }));
    const { user } = renderCard();
    await heading();
    await user.click(
      screen.getByRole("button", { name: "Disconnect Google Calendar" }),
    );
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Disconnect",
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Google Calendar disconnected from SignLoop, but Google didn't confirm that SignLoop's access is revoked.",
      ),
    );
    expect(screen.getByRole("status")).toHaveFocus();
    expect(
      within(screen.getByRole("status")).getByRole("link", {
        name: "Google Account's third-party connections",
      }),
    ).toHaveAttribute("href", GOOGLE_CONNECTIONS_URL);
  });

  it("lets the owner disconnect while the pilot is off", async () => {
    mocks.get.mockReturnValue(
      settings({ enabled: false, account: { ...ACCOUNT, send: true } }),
    );
    mocks.delete.mockReturnValue(ok({ data: { revoked: true } }));
    const { user } = renderCard();
    await heading();
    expect(
      screen.getByText(
        "The calendar pilot is off right now, so tasks don't use this connection. You can still disconnect it.",
      ),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Disconnect Google Calendar" }),
    );
    mocks.get.mockReturnValue(settings({ enabled: false, account: null }));
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Disconnect",
      }),
    );
    // The card stays to report the result, with nothing new to connect.
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Google Calendar disconnected.",
      ),
    );
    expect(
      screen.queryByRole("button", { name: /Connect Google Calendar/ }),
    ).not.toBeInTheDocument();
  });

  it("keeps the dialog open with the reason when disconnecting fails", async () => {
    mocks.get.mockReturnValue(settings({ account: ACCOUNT }));
    mocks.delete.mockImplementation(() => refused(503, "Try again in a minute."));
    const { user } = renderCard();
    await heading();
    await user.click(
      screen.getByRole("button", { name: "Disconnect Google Calendar" }),
    );
    const dialog = screen.getByRole("alertdialog");
    await user.click(
      within(dialog).getByRole("button", { name: "Disconnect" }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Try again in a minute.",
    );
    expect(screen.getByRole("status", { hidden: true })).toBeEmptyDOMElement();
    expect(mocks.syncUsage).not.toHaveBeenCalled();
  });

  it("confirms a connection from the server's answer, not the address, and clears the address", async () => {
    mocks.get.mockReturnValue(settings({ account: ACCOUNT }));
    renderCard("?calendar=connected");
    await heading();
    await answered(`Google Calendar is connected as ${ACCOUNT.email}.`);
    await waitFor(() => expect(window.location.search).toBe(""));
    expect(window.location.pathname).toBe("/settings");
  });

  it("has the empty status region in place while settings load, then fills it", async () => {
    let answer!: (value: unknown) => void;
    mocks.get.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderCard("?calendar=connected");
    await heading();
    // A live region inserted together with its text is often not announced.
    const region = screen.getByRole("status");
    expect(region).toBeEmptyDOMElement();
    answer({
      data: { data: { enabled: true, sendEnabled: false, account: ACCOUNT } },
    });
    await waitFor(() =>
      expect(region).toHaveTextContent(
        `Google Calendar is connected as ${ACCOUNT.email}.`,
      ),
    );
    expect(screen.getByRole("status")).toBe(region);
  });

  it("says when the Google account is connected to another SignLoop account", async () => {
    mocks.get.mockReturnValue(settings({ account: null }));
    renderCard("?calendar=in-use");
    await heading();
    await answered(
      "That Google account is already connected to another SignLoop account. Disconnect it there first.",
    );
    expect(
      screen.getByRole("button", { name: "Connect Google Calendar" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toBe(""));
  });

  it("doesn't claim a connection the server doesn't show", async () => {
    mocks.get.mockReturnValue(settings({ account: null }));
    renderCard("?calendar=connected");
    await heading();
    await answered(
      "SignLoop couldn't confirm a calendar connection. You can try again below.",
    );
  });

  it("reports an unfinished connection with a fixed message", async () => {
    mocks.get.mockReturnValue(settings({ account: null }));
    renderCard("?calendar=failed&error=%3Cb%3Einjected%3C%2Fb%3E");
    await heading();
    await answered(
      "The Google Calendar connection didn't finish. You can try again below.",
    );
    expect(screen.queryByText(/injected/)).not.toBeInTheDocument();
    // Only the card's own value leaves the address.
    await waitFor(() =>
      expect(window.location.search).toBe("?error=%3Cb%3Einjected%3C%2Fb%3E"),
    );
  });

  it("ignores any other callback value", async () => {
    mocks.get.mockReturnValue(settings({ enabled: false }));
    const { container } = renderCard("?calendar=%3Cscript%3E");
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it("answers a return from Google quietly when settings can't load", async () => {
    mocks.get.mockImplementation(() => refused(500));
    renderCard("?calendar=connected");
    await heading();
    await answered("SignLoop couldn't confirm a calendar connection.");
    expect(
      screen.getByText(
        "Calendar settings couldn't be loaded. Reload the page to check the connection.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
