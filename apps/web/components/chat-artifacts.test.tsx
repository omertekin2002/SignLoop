import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTurnServer, ids, json, liveTurn, message, openStream, settled, type TurnServer } from "./chat-turn-test-server";

vi.mock("@workos-inc/authkit-nextjs/components", () => ({ useAuth: () => ({ loading: false, user: { id: "user-1" } }) }));
vi.mock("@/lib/privacy-consent", () => ({ PRIVACY_CONSENT_EVENT: "x", hasPrivacyConsent: () => true }));
vi.mock("@/lib/usage-client", async (original) => ({
  ...(await original<typeof import("@/lib/usage-client")>()),
  useUsage: () => ({
    data: {
      account: { limit: 30, used: 1, remaining: 29, resetAt: "2099-01-01T00:00:00Z", concurrency: { limit: 4, inUse: 0 } },
      service: "ok", shared: [], turns: { files: true, python: "auto" },
    },
  }),
  syncUsage: vi.fn(),
}));
vi.mock("@/lib/use-workspace-list", () => ({ refreshWorkspaceList: vi.fn().mockResolvedValue(undefined) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));
vi.mock("next/link", () => ({ default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a> }));

import { ChatPanel } from "@/components/chat-panel";

const V1 = "a1e3e947-f71f-4ecd-a901-adbf24edbb8a";
const V2 = "a2e3e947-f71f-4ecd-a901-adbf24edbb8a";
const PAGE = "a3e3e947-f71f-4ecd-a901-adbf24edbb8a";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const at = "2026-12-24T10:00:00.000Z";
const file = (id: string, change: object = {}) => ({
  id, name: "pricing.xlsx", mediaType: XLSX, size: 18_000, version: 1, check: "checked" as const,
  url: `/api/chat/threads/${ids.thread}/files/${id}`, ...change,
});
const v1 = file(V1);
const v2 = file(V2, { version: 2, basedOn: 1 });
const page = file(PAGE, { name: "site.html", mediaType: "text/html", check: "untrusted" });
let server: TurnServer;
let wide = false;

beforeEach(() => {
  wide = false;
  server = createTurnServer();
  server.versions = [v2, v1].map((item) => ({ ...item, fileId: V1, createdAt: at }));
  server.previews[V2] = {
    kind: "grid",
    sheets: [
      { name: "Prices", columns: 2, rows: [["Tool", "Price"], [{ text: "Total", bold: true }, { text: "10", bold: true, formula: "=SUM(B1:B1)" }]], truncated: true },
      { name: "Notes", columns: 1, rows: [["<img src=x onerror=alert(1)>"]], hidden: true },
    ],
  };
  vi.stubGlobal("fetch", server.fetch);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: wide && query.includes("1280"), addEventListener() {}, removeEventListener() {} }));
  Element.prototype.scrollTo = () => {};
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function open(change: object = {}, extra: object = {}) {
  server.chat({
    messages: [
      message("q", 1, "user", "Make it", { turnId: ids.turn }),
      settled("Here it is.", change, { files: [v2, page], ...extra }),
    ],
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><ChatPanel active selectedThreadId={ids.thread} onThreadSelected={() => {}} /></QueryClientProvider>);
}
const files = () => screen.findByRole("list", { name: "Files of this reply" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const more = async (item: string) => {
  await userEvent.setup({ delay: null }).click(button("More for pricing.xlsx v2"));
  await userEvent.setup({ delay: null }).click(await screen.findByRole("menuitem", { name: item }));
};
const box = () => screen.getByRole("textbox", { name: "Chat message" });

it("shows each file with its kind, version and state, and warns of one that can hold code", async () => {
  open({ checks: { files: 1, figures: ["1,234.50"], moreFigures: 2, review: "not_run" } });
  const [sheet, site] = within(await files()).getAllByRole("listitem");
  expect(sheet).toHaveTextContent("Spreadsheet · 18 KB · v2 · changed from v1");
  expect(within(sheet!).getByText("Checked")).toBeVisible();
  expect(within(sheet!).getByRole("link", { name: "Download pricing.xlsx v2" })).toHaveAttribute("href", v2.url);
  expect(within(site!).getByText("Untrusted file")).toBeVisible();
  expect(site).toHaveTextContent("Open it only if you trust");
  expect(within(site!).queryByRole("button", { name: /Preview/ })).toBeNull();
  expect(within(site!).queryByText("Checked")).toBeNull();
  const checks = screen.getByRole("region", { name: "What was checked" });
  expect(checks).toHaveTextContent("In the output: 1,234.50 and 2 more");
  expect(checks).toHaveTextContent("doesn't say their numbers are right");
  expect(checks).toHaveTextContent("No second reader checked this reply.");
});

it.each([true, false])("previews a workbook as text, by keyboard, and gives the focus back (wide: %s)", async (isWide) => {
  wide = isWide;
  open();
  await files();
  button("Preview pricing.xlsx v2").focus();
  await userEvent.setup({ delay: null }).keyboard("{Enter}");
  const panel = await screen.findByRole(isWide ? "complementary" : "dialog", { name: "pricing.xlsx v2" });
  const table = await within(panel).findByRole("table", { name: "pricing.xlsx, sheet Prices" });
  expect(within(table).getByText("Total").closest("td")).toHaveClass("font-bold");
  expect(within(table).getByText("Price").closest("td")).not.toHaveClass("font-bold");
  expect(within(table).getByText("=SUM(B1:B1)")).toBeInTheDocument();
  expect(within(panel).getByText(/Not all of this sheet is shown/)).toBeInTheDocument();
  await userEvent.setup({ delay: null }).click(within(panel).getByRole("button", { name: "Notes (hidden)" }));
  // What the file holds is text, whatever it looks like.
  expect(within(panel).getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
  expect(panel.querySelector("img")).toBeNull();
  await userEvent.setup({ delay: null }).keyboard("{Escape}");
  await waitFor(() => expect(button("Preview pricing.xlsx v2")).toHaveFocus());
  expect(screen.queryByRole("table")).toBeNull();
});

it("says why there is no preview, and tries again when asked", async () => {
  server.previews[V2] = { kind: "none", reason: "Other previews are being made." };
  open();
  await files();
  await userEvent.setup({ delay: null }).click(button("Preview pricing.xlsx v2"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Other previews are being made.");
  server.previews[V2] = { kind: "text", text: "now" };
  await userEvent.setup({ delay: null }).click(button("Try again"));
  expect(await screen.findByText("now")).toBeInTheDocument();
});

it("lists every version, and sends the one that was chosen with the message", async () => {
  open();
  await files();
  await more("Version history");
  const dialog = await screen.findByRole("dialog", { name: "Versions of pricing.xlsx" });
  expect(await within(dialog).findByText(/^Version 2/)).toBeVisible();
  expect(within(dialog).getAllByRole("link", { name: /^Download/ })).toHaveLength(2);
  await userEvent.setup({ delay: null }).click(within(dialog).getByRole("button", { name: "Edit in a follow-up: pricing.xlsx v1" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(box()).toHaveFocus());
  expect(button("Remove pricing.xlsx v1")).toBeVisible();

  // A refusal gives the version back with the text.
  server.onChat = () => json({ error: "Not now", code: "busy" }, 429);
  await userEvent.setup({ delay: null }).type(box(), "Bold the totals row{Enter}");
  await waitFor(() => expect(server.sent).toHaveLength(1));
  expect(server.sent[0]).toMatchObject({ artifactRefs: [{ id: V1, version: 1 }] });
  await waitFor(() => expect(box()).toHaveValue("Bold the totals row"));
  expect(button("Remove pricing.xlsx v1")).toBeVisible();

  server.onChat = (body, signal) => {
    const stream = openStream(signal);
    stream.send(server.accept(body));
    return stream.response;
  };
  await userEvent.setup({ delay: null }).click(button("Send message"));
  await waitFor(() => expect(server.sent).toHaveLength(2));
  expect(server.sent[1]).toMatchObject({ artifactRefs: [{ id: V1, version: 1 }] });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Remove pricing.xlsx v1" })).toBeNull());
});

it("adds a version from the attach menu, and takes it along when the message joins or follows a reply", async () => {
  open();
  await files();
  const live = server.threads[ids.thread]!;
  live.liveTurn = liveTurn({ runId: ids.next, turnId: ids.next, toolActivity: [] });
  live.activeRun = { id: ids.next, turnId: ids.next };
  server.onCommand = () => {
    live.liveTurn = { ...live.liveTurn!, steers: [{ id: "1", text: "Bold it", state: "received", refs: [v1] }] };
    return json({ ok: true, seq: 2, status: "working", added: "1" });
  };
  const add = async () => {
    await userEvent.setup({ delay: null }).click(button("Attach files"));
    await userEvent.setup({ delay: null }).click(await screen.findByRole("menuitem", { name: "Add from this chat" }));
    await userEvent.setup({ delay: null }).click(await screen.findByRole("button", { name: "Add: pricing.xlsx v1" }));
  };
  await add();
  window.dispatchEvent(new Event("visibilitychange"));
  document.dispatchEvent(new Event("visibilitychange"));
  await userEvent.setup({ delay: null }).type(box(), "Bold it");
  await userEvent.setup({ delay: null }).click(await screen.findByRole("button", { name: "Add to this reply" }));
  await waitFor(() => expect(server.commands).toHaveLength(1));
  expect(server.commands[0]!.body).toEqual({ type: "steer", text: "Bold it", artifactRefs: [{ id: V1, version: 1 }] });
  expect(await screen.findByText("About pricing.xlsx v1")).toBeVisible();
  await add();
  await userEvent.setup({ delay: null }).type(box(), "Then widen it");
  await userEvent.setup({ delay: null }).click(button("Queue"));
  await waitFor(() => expect(server.queued).toHaveLength(1));
  expect(server.queued[0]!.body).toMatchObject({ type: "queue", text: "Then widen it", artifactRefs: [{ id: V1, version: 1 }] });
});

it("keeps files without a version as plain downloads", async () => {
  open({}, { files: [{ id: V1, name: "note.txt", mediaType: "text/plain", size: 5, url: v1.url }] });
  expect(await screen.findByRole("link", { name: /note\.txt/ })).toBeVisible();
  expect(screen.queryByRole("list", { name: "Files of this reply" })).toBeNull();
});
