import { useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CalendarConnection } from "@/components/calendar-connection";
import type { SavedDraft } from "@/components/chat-task-choice";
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

function TemporaryChat() {
  const [saved, setSaved] = useState<{ threadId: string; draft: SavedDraft }>();
  return saved ? (
    <ChatPanel
      key={saved.threadId}
      selectedThreadId={saved.threadId}
      copiedDraft={saved.draft}
    />
  ) : (
    <ChatPanel
      temporary
      onCopyDraft={() => {
        throw Error("Unexpected copy");
      }}
      onPromotedThread={setSaved}
    />
  );
}

createRoot(document.getElementById("workspace")!).render(
  <QueryClientProvider client={client}>
    {hash.has("calendar-settings") ? (
      <div className="mx-auto max-w-3xl p-3">
        <h1>Settings</h1>
        <CalendarConnection enabled result={null} />
      </div>
    ) : hash.has("temporary") ? (
      <TemporaryChat />
    ) : focusContract ? (
      <FocusedChat />
    ) : (
      <ChatPanel selectedThreadId={location.search.slice(1)} />
    )}
  </QueryClientProvider>,
);
