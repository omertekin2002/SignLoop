import { Upload } from "lucide-react";
import { LibraryMark } from "@/components/workspace-collection";
import { cn, formatFileSize } from "@/lib/utils";
import { formatUploadLimit, type UploadConfig } from "@/lib/upload-client";

export function DocumentPicker({
  file,
  config,
  onBrowse,
  disabled,
  dragging,
  kind,
}: {
  file: File | null;
  config: UploadConfig | undefined;
  onBrowse: () => void;
  disabled: boolean;
  dragging?: boolean;
  kind: "upload" | "contract" | "context";
}) {
  return (
    <button
      type="button"
      onClick={onBrowse}
      disabled={disabled}
      className={cn(
        "flex min-w-0 w-full items-center gap-3 rounded-lg border p-4 transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        dragging
          ? "border-ring bg-muted"
          : "border-input bg-background hover:border-foreground/50 hover:bg-muted",
        file && !dragging
          ? "text-left"
          : "flex-col justify-center border-dashed py-6 text-center",
      )}
    >
      {file && !dragging ? (
        <>
          <LibraryMark className="size-8" />
          <span className="order-last text-xs font-medium text-subtle-foreground underline underline-offset-4">
            Change{" "}
            <span className="sr-only">
              selected {kind === "upload" ? "" : kind + " "}file:
            </span>
          </span>{" "}
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-medium [overflow-wrap:anywhere]">
              {file.name}
            </span>{" "}
            <span className="text-xs text-muted-foreground">
              {formatFileSize(file.size)}
            </span>
          </span>
        </>
      ) : (
        <>
          <Upload className="size-5 text-primary-text" aria-hidden />
          <span className="space-y-1">
            <span className="block text-[14px] font-medium">
              {dragging
                ? "Drop file here"
                : kind === "upload"
                  ? "Drag and drop or click to select file"
                  : `Click to select ${kind} file`}
            </span>
            <span className="block text-xs text-muted-foreground">
              {kind === "context"
                ? "PDF, DOC, DOCX, TXT, or Markdown"
                : "PDF, DOC, DOCX, TXT, Markdown, or images"}
              {config ? ` up to ${formatUploadLimit(config)}` : ""}
            </span>
          </span>
        </>
      )}
    </button>
  );
}
