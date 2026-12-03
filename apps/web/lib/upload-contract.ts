import axios from "axios";
import { apiClient, type ApiErrorPayload } from "@/lib/api-client";
import { EarlierDraftNotFoundError } from "@/lib/errors";
import { isUploadResult, type OperationStage } from "@/lib/operation-progress";
import {
  assertUploadSize,
  sendUpload,
  type UploadConfig,
} from "@/lib/upload-client";

export async function uploadContract(input: {
  file: File | null;
  title: string;
  projectId?: string;
  /** The earlier draft this upload revises; the server links them at creation or creates nothing. */
  revisionOf?: string;
  config: UploadConfig;
  signal?: AbortSignal;
  onStage?: (stage: OperationStage) => void;
}) {
  if (!input.file) throw new Error("No file selected");
  // Fail fast on oversize files before the two-step network flow creates an orphan contract.
  assertUploadSize(input.file, input.config);
  input.signal?.throwIfAborted();
  input.onStage?.("creating");
  // Wait for the ID even if the UI closes: creation may have committed already,
  // and the cancellation check below needs that ID to remove the empty contract.
  let contract: { id: string };
  try {
    ({ data: contract } = await apiClient.post<{ id: string }>("/contracts", {
      title: input.title.trim(),
      projectId: input.projectId,
      ...(input.revisionOf ? { revisionOf: input.revisionOf } : {}),
    }));
  } catch (error) {
    // The earlier draft was deleted meanwhile: the server created nothing, so there is no cleanup.
    if (input.revisionOf && isEarlierDraftMissing(error)) throw new EarlierDraftNotFoundError();
    throw error;
  }
  try {
    input.signal?.throwIfAborted();
    input.onStage?.("uploading");
    const result = await sendUpload({
      path: `/contracts/${contract.id}/upload`,
      file: input.file,
      target: { contractId: contract.id },
      config: input.config,
      signal: input.signal,
      onStage: input.onStage,
      validate: isUploadResult,
    });
    return { ...result, contractId: contract.id };
  } catch (error) {
    // Cleanup must still run when the operation's signal has been canceled.
    await apiClient.delete(`/contracts/${contract.id}`).catch(() => {});
    throw error;
  }
}

/** A 404 from creation that names the earlier draft (a missing project answers "Project not found"). */
function isEarlierDraftMissing(error: unknown): boolean {
  if (!axios.isAxiosError<ApiErrorPayload>(error) || error.response?.status !== 404) return false;
  return error.response.data?.error !== "Project not found";
}
