import Link from "next/link";
import type {
  ContractRevisedBy,
  ContractRevisionLink,
} from "@/lib/workspace-query-options";

const UNTITLED = "Untitled contract";

function titleOf(title: string | null | undefined): string {
  return typeof title === "string" && title.trim() ? title.trim() : UNTITLED;
}

const LINK_CLASS =
  "break-words text-foreground underline underline-offset-4 transition-colors hover:text-primary-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * "Earlier draft: ‹title›" and "Revised by: ‹title›, …", linking the drafts of one contract to each
 * other. Each line renders only when it has a link; with neither, nothing renders.
 */
export function ContractRevisionLinks({
  revisionOf,
  revisedBy,
}: {
  revisionOf?: ContractRevisionLink | null;
  revisedBy?: ContractRevisedBy[] | null;
}) {
  const later = revisedBy ?? [];
  if (!revisionOf && later.length === 0) return null;

  return (
    <div className="mt-3 space-y-1 text-sm text-muted-foreground">
      {revisionOf ? (
        <p>
          Earlier draft:{" "}
          <Link href={`/contracts/${encodeURIComponent(revisionOf.id)}`} className={LINK_CLASS}>
            {titleOf(revisionOf.title)}
          </Link>
        </p>
      ) : null}
      {later.length > 0 ? (
        <p>
          Revised by:{" "}
          {later.map((draft, index) => (
            <span key={draft.id}>
              {index > 0 ? ", " : null}
              <Link href={`/contracts/${encodeURIComponent(draft.id)}`} className={LINK_CLASS}>
                {titleOf(draft.title)}
              </Link>
            </span>
          ))}
        </p>
      ) : null}
    </div>
  );
}
