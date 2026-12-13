import { cn } from "@/lib/utils";

export function SignLoopMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 40 40"
      aria-hidden="true"
      fill="none"
      strokeWidth="5.2"
      className={cn("size-9 shrink-0", className)}
    >
      <g transform="rotate(-28 20 20)">
        <path d="M2 20C2 30.6 12.2 31.2 20 20S38 9.4 38 20" stroke="var(--primary-text)" />
        <path d="M2 20C2 9.4 12.2 8.8 20 20S38 30.6 38 20" stroke="var(--foreground)" />
      </g>
    </svg>
  );
}

export function SignLoopWordmark({
  className,
  compact = false,
}: {
  className?: string;
  compact?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2 text-[23px] font-semibold tracking-[-0.055em] text-foreground",
        className,
      )}
    >
      <SignLoopMark className="size-[1.52em]" />
      <span className={compact ? "sr-only sm:not-sr-only" : undefined}>SignLoop</span>
    </span>
  );
}
