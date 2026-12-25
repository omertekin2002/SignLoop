import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ContractDetails from "@/app/contracts/[id]/page";

const EARLIER_ID = "11111111-2222-4333-8444-555555555555";
const CURRENT_ID = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const LATER_ID = "22222222-3333-4444-8555-666666666666";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  delete: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ loading: false, user: { id: "user-1" } }),
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: CURRENT_ID }),
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  apiClient: { get: mocks.get, delete: mocks.delete },
}));
vi.mock("@/lib/usage-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/usage-client")>()),
  useUsage: () => ({ data: null }),
}));
vi.mock("@/components/contract-chats", () => ({
  ContractChats: () => null,
  contractChatsQueryOptions: (contractId: string) => ({
    queryKey: ["chat-threads", "contract", contractId],
    queryFn: async () => ({ data: [], total: 0 }),
    initialPageParam: 0,
    getNextPageParam: () => undefined,
  }),
}));
vi.mock("@/components/contract-notes", () => ({
  ContractNotes: () => null,
  contractNotesQueryOptions: (contractId: string) => ({
    queryKey: ["contract-notes", contractId],
    queryFn: async () => ({
      openQuestions: "",
      negotiationTargets: "",
      reviewNotes: "",
      updatedAt: null,
    }),
  }),
}));
vi.mock("@/components/upload-dialog", () => ({
  UploadDialog: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ContractDetails deletion cache invalidation", () => {
  it("invalidates linked contract details in both directions without refetching the deleted contract", async () => {
    const user = userEvent.setup({ delay: null });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    client.setQueryData(["contract", EARLIER_ID], {
      title: "Lease v1",
      revisedBy: [{ id: CURRENT_ID, title: "Lease v2" }],
    });
    client.setQueryData(["contract", LATER_ID], {
      title: "Lease v3",
      revisionOf: { id: CURRENT_ID, title: "Lease v2" },
    });

    mocks.get.mockResolvedValue({
      data: {
        title: "Lease v2",
        status: "UPLOADED",
        createdAt: "2026-11-02T00:00:00.000Z",
        analyses: [],
        revisionOf: { id: EARLIER_ID, title: "Lease v1" },
        revisedBy: [{ id: LATER_ID, title: "Lease v3" }],
      },
    });
    mocks.delete.mockResolvedValue({ data: { deleted: true } });

    render(
      <QueryClientProvider client={client}>
        <ContractDetails />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: "Lease v2" })).toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledTimes(1);

    // Delete sits in the header's More actions menu, out of the main row.
    expect(screen.queryByRole("button", { name: "Delete Contract" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete Contract" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Delete",
      }),
    );

    await waitFor(() => {
      expect(mocks.delete).toHaveBeenCalledExactlyOnceWith(`/contracts/${CURRENT_ID}`);
      expect(mocks.push).toHaveBeenCalledWith("/dashboard");
      expect(client.getQueryState(["contract", EARLIER_ID])?.isInvalidated).toBe(true);
      expect(client.getQueryState(["contract", LATER_ID])?.isInvalidated).toBe(true);
    });
    expect(client.getQueryData(["contract", CURRENT_ID])).toBeUndefined();
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Contract not found")).not.toBeInTheDocument();
  });
});
