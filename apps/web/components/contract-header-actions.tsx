"use client";

import { useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  ChevronDown,
  GitCompareArrows,
  MessagesSquare,
  MoreHorizontal,
  Play,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
import { BriefExportMenu } from "@/components/brief-export-menu";
import type { BriefSource } from "@/components/download-brief";

/**
 * The contract page's header actions: one filled primary ("Ask about this contract" once an
 * analysis exists), the everyday actions as outline buttons, the brief under **Export**, and the
 * maintenance and destructive actions under **More actions**, so Delete never sits in the main row.
 *
 * With no analysis the page body's "Start Analysis" is the only filled button, so Ask stays outline.
 * Export is `BriefExportMenu`, which `/sample` shares; it also portals the printed brief.
 */
export function ContractHeaderActions({
  contractId,
  chatAvailable,
  hasAnalysis,
  brief,
  source,
  upload,
  onCompare,
  onRerun,
  rerunPending,
  onDelete,
  deletePending,
  usage,
}: {
  contractId: string;
  /** The contract has text, so a chat can read it. */
  chatAvailable: boolean;
  /** An analysis exists (whichever is on screen). */
  hasAnalysis: boolean;
  /** What the brief is built from; Export appears only when it would render. */
  brief: BriefSource;
  /** The "View source text" button. */
  source: ReactNode;
  /** The "Upload revised draft" button, wrapped in its dialog. */
  upload: ReactNode;
  /** Opens the earlier-draft picker; omitted when the page offers no comparison. */
  onCompare?: () => void;
  onRerun: () => void;
  rerunPending: boolean;
  onDelete: () => void;
  deletePending: boolean;
  /** The analysis allowance caption, shown under the row once an analysis exists. */
  usage?: string | null;
}) {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const moreTrigger = useRef<HTMLButtonElement>(null);

  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* Only the id travels in the URL; the chat loads the title itself. */}
      {chatAvailable ? (
        <Button variant={hasAnalysis ? "default" : "outline"} asChild>
          <Link href={`/dashboard?contract=${encodeURIComponent(contractId)}`}>
            <MessagesSquare className="mr-2 h-4 w-4" aria-hidden="true" />
            Ask about this contract
          </Link>
        </Button>
      ) : null}
      {source}
      {upload}
      {onCompare ? (
        <Button variant="outline" onClick={onCompare}>
          <GitCompareArrows className="mr-2 h-4 w-4" aria-hidden="true" />
          Compare with an earlier draft
        </Button>
      ) : null}

      <BriefExportMenu brief={brief} />

      {/* Not modal, like Export: a modal menu hides the page from assistive technology
          (aria-hidden) while its controls stay focusable, which axe reports. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          {/* The visible "More" starts its accessible name, as WCAG's label-in-name asks. */}
          <Button ref={moreTrigger} variant="outline" aria-label="More actions">
            <MoreHorizontal className="mr-2 h-4 w-4" aria-hidden="true" />
            More
            <ChevronDown className="ml-2 h-4 w-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          collisionPadding={16}
          className="w-52"
          // Delete hands focus to its dialog, which returns it to this trigger when it closes.
          onCloseAutoFocus={(event) => {
            if (deleteOpen) event.preventDefault();
          }}
        >
          {hasAnalysis ? (
            <>
              <DropdownMenuItem disabled={rerunPending} onSelect={onRerun}>
                <Play className="mr-2 h-4 w-4" aria-hidden="true" />
                Re-run Analysis
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}
          <DropdownMenuItem
            className="text-destructive focus:bg-destructive/10 focus:text-destructive"
            onSelect={() => setDeleteOpen(true)}
          >
            <Trash2 className="mr-2 h-4 w-4" aria-hidden="true" />
            Delete Contract
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent
          // Opened from a menu item that is gone by now, so return focus to the menu's trigger.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            moreTrigger.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this contract?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete the contract and all associated analyses, and remove the
              contract text the assistant read in saved chats. Assistant replies that quoted it stay
              until you delete those chats. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletePending}>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={deletePending} onClick={onDelete}>
              {deletePending ? "Deleting..." : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {hasAnalysis && usage ? (
        <p className="basis-full text-caption text-muted-foreground md:text-right">{usage}</p>
      ) : null}
    </div>
  );
}
