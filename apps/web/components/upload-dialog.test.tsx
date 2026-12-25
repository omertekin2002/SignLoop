import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  queryOptions,
} from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EARLIER_DRAFT_GONE, UploadDialog } from "@/components/upload-dialog";
import { EarlierDraftNotFoundError } from "@/lib/errors";
import type { UploadConfig } from "@/lib/upload-client";

const mocks = vi.hoisted(() => ({
  uploadContract: vi.fn(),
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

const uploadConfig: UploadConfig = {
  directUpload: null,
  maxFileSizeBytes: 10 * 1024 * 1024,
};

vi.mock("@/lib/upload-contract", () => ({ uploadContract: mocks.uploadContract }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
// Serve GET /api/uploads from memory; formatUploadLimit and the rest stay real.
vi.mock("@/lib/upload-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/upload-client")>()),
  uploadConfigOptions: () =>
    queryOptions({
      queryKey: ["upload-config"],
      staleTime: Infinity,
      queryFn: async () => uploadConfig,
    }),
}));

const PROMPT = "Drag and drop or click to select file";

function makeFile(name: string, size: number, type = "application/pdf") {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

function filesTransfer(files: File[]) {
  return { dataTransfer: { types: ["Files"], files, dropEffect: "none" } };
}

async function openDialog() {
  const user = userEvent.setup({ delay: null, applyAccept: false });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <UploadDialog>
        <button type="button">Open upload</button>
      </UploadDialog>
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Open upload" }));
  const dialog = await screen.findByRole("dialog", { name: "Upload Contract" });
  // Selection checks the size limit only once the config has loaded.
  await screen.findByText(/up to 10 MB/);
  return {
    user,
    queryClient,
    dialog,
    fileInput: screen.getByLabelText("Contract File"),
    nameInput: screen.getByLabelText("Contract Name"),
    uploadButton: screen.getByRole("button", { name: "Upload Contract" }),
  };
}

describe("UploadDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the upload limit from the upload config", async () => {
    await openDialog();
    expect(
      screen.getByText("PDF, DOC, DOCX, TXT, Markdown, or images up to 10 MB"),
    ).toBeInTheDocument();
    expect(screen.getByText(PROMPT)).toBeInTheDocument();
  });

  it("selects a file picked through the input and prefills the contract name", async () => {
    const { user, fileInput, nameInput } = await openDialog();
    await user.upload(fileInput, makeFile("Office Lease.v2.pdf", 2048));

    expect(screen.getByText("Office Lease.v2.pdf")).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "Change selected file: Office Lease.v2.pdf 2.0 KB",
      }),
    ).toBeEnabled();
    expect(screen.getByText("2.0 KB")).toBeInTheDocument();
    expect(screen.queryByText(PROMPT)).not.toBeInTheDocument();
    expect(nameInput).toHaveValue("Office Lease.v2");
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("selects a Markdown file", async () => {
    const { user, fileInput, nameInput } = await openDialog();
    await user.upload(fileInput, makeFile("Services Agreement.md", 2048, "text/markdown"));

    expect(screen.getByText("Services Agreement.md")).toBeInTheDocument();
    expect(nameInput).toHaveValue("Services Agreement");
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("rejects an unsupported file type and keeps the previous selection", async () => {
    const { user, fileInput, nameInput } = await openDialog();
    await user.upload(fileInput, makeFile("lease.pdf", 2048));
    await user.upload(fileInput, makeFile("payload.exe", 2048, "application/octet-stream"));

    expect(mocks.toast.error).toHaveBeenCalledWith(
      "Unsupported file type. Choose a PDF, DOC, DOCX, TXT, Markdown, or supported image file.",
    );
    expect(screen.getByText("lease.pdf")).toBeInTheDocument();
    expect(screen.queryByText("payload.exe")).not.toBeInTheDocument();
    expect(nameInput).toHaveValue("lease");
  });

  it("rejects a file over the size limit and keeps the previous selection", async () => {
    const { user, fileInput, nameInput } = await openDialog();
    await user.upload(fileInput, makeFile("lease.pdf", 2048));
    await user.upload(fileInput, makeFile("huge.pdf", uploadConfig.maxFileSizeBytes + 1));

    expect(mocks.toast.error).toHaveBeenCalledWith(
      "File too large. Maximum size is 10 MB.",
    );
    expect(screen.getByText("lease.pdf")).toBeInTheDocument();
    expect(screen.queryByText("huge.pdf")).not.toBeInTheDocument();
    expect(nameInput).toHaveValue("lease");
  });

  it("accepts a file exactly at the size limit", async () => {
    const { user, fileInput } = await openDialog();
    await user.upload(fileInput, makeFile("max.pdf", uploadConfig.maxFileSizeBytes));

    expect(screen.getByText("max.pdf")).toBeInTheDocument();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("rejects a multi-file drop and keeps the previous selection", async () => {
    const { user, dialog, fileInput, nameInput } = await openDialog();
    await user.upload(fileInput, makeFile("lease.pdf", 2048));
    fireEvent.drop(
      dialog,
      filesTransfer([makeFile("a.pdf", 10), makeFile("b.pdf", 10)]),
    );

    expect(mocks.toast.error).toHaveBeenCalledWith(
      "Please select one contract file at a time.",
    );
    expect(screen.getByText("lease.pdf")).toBeInTheDocument();
    expect(screen.queryByText("a.pdf")).not.toBeInTheDocument();
    expect(nameInput).toHaveValue("lease");
  });

  it("shows the drop prompt while dragging and selects a dropped file", async () => {
    const { dialog, nameInput } = await openDialog();

    fireEvent.dragEnter(dialog, filesTransfer([]));
    expect(screen.getByText("Drop file here")).toBeInTheDocument();
    fireEvent.dragLeave(dialog, filesTransfer([]));
    expect(screen.queryByText("Drop file here")).not.toBeInTheDocument();
    expect(screen.getByText(PROMPT)).toBeInTheDocument();

    fireEvent.dragEnter(dialog, filesTransfer([]));
    fireEvent.drop(dialog, filesTransfer([makeFile("Supplier NDA.docx", 512)]));
    expect(screen.queryByText("Drop file here")).not.toBeInTheDocument();
    expect(screen.getByText("Supplier NDA.docx")).toBeInTheDocument();
    expect(screen.getByText("512 B")).toBeInTheDocument();
    expect(nameInput).toHaveValue("Supplier NDA");
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("disables upload without a file or with a blank name", async () => {
    const { user, fileInput, nameInput, uploadButton } = await openDialog();
    expect(uploadButton).toBeDisabled();

    await user.type(nameInput, "Office lease");
    expect(uploadButton).toBeDisabled();

    await user.upload(fileInput, makeFile("lease.pdf", 2048));
    expect(uploadButton).toBeEnabled();

    await user.clear(nameInput);
    expect(uploadButton).toBeDisabled();
    await user.type(nameInput, "   ");
    expect(uploadButton).toBeDisabled();
    await user.click(uploadButton);
    expect(mocks.uploadContract).not.toHaveBeenCalled();
  });

  it("uploads the file with the entered name and config, then closes and resets", async () => {
    mocks.uploadContract.mockResolvedValue({ success: true });
    const { user, fileInput, nameInput, uploadButton } = await openDialog();
    const file = makeFile("lease.pdf", 2048);
    await user.upload(fileInput, file);
    await user.clear(nameInput);
    // The dialog passes the name as entered; uploadContract trims it before creating the contract.
    await user.type(nameInput, "  Office lease  ");
    await user.click(uploadButton);

    await waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledWith(
        "Contract uploaded successfully",
      ),
    );
    expect(mocks.uploadContract).toHaveBeenCalledTimes(1);
    expect(mocks.uploadContract).toHaveBeenCalledWith(
      expect.objectContaining({
        file,
        title: "  Office lease  ",
        config: uploadConfig,
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "Open upload" }));
    await screen.findByRole("dialog", { name: "Upload Contract" });
    expect(screen.getByLabelText("Contract Name")).toHaveValue("");
    expect(screen.queryByText("lease.pdf")).not.toBeInTheDocument();
    expect(screen.getByText(PROMPT)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload Contract" })).toBeDisabled();
  });

  it("reads the contracts list again when it was still loading as the upload finished", async () => {
    mocks.uploadContract.mockResolvedValue({ success: true });
    const { user, queryClient, fileInput, uploadButton } = await openDialog();
    // The list's first request is sent before the upload and answered after it, without the new contract.
    let answerEarlierList!: (titles: string[]) => void;
    const listContracts = vi
      .fn<() => Promise<string[]>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerEarlierList = resolve;
          }),
      )
      .mockResolvedValue(["Office lease"]);
    const list = new QueryObserver(queryClient, {
      queryKey: ["contracts"],
      queryFn: listContracts,
      staleTime: 60_000,
    });
    const unsubscribe = list.subscribe(() => {});
    try {
      await waitFor(() => expect(listContracts).toHaveBeenCalledOnce());

      await user.upload(fileInput, makeFile("lease.pdf", 2048));
      await user.click(uploadButton);
      await waitFor(() => expect(mocks.toast.success).toHaveBeenCalled());
      answerEarlierList([]);

      await waitFor(() =>
        expect(list.getCurrentResult().data).toEqual(["Office lease"]),
      );
      expect(listContracts).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("shows the API error message when the upload fails", async () => {
    mocks.uploadContract.mockRejectedValue(
      Object.assign(new Error("Request failed with status code 413"), {
        response: { data: { error: "Contract quota reached." } },
      }),
    );
    const { user, fileInput, uploadButton } = await openDialog();
    await user.upload(fileInput, makeFile("lease.pdf", 2048));
    await user.click(uploadButton);

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith("Contract quota reached."),
    );
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Upload Contract" })).toBeInTheDocument();
    expect(screen.getByText("lease.pdf")).toBeInTheDocument();
  });

});

describe("UploadDialog revision mode", () => {
  const EARLIER = { id: "11111111-2222-4333-8444-555555555555", title: "Office lease" };
  const PROJECT_ID = "99999999-8888-4777-8666-555555555555";

  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function openRevisionDialog(projectId: string | null = PROJECT_ID) {
    const user = userEvent.setup({ delay: null, applyAccept: false });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const onUploaded = vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <UploadDialog revisionOf={EARLIER} projectId={projectId} onUploaded={onUploaded}>
          <button type="button">Upload revised draft</button>
        </UploadDialog>
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Upload revised draft" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Upload revised draft of Office lease",
    });
    await screen.findByText(/up to 10 MB/);
    return {
      user,
      queryClient,
      dialog,
      onUploaded,
      fileInput: screen.getByLabelText("Contract File"),
      nameInput: screen.getByLabelText("Contract Name"),
      uploadButton: screen.getByRole("button", { name: "Upload Contract" }),
    };
  }

  it("names the earlier draft and defaults the name to its revised title, kept on file choice", async () => {
    const { user, fileInput, nameInput } = await openRevisionDialog();
    expect(nameInput).toHaveValue("Office lease (revised)");
    await user.upload(fileInput, makeFile("lease-v2.pdf", 2048));
    expect(nameInput).toHaveValue("Office lease (revised)");
  });

  it("sends the earlier draft and its project, then opens the new contract and refreshes the earlier one", async () => {
    mocks.uploadContract.mockResolvedValue({ success: true, contractId: "new-contract" });
    const { user, queryClient, fileInput, nameInput, uploadButton, onUploaded } =
      await openRevisionDialog();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const file = makeFile("lease-v2.pdf", 2048);
    await user.upload(fileInput, file);
    await user.clear(nameInput);
    await user.type(nameInput, "Office lease v2");
    await user.click(uploadButton);

    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith("new-contract"));
    expect(mocks.uploadContract).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        file,
        title: "Office lease v2",
        projectId: PROJECT_ID,
        revisionOf: EARLIER.id,
        config: uploadConfig,
      }),
    );
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["contract", EARLIER.id] }),
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["contracts"] });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("sends no project when the earlier draft has none", async () => {
    mocks.uploadContract.mockResolvedValue({ success: true, contractId: "new-contract" });
    const { user, fileInput, uploadButton, onUploaded } = await openRevisionDialog(null);
    await user.upload(fileInput, makeFile("lease-v2.pdf", 2048));
    await user.click(uploadButton);

    await waitFor(() => expect(onUploaded).toHaveBeenCalled());
    const [input] = mocks.uploadContract.mock.calls[0]!;
    expect(input).not.toHaveProperty("projectId");
    expect(input).toMatchObject({ revisionOf: EARLIER.id });
  });

  it("says the earlier draft is gone and stays open when it was deleted meanwhile", async () => {
    mocks.uploadContract.mockRejectedValue(new EarlierDraftNotFoundError());
    const { user, fileInput, uploadButton, onUploaded } = await openRevisionDialog();
    await user.upload(fileInput, makeFile("lease-v2.pdf", 2048));
    await user.click(uploadButton);

    expect(await screen.findByRole("alert")).toHaveTextContent(EARLIER_DRAFT_GONE);
    expect(onUploaded).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "Upload revised draft of Office lease" }),
    ).toBeInTheDocument();
  });

  it("leaves the dashboard dialog without a project or earlier draft", async () => {
    mocks.uploadContract.mockResolvedValue({ success: true });
    const { user, fileInput, uploadButton } = await openDialog();
    await user.upload(fileInput, makeFile("lease.pdf", 2048));
    await user.click(uploadButton);

    await waitFor(() => expect(mocks.uploadContract).toHaveBeenCalledOnce());
    const [input] = mocks.uploadContract.mock.calls[0]!;
    expect(input).not.toHaveProperty("projectId");
    expect(input).not.toHaveProperty("revisionOf");
  });
});
