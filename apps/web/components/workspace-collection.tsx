import { ArrowUpRight, LayoutGrid, List } from "lucide-react";
import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn, formatDate } from "@/lib/utils";

export type CollectionView = "grid" | "list";

export function ViewPicker({
  view,
  onChange,
}: {
  view: CollectionView;
  onChange: (next: CollectionView) => void;
}) {
  return (
    <div
      role="group"
      aria-label="View options"
      className="inline-flex gap-0.5 rounded-button border bg-card p-0.5"
    >
      {(["grid", "list"] as const).map((option) => {
        const Icon = option === "grid" ? LayoutGrid : List;
        const label = option === "grid" ? "Grid view" : "List view";
        return (
          <Button
            key={option}
            type="button"
            variant="ghost"
            size="icon"
            className="size-[34px] rounded-sm text-muted-foreground aria-pressed:bg-secondary aria-pressed:text-foreground"
            title={label}
            aria-label={label}
            aria-pressed={option === view}
            onClick={() => onChange(option)}
          >
            <Icon aria-hidden />
          </Button>
        );
      })}
    </div>
  );
}

// The same paper and folder marks appear in the file picker and the library.
export function LibraryMark({
  folder,
  className,
}: {
  folder?: boolean;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 40 40"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinejoin="round"
      strokeLinecap="round"
      className={cn("size-10 shrink-0 text-primary-text", className)}
      aria-hidden
    >
      {folder ? (
        <>
          <path
            d="M4 30V10a2 2 0 0 1 2-2h9l4 4h14a2 2 0 0 1 2 2v16z"
            fill="currentColor"
            fillOpacity=".18"
          />
          <path d="M8 23v-8h23v8" className="fill-card" />
          <path
            d="M3 19h34l-2 12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z"
            className="fill-card"
          />
          <path
            d="M4 20h32l-2 12H6z"
            fill="currentColor"
            fillOpacity=".12"
            stroke="none"
          />
        </>
      ) : (
        <>
          <path
            d="M9 5h15l7 7v21a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"
            fill="currentColor"
            fillOpacity=".07"
          />
          <path d="M24 5v7h7M12 16h14m-14 4h14m-14 4h7" />
          <path d="M18 31c4-4 6-6 6-4 0 1-3 4-1 3 2-1 2-2 3-1s2 1 4 0" />
        </>
      )}
    </svg>
  );
}

export function Collection({
  view,
  children,
}: {
  view: CollectionView;
  children: ReactNode;
}) {
  return (
    <div
      className={
        view === "grid"
          ? "workspace-grid"
          : "collection-list divide-y overflow-hidden rounded-card border bg-card"
      }
    >
      {children}
    </div>
  );
}

type EntryProps = ComponentProps<typeof Link> & {
  view: CollectionView;
  folder?: boolean;
  title: string;
  date: string;
  details: ReactNode;
  action?: ReactNode;
};

export function CollectionEntry({
  view,
  folder,
  title,
  date,
  details,
  children,
  action,
  ...link
}: EntryProps) {
  const grid = view === "grid";
  return (
    <div
      className={cn(
        "group relative min-w-0 transition-colors hover:bg-muted",
        grid && "rounded-card border bg-card hover:border-input",
      )}
    >
      <Link
        {...link}
        className={cn(
          "h-full min-w-0 gap-3 focus-visible:outline-offset-[-3px]",
          grid
            ? "flex flex-col rounded-card p-5"
            : "collection-row grid grid-cols-[auto_minmax(0,1fr)_auto] items-center py-3 pl-3 pr-14 sm:pl-4",
        )}
      >
        <LibraryMark
          folder={folder}
          className={cn(!grid && "size-7", !folder && "text-subtle-foreground")}
        />
        <div
          className={cn("min-w-0 space-y-1.5", grid ? "mb-2 flex-1" : "flex-1")}
        >
          <h2
            className={cn(
              "line-clamp-2 font-medium tracking-[-0.02em] [overflow-wrap:anywhere]",
              grid ? "text-[17px] leading-6" : "text-sm",
            )}
          >
            {title}
          </h2>
          {children}
        </div>
        <div
          className={cn(
            "flex gap-2 text-xs text-muted-foreground",
            grid
              ? "flex-wrap items-center justify-between border-t pt-3"
              : "entry-details items-center gap-7",
          )}
        >
          {details}
          <span className="tabular-nums">
            {formatDate(date, "MMM d, yyyy")}
          </span>
        </div>
        {!action && (
          <ArrowUpRight
            aria-hidden
            className={cn(
              "absolute right-5 size-4 text-muted-foreground group-hover:text-foreground",
              grid ? "top-5" : "top-1/2 -translate-y-1/2",
            )}
          />
        )}
      </Link>
      {action && (
        <div
          className={cn(
            "absolute right-3",
            grid ? "top-3" : "top-1/2 -translate-y-1/2",
          )}
        >
          {action}
        </div>
      )}
    </div>
  );
}
