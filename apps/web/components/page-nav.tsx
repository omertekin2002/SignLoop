import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { SignLoopWordmark } from "@/components/brand";
import { ThemeToggle } from "@/components/theme-toggle";

export function PageNav({ home = false }: { home?: boolean }) {
  return (
    <nav
      aria-label="Site"
      className="mb-6 flex min-h-16 items-center justify-between gap-2 border-b sm:mb-7 sm:min-h-[72px]"
    >
      <Link
        href={home ? "/" : "/dashboard"}
        className="-ml-2.5 inline-flex min-h-9 items-center gap-2 rounded-button px-2.5 text-[14px] font-medium text-subtle-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden="true" />
        {home ? "Back to SignLoop" : "Back to Dashboard"}
      </Link>
      <div className="flex items-center gap-4">
        <Link className="hidden items-center sm:flex" href="/">
          <SignLoopWordmark className="text-lg" />
        </Link>
        <ThemeToggle iconOnly />
      </div>
    </nav>
  );
}
