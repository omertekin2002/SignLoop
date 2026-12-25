import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ChatMarkdownBlocks from "@/components/chat-markdown";
import {
  ChatDisplaysContext,
  ChatPythonCell,
  collectDisplays,
  TurnDisplays,
} from "@/components/chat-python-cell";
import { foldCells, parseTurnCells, previewCsv, type TurnCell } from "@/lib/chat-cells";

const THREAD = "/api/chat/threads/0b0a0908-0706-4504-8302-010000000000";
const cell = (change: Partial<TurnCell> = {}): TurnCell => ({
  id: "one", callId: "call", cell: 3, url: `${THREAD}/cells/one`, status: "ok", label: "Reading invoices",
  elapsedMs: 1_400, lines: 18, displays: [], files: [], ...change,
});
const chart = { kind: "image", id: "fig:3-1", url: `${THREAD}/workspace/a`, width: 40, height: 20, alt: "Chart 1 of Python cell 3." } as const;
const table = { kind: "table", id: "tbl:3-1", rows: 1, columns: 2, totalRows: 312, truncated: true, dataUrl: `${THREAD}/workspace/b` } as const;
const detail = {
  id: "one", cell: 3, code: "<b>print</b>(1)", status: "ok", stdout: "<img src=x onerror=alert(1)>\n", stderr: "", result: "7", error: null,
  tables: [{ id: "tbl:3-1", columns: ["month", "total"], rows: [["Jan", "10"]] }],
};
const show = (children: ReactNode, cells: TurnCell[] = []) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatDisplaysContext.Provider value={collectDisplays(cells)}>{children}</ChatDisplaysContext.Provider>
    </QueryClientProvider>,
  );
const fetched = vi.fn(async (url: string) =>
  url.includes("/cells/") ? Response.json({ data: detail }) : new Response('month,total\nJan,"1,000"\nFeb,30\n'),
);
beforeEach(() => vi.stubGlobal("fetch", fetched));
afterEach(() => {
  fetched.mockClear();
  vi.unstubAllGlobals();
});

it("names a cell, and loads its code and output only when they are opened, as plain text", async () => {
  show(<ChatPythonCell cell={cell({ files: [{ path: "a.csv", change: "created", saved: false }] })} live={false} />);
  const region = screen.getByRole("region", { name: /Python cell 3: .*Reading invoices/ });
  expect(within(region).getByText("Ran in 1.4 s · 18 lines")).toBeVisible();
  expect(within(region).getByText("Created a.csv (not saved)")).toBeVisible();
  expect(fetched).not.toHaveBeenCalled();
  const toggle = screen.getByRole("button", { name: "Show code of Python cell 3" });
  toggle.focus();
  await userEvent.setup({ delay: null }).keyboard("{Enter}");
  expect(await screen.findByRole("region", { name: "Code of Python cell 3" })).toHaveTextContent("<b>print</b>(1)");
  expect(screen.getByRole("region", { name: "Output of Python cell 3" })).toHaveTextContent("<img src=x onerror=alert(1)> 7");
  expect(document.querySelector("img, b")).toBeNull();
  expect(screen.getByRole("button", { name: "Hide code of Python cell 3" })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("button", { name: "Copy code" })).toBeVisible();
});

it("stops a running cell once a press, and only where that is possible", async () => {
  const stop = vi.fn();
  const running = cell({ status: "running" });
  const { rerender } = render(<QueryClientProvider client={new QueryClient()}><ChatPythonCell cell={running} live stop={stop} /></QueryClientProvider>);
  const button = screen.getByRole("button", { name: "Stop cell 3" });
  await userEvent.setup({ delay: null }).click(button);
  expect(button).toBeDisabled();
  await userEvent.setup({ delay: null }).click(button);
  expect(stop).toHaveBeenCalledTimes(1);
  rerender(<QueryClientProvider client={new QueryClient()}><ChatPythonCell cell={cell()} live stop={stop} /></QueryClientProvider>);
  expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull();
});

