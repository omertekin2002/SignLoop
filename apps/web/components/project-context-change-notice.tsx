import { Button } from "@/components/ui/button";
import {
  projectContextChangeCaution,
  projectContextChangeToShow,
  type ProjectContextChange,
} from "@/lib/project-context-used";

/**
 * The contract page's caution that the project's documents changed after the latest analysis read
 * them, with a Re-run. It sits under the header, outside every collapsible card, so a collapsed
 * "Project context used" card never hides it. Not a live region: it shows on load. Renders nothing
 * without a change.
 */
export function ProjectContextChangeNotice({
  change,
  readDocuments,
  onRerun,
  rerunPending,
}: {
  change: ProjectContextChange | null | undefined;
  /** The analysis read at least one project document (its "Project context used" lists some). */
  readDocuments: boolean;
  onRerun: () => void;
  rerunPending: boolean;
}) {
  const shown = projectContextChangeToShow(change);
  if (!shown) return null;
  return (
    <div
      data-project-context-change=""
      className="flex flex-col gap-3 rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-sm text-foreground md:flex-row md:items-center md:justify-between"
    >
      <div>
        <p className="text-highlight">Project documents changed</p>
        <p className="mt-1">
          {projectContextChangeCaution(shown, { readDocuments, rerun: true })}
        </p>
      </div>
      <Button
        variant="outline"
        size="sm"
        className="shrink-0"
        onClick={onRerun}
        disabled={rerunPending}
      >
        Re-run analysis
      </Button>
    </div>
  );
}
