import { useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ChatPanel } from "@/components/chat-panel";
import { acknowledgePrivacyConsent } from "@/lib/privacy-consent";

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
acknowledgePrivacyConsent("synthetic-owner");
// "#contract=<id>&title=<title>" opens a new chat about one contract, as the
// contract page's Ask button does. Its first message creates the thread.
const hash = new URLSearchParams(location.hash.slice(1));
const contractId = hash.get("contract");
const focusContract = contractId
  ? { contractId, title: hash.get("title") }
  : null;

function FocusedChat() {
  const [threadId, setThreadId] = useState<string | null>(null);
  const select = useCallback((id: string | null) => {
    setThreadId(id);
    history.replaceState(null, "", id ? "/?" + id : "/");
  }, []);
  return (
    <ChatPanel
      selectedThreadId={threadId}
      onThreadSelected={select}
      focusContract={focusContract}
    />
  );
}

createRoot(document.getElementById("workspace")!).render(
  <QueryClientProvider client={client}>
    {focusContract ? (
      <FocusedChat />
    ) : (
      <ChatPanel selectedThreadId={location.search.slice(1)} />
    )}
  </QueryClientProvider>,
);
