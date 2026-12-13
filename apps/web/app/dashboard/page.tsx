import { Suspense } from "react";
import Dashboard, { DashboardFromUrl } from "@/components/dashboard";

/**
 * Prerendered. Only ids (and a "Before you sign" item's structural key) travel in the URL, read on
 * the client by `DashboardFromUrl`; the page loads the thread, the contract's title and the item
 * from the user's own data, and drops anything malformed. The fallback is the same dashboard with
 * nothing named, so the prerendered HTML is the full dashboard, not an empty shell.
 */
export default function DashboardPage() {
  return (
    <Suspense fallback={<Dashboard />}>
      <DashboardFromUrl />
    </Suspense>
  );
}
