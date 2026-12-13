import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

// Shown at once on navigation while the contract page's server payload loads; the same skeleton
// the page shows while it reads the contract, so one hands over to the other without a jump.
export default function ContractLoading() {
  return (
    <main
      aria-busy="true"
      className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
    >
      <p role="status" className="sr-only">
        Loading contract…
      </p>
      <Skeleton className="mb-6 h-8 w-48" />
      <Card>
        <CardHeader>
          <Skeleton className="h-6 w-32" />
        </CardHeader>
        <CardContent>
          <Skeleton className="h-24 w-full" />
        </CardContent>
      </Card>
    </main>
  );
}