it("shows what a running cell has printed, then how it ended", () => {
  const start = { type: "cell", phase: "start", cell: { id: "one", callId: "call", cell: 3, url: `${THREAD}/cells/one` } } as const;
  const more = { type: "cell", phase: "output", id: "one", stream: "stdout", text: "line 1\n" } as const;
  const running = foldCells(foldCells(foldCells(undefined, start), more), more);
  const { rerender } = show(<ChatPythonCell cell={running[0]!} live />);
  expect(screen.getByRole("region", { name: "Output of Python cell 3 so far" })).toHaveTextContent("line 1 line 1");
  const [ended] = foldCells(running, {
    type: "cell", phase: "end", id: "one",
    end: { status: "restarted", elapsedMs: 10, lines: 2, error: "The code used more memory than the workspace has, so Python was restarted.", restarted: true, displays: [], files: [] },
  });
  expect(ended).not.toHaveProperty("output");
  rerender(
    <QueryClientProvider client={new QueryClient()}>
      <ChatPythonCell cell={ended!} live />
    </QueryClientProvider>,
  );
  expect(screen.getByText("Python restarted. Variables were cleared. Saved files are kept.")).toBeVisible();
  expect(screen.queryByRole("region", { name: /so far/ })).toBeNull();
});

it("offers a chart's data only when there is some, and reads it on request", async () => {
  const plain = cell({ displays: [chart] });
  const { unmount } = show(<TurnDisplays cells={[plain]} answer="" />);
  expect(screen.getByRole("img", { name: chart.alt })).toHaveAttribute("src", chart.url);
  expect(screen.queryByRole("button", { name: "Show data" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Download CSV" })).toBeNull();
  unmount();
  show(<TurnDisplays cells={[cell({ displays: [{ ...chart, dataUrl: `${THREAD}/workspace/c` }] })]} answer="" />);
  await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Show data" }));
  expect(await screen.findByRole("cell", { name: "1,000" })).toBeVisible();
  expect(screen.getByRole("columnheader", { name: "month" })).toHaveAttribute("scope", "col");
});

it("shows a table preview with its limits, and its whole size when that is known", async () => {
  show(<TurnDisplays cells={[cell({ displays: [table] })]} answer="" />);
  const shown = await screen.findByRole("table", { name: /First 1 row of 312\. A preview has at most 50 rows, 30 columns/ });
  expect(within(shown).getByRole("cell", { name: "Jan" })).toBeVisible();
  expect(screen.getByRole("link", { name: "Download CSV" })).toHaveAttribute("href", table.dataUrl);
});

it("draws this chat's charts in an answer once, and an unknown id as words", async () => {
  const cells = [cell({ displays: [chart] })];
  const answer = "See ![Totals by month](fig:3-1) and ![Other](fig:9-9), or [the table](tbl:9-9). ![Far](https://a.test/x.png) [Link](https://a.test)";
  show(
    <>
      <ChatMarkdownBlocks markdown={answer} />
      <TurnDisplays cells={cells} answer={answer} />
    </>,
    cells,
  );
  await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(1));
  expect(screen.getByRole("img")).toHaveAccessibleName("Totals by month. Chart 1 of Python cell 3.");
  expect(screen.getByText("Other")).toBeVisible();
  expect(screen.queryByRole("link", { name: "the table" })).toBeNull();
  expect(screen.getByRole("link", { name: "Link" })).toHaveAttribute("href", "https://a.test");
});

it("takes saved cells only from this site, and reads quoted CSV", () => {
  expect(parseTurnCells([cell(), { ...cell(), url: "https://evil.test/x" }, { id: 1 }, null])).toHaveLength(1);
  expect(previewCsv('a,"b ""c"""\r\n1,"x\ny"\n2,3', 1)).toEqual({ columns: ["a", 'b "c"'], rows: [["1", "x\ny"]], total: 2, widest: 2 });
});
