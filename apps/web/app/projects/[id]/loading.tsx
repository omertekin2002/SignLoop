import { Skeleton } from "@/components/ui/skeleton";

// Shown at once on navigation while the project page's server payload loads, and by the page
// itself while it reads the project, so one hands over to the other without a jump.
export default function ProjectLoading() {
  return (
    <main aria-busy="true" className="min-h-screen bg-transparent">
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        <p role="status" className="sr-only">
          Loading project…
        </p>
        <Skeleton className="mb-4 h-8 w-64" />
        <Skeleton className="h-96 w-full" />
      </div>
    </main>
  );
}
