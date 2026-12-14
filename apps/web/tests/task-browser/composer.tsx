import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ChatPanel } from "@/components/chat-panel";
import { acknowledgePrivacyConsent } from "@/lib/privacy-consent";

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
acknowledgePrivacyConsent("synthetic-owner");
createRoot(document.getElementById("workspace")!).render(
  <QueryClientProvider client={client}>
    <ChatPanel selectedThreadId={location.search.slice(1)} />
  </QueryClientProvider>,
);
