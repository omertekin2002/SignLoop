"use client";

import { Trash2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

// What deleting analyses leaves in place. Deleting an analysis removes only its row: notes belong
// to the contract, and a decision recorded on it keeps its item and reason, losing only its link to
// that analysis (clarify_decisions.analysis_id is ON DELETE SET NULL, migration 025).
const WHAT_STAYS =
  "The contract, its text, your notes and your decisions stay. This cannot be undone.";

/**
 * Confirms deleting one older analysis from the Analysis History card. The dialog names the
 * analysis by its risk badge and date, as its row shows them, so the person can tell which one
 * they are confirming.
 */
export function DeleteAnalysisDialog({
  riskBadge,
  dateLabel,
  pending,
  onConfirm,
}: {
  riskBadge: string;
  dateLabel: string;
  pending: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size="sm" disabled={pending}>
          <Trash2 className="mr-2 h-4 w-4" />
          Delete
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this analysis?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently deletes the {riskBadge} analysis from {dateLabel}.{" "}
            {WHAT_STAYS}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            onClick={onConfirm}
          >
            {pending ? "Deleting..." : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * Confirms deleting every analysis of a contract except the latest, including older ones the
 * history list has not loaded yet: the route deletes every analysis created before the one it keeps.
 */
export function DeleteOlderAnalysesDialog({
  pending,
  onConfirm,
}: {
  pending: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="destructive" size="sm" disabled={pending}>
          Delete older analyses
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete older analyses?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently deletes every analysis of this contract except the
            latest, including any not loaded in the history yet. The latest
            analysis stays. {WHAT_STAYS}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            onClick={onConfirm}
          >
            {pending ? "Deleting..." : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
