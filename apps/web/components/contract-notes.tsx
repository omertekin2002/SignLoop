"use client";

import { useId, type FormEvent } from "react";
import {
  queryOptions,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { CircleCheck, Loader2, NotebookPen, RefreshCw } from "lucide-react";
import { ApiRequestError } from "@/lib/api-client";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import {
  CONTRACT_NOTE_FIELD_LABELS,
  CONTRACT_NOTE_MAX_CHARACTERS,
  type ContractNotes as ContractNotesText,
} from "@/lib/contract-notes-constants";
import { cn, formatDate } from "@/lib/utils";
import {
  CONTRACT_SECTION_TARGET,
  contractSectionTarget,
} from "@/lib/contract-sections";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

/** Notes as stored; `updatedAt` is null until the first save and is the next save's revision. */
type StoredNotes = ContractNotesText & { updatedAt: string | null };

type Editor = {
  /** The stored notes the draft started from. */
  base: StoredNotes;
  draft: ContractNotesText;
  /** Newer notes another save stored (a 409). The draft stays until the user picks a version. */
  conflict: StoredNotes | null;
  /**
   * The last save's error, kept here rather than read from the mutation so a save that fails after
   * the card remounts still explains itself on the card mounted now. Cleared by the next save, a
   * successful one, or taking the saved version.
   */
  error: string | null;
};

type SaveResult = { status: "saved" | "conflict"; notes: StoredNotes };

const LOAD_ERROR = "Your notes could not be loaded. They have not been lost.";
const SAVE_ERROR = "Your notes could not be saved. Your text is still here, so try again.";
// The character count appears once a note reaches 80% of its limit.
const COUNT_FROM = Math.floor(CONTRACT_NOTE_MAX_CHARACTERS * 0.8);

const FIELDS = [
  { key: "acceptanceReasons", label: CONTRACT_NOTE_FIELD_LABELS.acceptanceReasons },
  { key: "openQuestions", label: CONTRACT_NOTE_FIELD_LABELS.openQuestions },
] as const;

const notesKey = (contractId: string) => ["contract-notes", contractId] as const;
const unsavedKey = (contractId: string) => ["contract-notes", contractId, "unsaved"] as const;
const saveKey = (contractId: string) => ["contract-notes", contractId, "save"] as const;

function toStored(value: StoredNotes): StoredNotes {
  return {
    acceptanceReasons: value.acceptanceReasons,
    openQuestions: value.openQuestions,
    updatedAt: value.updatedAt,
  };
}

function fresh(stored: StoredNotes): Editor {
  const { acceptanceReasons, openQuestions } = stored;
  return { base: stored, draft: { acceptanceReasons, openQuestions }, conflict: null, error: null };
}

function sameText(a: ContractNotesText, b: ContractNotesText): boolean {
  return a.acceptanceReasons === b.acceptanceReasons && a.openQuestions === b.openQuestions;
}

/** Length in Unicode code points, as the API and migration 022 count it. */
function noteLength(value: string): number {
  return [...value].length;
}

async function fetchNotes(contractId: string, signal: AbortSignal): Promise<StoredNotes> {
  const response = await fetch(`/api/contracts/${contractId}/notes`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new ApiRequestError(LOAD_ERROR, response.status);
  return toStored(await response.json());
}

/**
 * The card's notes query, so the contract page can start it alongside the contract's own read
 * instead of after it. The card uses the same options, so it finds the prefetched notes cached.
 */
export function contractNotesQueryOptions(contractId: string) {
  return queryOptions({
    queryKey: notesKey(contractId),
    queryFn: ({ signal }) => fetchNotes(contractId, signal),
    // The editor holds its own revision; refetching would only race the user's typing.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

async function putNotes(
  contractId: string,
  draft: ContractNotesText,
  expectedUpdatedAt: string | null,
): Promise<SaveResult> {
  const response = await fetch(`/api/contracts/${contractId}/notes`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      acceptanceReasons: draft.acceptanceReasons,
      openQuestions: draft.openQuestions,
      expectedUpdatedAt,
    }),
  });
  if (response.status === 409) {
    const payload = (await response.json().catch(() => null)) as { notes?: StoredNotes } | null;
    if (payload?.notes) return { status: "conflict", notes: toStored(payload.notes) };
  }
  if (!response.ok) {
    throw new ApiRequestError(
      response.status === 401 ? "Your session has ended. Sign in again to save your notes." : SAVE_ERROR,
      response.status,
    );
  }
  return { status: "saved", notes: toStored(await response.json()) };
}

/**
 * The owner's own decision notes for a contract: why they would accept it and what they still need
 * answered. They are stored apart from every analysis (`/api/contracts/:id/notes`), so the card is
 * styled and labelled as the user's writing rather than generated output or a source quotation.
 * Saving is explicit. A save that another tab overtook (409) shows the newer notes beside the
 * user's text and overwrites neither until the user chooses.
 */
export function ContractNotes({ contractId }: { contractId: string }) {
  const queryClient = useQueryClient();
  const titleId = useId();
  const fieldId = useId();
  const statusId = useId();

  const notes = useQuery(contractNotesQueryOptions(contractId));

  // The contract page remounts its content when the analysis on screen changes. The editor state
  // therefore lives in this identity's query cache rather than in the component, so a remount keeps
  // unsaved text and a save that finishes after one still updates it. Null means "no edits": the
  // editor is then the stored notes.
  const editorKey = unsavedKey(contractId);
  const editorEntry = useQuery({
    queryKey: editorKey,
    queryFn: () => null as Editor | null,
    enabled: false,
    staleTime: Infinity,
    // Nothing refetches this entry, and it must outlive the default five-minute collection.
    gcTime: Infinity,
  });
  const editor: Editor | null =
    editorEntry.data ?? (notes.data ? fresh(notes.data) : null);
  const dirty = editor ? !sameText(editor.draft, editor.base) : false;
  // Counts a save started before a remount too.
  const saving = useIsMutating({ mutationKey: saveKey(contractId) }) > 0;

  const updateEditor = (update: (current: Editor) => Editor, { keep = false } = {}) => {
    queryClient.setQueryData<Editor | null>(editorKey, (previous) => {
      const stored = queryClient.getQueryData<StoredNotes>(notesKey(contractId));
      const current = previous ?? (stored ? fresh(stored) : null);
      if (!current) return previous;
      const next = update(current);
      // Clean edits collapse back to the stored notes, except while a save is in flight (its
      // result must land on the text the user sees now, not on what it submitted) or while a
      // conflict or a save's error still has to be shown.
      return keep || next.conflict || next.error || !sameText(next.draft, next.base) ? next : null;
    });
  };

  const save = useMutation({
    mutationKey: saveKey(contractId),
    mutationFn: ({ draft, expectedUpdatedAt }: { draft: ContractNotesText; expectedUpdatedAt: string | null }) =>
      putNotes(contractId, draft, expectedUpdatedAt),
    // Like the editor, these callbacks may run after the card that started the save has
    // unmounted; they change only the cached editor, which the mounted card shows.
    onMutate: () => updateEditor((current) => ({ ...current, error: null }), { keep: true }),
    onSuccess: (result) => {
      // The editor first, so a collapsed one is rebuilt from the notes the user was looking at.
      updateEditor((current) =>
        // Text typed while the save was in flight stays in the draft.
        result.status === "saved" || sameText(result.notes, current.draft)
          ? { base: result.notes, draft: current.draft, conflict: null, error: null }
          : { ...current, conflict: result.notes, error: null },
      );
      queryClient.setQueryData(notesKey(contractId), result.notes);
      // Contract searches match notes, so a cached search would show an outdated excerpt. A
      // conflict means the notes changed elsewhere, which this tab's searches have not seen either.
      void invalidateAfterWrite(queryClient, ["contracts"]);
    },
    onError: (error) => {
      // A network failure is a TypeError with the browser's wording; show ours instead.
      const message = error instanceof ApiRequestError ? error.message : SAVE_ERROR;
      updateEditor((current) => ({ ...current, error: message }));
    },
  });

  const lengths = editor
    ? {
        acceptanceReasons: noteLength(editor.draft.acceptanceReasons),
        openQuestions: noteLength(editor.draft.openQuestions),
      }
    : null;
  const tooLong = lengths
    ? Object.values(lengths).some((length) => length > CONTRACT_NOTE_MAX_CHARACTERS)
    : false;
  const conflict = editor?.conflict ?? null;
  const canSave = Boolean(editor) && dirty && !tooLong && !conflict && !saving;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!editor || !canSave) return;
    save.mutate({ draft: editor.draft, expectedUpdatedAt: editor.base.updatedAt });
  };
  const takeStoredVersion = () => {
    if (!conflict || saving) return;
    updateEditor(() => fresh(conflict));
  };
  const keepMyVersion = () => {
    if (!editor || !conflict || tooLong || saving) return;
    save.mutate({ draft: editor.draft, expectedUpdatedAt: conflict.updatedAt });
  };

  let status: { text: string; tone: "muted" | "error" | "success" } | null = null;
  if (notes.isError && !editor) status = { text: LOAD_ERROR, tone: "error" };
  else if (!editor) status = { text: "Loading your notes…", tone: "muted" };
  else if (saving) status = { text: "Saving…", tone: "muted" };
  else if (conflict) status = { text: "Not saved: these notes were changed elsewhere.", tone: "error" };
  else if (editor.error) status = { text: editor.error, tone: "error" };
  else if (tooLong) {
    status = {
      text: `Not saved: each note can be at most ${CONTRACT_NOTE_MAX_CHARACTERS.toLocaleString("en-US")} characters.`,
      tone: "error",
    };
  } else if (dirty) status = { text: "Unsaved changes", tone: "muted" };
  else if (editor.base.updatedAt) {
    status = {
      text: `Saved ${formatDate(editor.base.updatedAt, "MMM d, HH:mm")}`,
      tone: "success",
    };
  }

  return (
    <Card
      {...contractSectionTarget("notes")}
      role="region"
      aria-labelledby={titleId}
      className={cn("bg-secondary/40", CONTRACT_SECTION_TARGET)}
    >
      <CardHeader>
        <CardTitle as="h2" id={titleId} className="flex items-center gap-2">
          <NotebookPen className="h-5 w-5 text-muted-foreground" aria-hidden />
          Your notes
        </CardTitle>
        <CardDescription>
          Your own reasons and open questions, kept separate from the analysis.
          Only you can see them, and they are not part of the analysis or the
          downloaded brief.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {notes.isError && !editor ? (
          <Button
            variant="outline"
            onClick={() => void notes.refetch()}
            disabled={notes.isFetching}
            aria-describedby={statusId}
          >
            <RefreshCw
              className={cn("mr-2 h-4 w-4", notes.isFetching && "animate-spin")}
              aria-hidden
            />
            Try again
          </Button>
        ) : (
          <form onSubmit={submit} className="space-y-4" aria-busy={!editor}>
            <div className="grid gap-6 md:grid-cols-2">
              {FIELDS.map(({ key, label }) => {
                const id = `${fieldId}-${key}`;
                const length = lengths?.[key] ?? 0;
                const showCount = length >= COUNT_FROM;
                return (
                  <div key={key} className="space-y-2">
                    <Label htmlFor={id}>{label}</Label>
                    <Textarea
                      id={id}
                      rows={6}
                      value={editor?.draft[key] ?? ""}
                      disabled={!editor}
                      aria-invalid={length > CONTRACT_NOTE_MAX_CHARACTERS || undefined}
                      aria-describedby={showCount ? `${id}-count` : undefined}
                      onChange={(event) => {
                        const value = event.target.value;
                        updateEditor(
                          (current) => ({
                            ...current,
                            draft: { ...current.draft, [key]: value },
                          }),
                          { keep: saving },
                        );
                      }}
                    />
                    {showCount ? (
                      <p
                        id={`${id}-count`}
                        className={cn(
                          "text-caption",
                          length > CONTRACT_NOTE_MAX_CHARACTERS
                            ? "text-destructive"
                            : "text-muted-foreground",
                        )}
                      >
                        {length.toLocaleString("en-US")} of{" "}
                        {CONTRACT_NOTE_MAX_CHARACTERS.toLocaleString("en-US")} characters
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>

            {conflict ? (
              <div className="space-y-3 rounded-card border px-4 py-3">
                <p className="text-foreground">These notes were changed elsewhere</p>
                <p className="text-muted-foreground">
                  Newer notes were saved, perhaps in another tab. They are shown
                  below, and your text is still in the fields above, so you can
                  copy anything you want to keep. Nothing is overwritten until you
                  choose.
                </p>
                <dl className="grid gap-4 md:grid-cols-2">
                  {FIELDS.map(({ key, label }) => (
                    <div key={key} className="space-y-1">
                      <dt className="text-muted-foreground">Saved “{label}”</dt>
                      <dd className="whitespace-pre-wrap break-words">
                        {conflict[key] || (
                          <span className="text-muted-foreground">Empty</span>
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
                <div className="flex flex-wrap gap-2">
                  {/* Both choices wait for a replacement save, which would otherwise land under a
                      draft that no longer shows the text it stored. */}
                  <Button
                    type="button"
                    variant="outline"
                    onClick={takeStoredVersion}
                    disabled={saving}
                  >
                    Use the saved version
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={keepMyVersion}
                    disabled={saving || tooLong}
                  >
                    Replace it with mine
                  </Button>
                </div>
              </div>
            ) : (
              <Button type="submit" variant="outline" disabled={!canSave}>
                {saving ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
                ) : null}
                Save notes
              </Button>
            )}
          </form>
        )}
        <p
          id={statusId}
          role="status"
          className={cn(
            "flex min-h-5 items-center gap-1.5 text-caption",
            status?.tone === "error" && "text-destructive",
            // Deep Verdant text is only 4.6:1 on white, too little on this tinted card: the icon
            // carries the colour.
            status?.tone === "success" && "text-foreground",
            (!status || status.tone === "muted") && "text-muted-foreground",
          )}
        >
          {status?.tone === "success" ? <CircleCheck className="h-3.5 w-3.5 text-success" aria-hidden /> : null}
          {status?.text}
        </p>
      </CardContent>
    </Card>
  );
}
