"use client";

import { DocumentPicker } from "@/components/document-picker";
import { PageNav } from "@/components/page-nav";
import { useOperationProgress, isOperationCanceled } from "@/lib/use-operation-progress";
import { OperationStatus } from "@/components/operation-status";
import { isContextUploadResult } from "@/lib/operation-progress";

import { uploadContract } from "@/lib/upload-contract";

import { useState, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import {
  useQuery,
  useMutation,
  useQueryClient,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";
import { apiClient, getApiErrorMessage } from "@/lib/api-client";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import { formatDate, getRiskColor } from "@/lib/utils";
import {
  formatUploadLimit,
  sendUpload,
  uploadConfigOptions,
} from "@/lib/upload-client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Plus,
  FileText,
  Book,
  Scale,
  Trash2,
  Loader2,
  Play,
  ChevronRight,
  File,
} from "lucide-react";
import { toast } from "sonner";
import {
  projectDetailOptions,
  type ChatThreadDetail,
} from "@/lib/workspace-query-options";
import { useNavigationPrefetch } from "@/lib/use-navigation-prefetch";
import ProjectLoading from "./loading";

/**
 * After deleting contracts, refresh only the saved chats that may show them: a cached thread whose
 * focus or messages name one of them, one whose focus is not known yet, or one being read (the
 * dashboard's contract deletion does the same). Cancels before invalidating, as
 * `invalidateAfterWrite` does.
 */
async function invalidateChatThreadsShowing(
  client: QueryClient,
  contractIds: string[],
) {
  const ids = contractIds.map((contractId) => contractId.toLowerCase());
  const affected = new Set(
    client
      .getQueryCache()
      .findAll({ queryKey: ["chat-thread"] })
      .filter((query) => {
        // A read in flight may answer with what the deletion just changed.
        if (query.state.fetchStatus === "fetching") return true;
        const data = query.state.data as ChatThreadDetail | undefined;
        if (!data || data.focus === undefined) return true;
        const text = JSON.stringify(data).toLowerCase();
        return ids.some((contractId) => text.includes(contractId));
      }),
  );
  if (!affected.size) return;
  const predicate = (query: Query) => affected.has(query);
  await client.cancelQueries({ predicate });
  await client.invalidateQueries({ predicate });
}

const ProjectDetails = () => {
  const params = useParams<{ id: string }>();
  const id = params?.id as string;
  const router = useRouter();
  const queryClient = useQueryClient();
  const contractOperation = useOperationProgress(`project-contract:${id}`);
  const contextOperation = useOperationProgress(`project-context:${id}`);
  const navigationIntent = useNavigationPrefetch();
  const contractFileRef = useRef<HTMLInputElement>(null);
  const contextFileRef = useRef<HTMLInputElement>(null);

  const [contractsOffset, setContractsOffset] = useState(0);
  const [contextOffset, setContextOffset] = useState(0);
  const [contractName, setContractName] = useState("");
  const [selectedContractFile, setSelectedContractFile] = useState<File | null>(
    null,
  );
  const [contextTitle, setContextTitle] = useState("");
  const [contextType, setContextType] = useState<string>("other");
  const [selectedContextFile, setSelectedContextFile] = useState<File | null>(
    null,
  );
  const [docToDelete, setDocToDelete] = useState<string | null>(null);
  const [deleteProjectOpen, setDeleteProjectOpen] = useState(false);

  const {
    data: project,
    isLoading,
    isLoadingError: isError,
    error,
    refetch,
  } = useQuery({
    ...projectDetailOptions(id, contractsOffset, contextOffset),
    enabled: !!id,
  });
  const { data: uploadConfig } = useQuery({
    ...uploadConfigOptions(),
    enabled: !!id,
  });

  const deleteProjectMutation = useMutation({
    mutationFn: async () => {
      await apiClient.delete(`/projects/${id}`);
    },
    onSuccess: () => {
      toast.success("Project deleted");
      void invalidateAfterWrite(
        queryClient,
        ["contracts"],
        ["contract"],
        ["projects"],
      );
      // The project's contracts went with it. Chats are narrowed to those that may show them when
      // the page lists every one; otherwise every cached chat is refreshed.
      if (project && contractsOffset === 0 && !project.contractsHasMore) {
        void invalidateChatThreadsShowing(
          queryClient,
          project.contracts.map((contract) => contract.id),
        );
      } else {
        void invalidateAfterWrite(queryClient, ["chat-thread"]);
      }
      for (const contract of project?.contracts ?? []) {
        queryClient.removeQueries({ queryKey: ["contract", contract.id] });
        queryClient.removeQueries({ queryKey: ["analysis", contract.id] });
      }
      queryClient.removeQueries({ queryKey: ["project", id] });
      router.push("/dashboard");
    },
    onError: (error: unknown) => {
      if (isOperationCanceled(error)) return;
      toast.error(getApiErrorMessage(error, "Failed to delete project"));
    },
  });

  const deleteContextDocMutation = useMutation({
    mutationFn: async (docId: string) => {
      await apiClient.delete(`/projects/${id}/context/${docId}`);
    },
    onSuccess: () => {
      toast.success("Context document deleted");
      void invalidateAfterWrite(
        queryClient,
        ["project", id],
        ["projects"],
        ["contract"],
        ["contracts"],
      );
      setDocToDelete(null);
    },
    onError: (error: unknown) => {
      if (isOperationCanceled(error)) return;
      toast.error(
        getApiErrorMessage(error, "Failed to delete context document"),
      );
    },
  });

  const handleContractFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.[0]) {
      setSelectedContractFile(e.target.files[0]);
      setContractName(e.target.files[0].name.replace(/\.[^/.]+$/, ""));
    }
  };

  const handleContextFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.[0]) {
      setSelectedContextFile(e.target.files[0]);
      setContextTitle(e.target.files[0].name.replace(/\.[^/.]+$/, ""));
    }
  };

  const uploadContractMutation = useMutation({
    mutationFn: () =>
      contractOperation.run("creating", async (options) => uploadContract({
        file: selectedContractFile,
        title: contractName,
        projectId: id,
        config: await queryClient.fetchQuery(uploadConfigOptions()),
        ...options,
      })),
    onSuccess: (result) => {
      if (result.warning) {
        toast.warning(`Contract uploaded. ${result.warning}`);
      } else {
        toast.success("Contract uploaded successfully");
      }
      setSelectedContractFile(null);
      setContractName("");
      if (contractFileRef.current) contractFileRef.current.value = "";
      // Dashboard title searches include contracts in projects.
      void invalidateAfterWrite(
        queryClient,
        ["project", id],
        ["projects"],
        ["contracts"],
      );
    },
    onError: (error: unknown) => {
      if (isOperationCanceled(error)) return;
      toast.error(getApiErrorMessage(error, "Failed to upload contract"));
    },
  });

  const uploadContextMutation = useMutation({
    mutationFn: () => contextOperation.run("uploading", async (options) =>
      sendUpload({
        path: `/projects/${id}/context`,
        file: selectedContextFile as File,
        fields: { title: contextTitle, documentType: contextType },
        target: { projectId: id },
        config: await queryClient.fetchQuery(uploadConfigOptions()),
        ...options,
        validate: isContextUploadResult,
      }),
    ),
    onSuccess: (result) => {
      if (result.extractionFailed || result.warning) {
        toast.warning(
          result.warning ||
            "The document was uploaded, but no text could be extracted.",
        );
      } else {
        toast.success("Context document uploaded");
      }
      setSelectedContextFile(null);
      setContextTitle("");
      setContextType("other");
      if (contextFileRef.current) contextFileRef.current.value = "";
      void invalidateAfterWrite(
        queryClient,
        ["contract"],
        ["contracts"],
        ["project", id],
        ["projects"],
      );
    },
    onError: (error: unknown) => {
      if (isOperationCanceled(error)) return;
      toast.error(getApiErrorMessage(error, "Failed to upload context"));
    },
  });

  const handleUploadContract = () => {
    if (!selectedContractFile || !contractName || uploadContractMutation.isPending) return;
    if (uploadConfig && selectedContractFile.size > uploadConfig.maxFileSizeBytes) {
      toast.error(
        `File too large. Maximum size is ${formatUploadLimit(uploadConfig)}.`,
      );
      return;
    }
    uploadContractMutation.mutate();
  };

  const handleUploadContext = () => {
    if (!selectedContextFile || !contextTitle || uploadContextMutation.isPending) return;
    if (uploadConfig && selectedContextFile.size > uploadConfig.maxFileSizeBytes) {
      toast.error(
        `File too large. Maximum size is ${formatUploadLimit(uploadConfig)}.`,
      );
      return;
    }
    uploadContextMutation.mutate();
  };

  const getDocTypeIcon = (type: string) => {
    switch (type) {
      case "legal_text":
        return <Scale className="h-4 w-4 text-primary" />;
      case "prior_contract":
        return <FileText className="h-4 w-4 text-success" />;
      case "regulation":
        return <Book className="h-4 w-4 text-highlight" />;
      default:
        return <File className="h-4 w-4 text-muted-foreground" />;
    }
  };

  // The route's loading.tsx shows the same skeleton while the page itself loads.
  if (isLoading) return <ProjectLoading />;

  if (isError) {
    return (
      <div
        className="flex min-h-screen items-center justify-center bg-transparent px-4"
        role="alert"
      >
        <div className="max-w-md text-center">
          <h2 className="text-heading-2xs">Unable to load project</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {getApiErrorMessage(
              error,
              "We could not load this project right now.",
            )}
          </p>
          <Button
            className="mt-4"
            variant="outline"
            onClick={() => void refetch()}
          >
            Try again
          </Button>
        </div>
      </div>
    );
  }

  if (!project) {
    return (
      <div className="min-h-screen bg-transparent flex items-center justify-center">
        <div className="text-center">
          <h2 className="text-heading-2xs">Project not found</h2>
          <Link
            href="/dashboard"
            className="mt-3 inline-block text-highlight underline-offset-4 hover:underline"
          >
            Back to Dashboard
          </Link>
        </div>
      </div>
    );
  }

  const firstProjectContract = project.contracts[0];

  return (
    <div className="app-page">
      {/* Header */}
      <div className="app-header">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          {/* The dashboard opens on its saved chat list (or the tab left for this project). */}
          <PageNav backLinkProps={navigationIntent({ kind: "list", list: "chat" })} />
          <div className="flex flex-col items-start justify-between gap-5 sm:flex-row sm:items-center">
            <div className="min-w-0">
              <p className="app-eyebrow">Project</p>
              <h1 className="app-title mt-3">{project.title}</h1>
              {project.description && (
                <p className="app-lede mt-3 max-w-2xl">{project.description}</p>
              )}
              <div className="mt-4 flex items-center gap-3 text-sm text-muted-foreground">
                <span>
                  Created {formatDate(project.createdAt, "MMM d, yyyy")}
                </span>
                <Badge variant="secondary">{project.status}</Badge>
              </div>
            </div>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => setDeleteProjectOpen(true)}
              disabled={deleteProjectMutation.isPending}
            >
              <Trash2 className="h-4 w-4 mr-1" />
              Delete Project
            </Button>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        <div className="grid gap-6 lg:grid-cols-2">
          {/* Left: Contract Section */}
          <div>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <FileText className="h-5 w-5" />
                  Contract to Analyze
                </CardTitle>
                <CardDescription>
                  Choose the agreement you want to review.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {/* Existing Contracts */}
                {project.contracts.length > 0 && (
                  <div className="mb-4 space-y-2">
                    {project.contracts.map((contract) => (
                      <Link
                        key={contract.id}
                        href={`/contracts/${contract.id}`}
                        {...navigationIntent({ kind: "contract", id: contract.id })}
                        className="flex items-center justify-between gap-3 rounded-lg border px-3 py-3 [overflow-wrap:anywhere] transition-colors hover:border-input hover:bg-foreground/[0.03]"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <FileText className="size-5 shrink-0 text-muted-foreground" />
                          <div>
                            <p className="font-medium">{contract.title}</p>
                            <p className="text-xs text-muted-foreground">
                              {formatDate(contract.createdAt, "MMM d, yyyy")}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          {contract.status !== "ANALYZED" &&
                            Boolean(contract.analyses?.length) && (
                              <Badge variant="secondary">
                                Needs re-analysis
                              </Badge>
                            )}
                          {contract.status === "ANALYZED" &&
                            contract.analyses?.[0]?.riskBadge && (
                              <Badge
                                className={getRiskColor(
                                  contract.analyses[0].riskBadge,
                                )}
                              >
                                {contract.analyses[0].riskBadge}
                              </Badge>
                            )}
                          <ChevronRight className="h-4 w-4 text-muted-foreground" />
                        </div>
                      </Link>
                    ))}
                  </div>
                )}

                {(contractsOffset > 0 || project.contractsHasMore) && (
                  <nav
                    aria-label="Contracts pages"
                    className="mb-4 flex items-center justify-between gap-2"
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={contractsOffset === 0}
                      onClick={() =>
                        setContractsOffset(Math.max(0, contractsOffset - 50))
                      }
                    >
                      Previous
                    </Button>
                    <span className="text-xs text-muted-foreground">
                      Page {Math.floor(contractsOffset / 50) + 1}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!project.contractsHasMore}
                      onClick={() => setContractsOffset(contractsOffset + 50)}
                    >
                      Next
                    </Button>
                  </nav>
                )}
                {/* Upload New Contract */}
                <div className="space-y-3 [&:not(:first-child)]:border-t [&:not(:first-child)]:pt-5">
                  <div className="space-y-3">
                    <div>
                      <Label htmlFor="contract-name">Contract Name</Label>
                      <Input
                        id="contract-name"
                        value={contractName}
                        onChange={(e) => setContractName(e.target.value)}
                        placeholder="e.g., Vendor Agreement Q1"
                      />
                    </div>
                    <DocumentPicker
                      kind="contract"
                      file={selectedContractFile}
                      config={uploadConfig}
                      disabled={uploadContractMutation.isPending}
                      onBrowse={() => contractFileRef.current?.click()}
                    />
                    <input
                      ref={contractFileRef}
                      type="file"
                      accept=".pdf,.txt,.md,.markdown,.doc,.docx,.jpg,.jpeg,.png,.gif,.webp,.tif,.tiff"
                      className="hidden"
                      onChange={handleContractFileChange}
                    />
                    <OperationStatus stage={contractOperation.stage} />
                  <Button
                      onClick={handleUploadContract}
                      disabled={
                        !selectedContractFile ||
                        !contractName ||
                        uploadContractMutation.isPending
                      }
                      className="w-full"
                    >
                      {uploadContractMutation.isPending ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          Working…
                        </>
                      ) : (
                        <>
                          <Plus className="mr-2 h-4 w-4" />
                          Add Contract
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Right: Context Documents Section */}
          <div>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Book className="h-5 w-5" />
                  Legal Context
                </CardTitle>
                <CardDescription>
                  Add a law, a prior contract or a brief to compare against.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {/* Existing Context Docs */}
                {project.contextDocuments.length > 0 && (
                  <div className="mb-4 space-y-2">
                    {project.contextDocuments.map((doc) => (
                      <div
                        key={doc.id}
                        className="flex items-center justify-between gap-3 rounded-lg border px-3 py-3 [overflow-wrap:anywhere]"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          {getDocTypeIcon(doc.documentType)}
                          <div>
                            <p className="font-medium text-sm">{doc.title}</p>
                            <p className="text-xs text-muted-foreground">
                              {doc.documentType.replace("_", " ")}
                              {doc.wordCount
                                ? ` • ${doc.wordCount.toLocaleString()} words`
                                : null}
                            </p>
                          </div>
                        </div>
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => setDocToDelete(doc.id)}
                          aria-label={`Delete ${doc.title}`}
                          title={`Delete ${doc.title}`}
                        >
                          <Trash2 className="h-4 w-4 text-muted-foreground" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}

                {(contextOffset > 0 || project.contextHasMore) && (
                  <nav
                    aria-label="Context documents pages"
                    className="mb-4 flex items-center justify-between gap-2"
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={contextOffset === 0}
                      onClick={() =>
                        setContextOffset(Math.max(0, contextOffset - 50))
                      }
                    >
                      Previous
                    </Button>
                    <span className="text-xs text-muted-foreground">
                      Page {Math.floor(contextOffset / 50) + 1}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!project.contextHasMore}
                      onClick={() => setContextOffset(contextOffset + 50)}
                    >
                      Next
                    </Button>
                  </nav>
                )}
                {/* Upload New Context */}
                <div className="space-y-3 [&:not(:first-child)]:border-t [&:not(:first-child)]:pt-5">
                  <div className="space-y-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <Label htmlFor="context-title">Title</Label>
                        <Input
                          id="context-title"
                          value={contextTitle}
                          onChange={(e) => setContextTitle(e.target.value)}
                          placeholder="e.g., GDPR Article 6"
                        />
                      </div>
                      <div>
                        <Label htmlFor="context-type">Type</Label>
                        <Select
                          value={contextType}
                          onValueChange={setContextType}
                        >
                          <SelectTrigger id="context-type">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="legal_text">
                              Legal Text
                            </SelectItem>
                            <SelectItem value="regulation">
                              Regulation
                            </SelectItem>
                            <SelectItem value="prior_contract">
                              Prior Contract
                            </SelectItem>
                            <SelectItem value="other">Other</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    <DocumentPicker
                      kind="context"
                      file={selectedContextFile}
                      config={uploadConfig}
                      disabled={uploadContextMutation.isPending}
                      onBrowse={() => contextFileRef.current?.click()}
                    />
                    <input
                      ref={contextFileRef}
                      type="file"
                      accept=".pdf,.txt,.md,.markdown,.doc,.docx"
                      className="hidden"
                      onChange={handleContextFileChange}
                    />
                    <OperationStatus stage={contextOperation.stage} />
                  <Button
                      onClick={handleUploadContext}
                      disabled={
                        !selectedContextFile ||
                        !contextTitle ||
                        uploadContextMutation.isPending
                      }
                      className="w-full"
                      variant="outline"
                    >
                      {uploadContextMutation.isPending ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          Working…
                        </>
                      ) : (
                        <>
                          <Plus className="mr-2 h-4 w-4" />
                          Add Context Document
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Run Analysis CTA */}
            {firstProjectContract && (
              <Card className="mt-4">
                <CardContent className="py-4 sm:py-5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="font-medium">Ready to analyze?</p>
                      <p className="text-sm text-muted-foreground">
                        Go to your contract to run analysis with context
                      </p>
                    </div>
                    <Button asChild>
                      <Link
                        href={`/contracts/${firstProjectContract.id}`}
                        {...navigationIntent({ kind: "contract", id: firstProjectContract.id })}
                      >
                        <Play className="mr-2 h-4 w-4" />
                        View Contract
                      </Link>
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      </div>

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={deleteProjectOpen} onOpenChange={setDeleteProjectOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete project?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently deletes {project.title}, all of its contracts,
              analyses, and context documents, and removes the contract text
              the assistant read in saved chats. Assistant replies that quoted
              it stay until you delete those chats. This action cannot be
              undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteProjectMutation.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleteProjectMutation.isPending}
              onClick={() => deleteProjectMutation.mutate()}
            >
              {deleteProjectMutation.isPending
                ? "Deleting..."
                : "Delete Project"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={!!docToDelete}
        onOpenChange={() => setDocToDelete(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete document?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete this context document.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (docToDelete) {
                  deleteContextDocMutation.mutate(docToDelete);
                }
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default ProjectDetails;
