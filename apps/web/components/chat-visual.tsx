"use client";

import { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTheme } from "next-themes";
import { ChevronRight, CircleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { visualRef, type TurnVisual, type VisualPage } from "@/lib/chat-visuals";
import { browserAgrees, readVisualMessage, VISUAL_SANDBOX, visualDocument, type VisualTheme } from "@/lib/visuals/frame";
import { cn } from "@/lib/utils";

// A visual inside an answer: a page the model wrote, in a sealed frame (lib/visuals/frame.ts). Everything
// the frame says is the model's word: it can only ask for a height and say that it broke.

/** The visuals of the chat on screen, by the short name an answer writes. */
export const ChatVisualsContext = createContext<ReadonlyMap<string, TurnVisual>>(new Map());
export const collectVisuals = (visuals: readonly TurnVisual[]) =>
  new Map(visuals.map((visual) => [visualRef(visual), visual]));

/** The build of Chart.js in public/visuals (lib/visuals/library.test.ts). */
export const CHART_LIBRARY = "/visuals/chart-4.6.3.js";
const TOKENS = [
  "--background", "--foreground", "--muted-foreground", "--card", "--muted", "--border", "--input",
  "--ring", "--primary-text", "--success", "--highlight", "--destructive",
];
const MIN_HEIGHT = 60;
const MAX_HEIGHT = 1_600;
/** A page that has not finished loading by then is taken for a broken one. */
const PATIENCE_MS = 12_000;

const COARSE = "[@media(pointer:coarse)]:min-h-11";

class Gone extends Error {}
async function readPage(url: string): Promise<VisualPage> {
  const response = await fetch(url);
  if (response.status === 404) throw new Gone();
  if (!response.ok) throw new Error("This visual could not be loaded.");
  return ((await response.json()) as { data: VisualPage }).data;
}
async function readLibrary(): Promise<string> {
  const response = await fetch(CHART_LIBRARY);
  if (!response.ok) throw new Error("The chart library could not be loaded.");
  return response.text();
}

function pageTheme(dark: boolean): VisualTheme {
  const style = getComputedStyle(document.documentElement);
  return {
    dark,
    variables: {
      ...Object.fromEntries(TOKENS.map((name) => [name, style.getPropertyValue(name).trim()])),
      "--font-sans": "Inter, ui-sans-serif, system-ui, sans-serif",
    },
  };
}

// A page in an endless loop can take the tab with it. One that never got as far as "ready" is not started
// again by itself when the tab is loaded once more.
const mark = (id: string) => `signloop:visual:${id}`;
function stalled(id: string): boolean {
  try {
    return sessionStorage.getItem(mark(id)) === "1";
  } catch {
    return false;
  }
}
function setStalled(id: string, value: boolean) {
  try {
    if (value) sessionStorage.setItem(mark(id), "1");
    else sessionStorage.removeItem(mark(id));
  } catch {
    // Without storage it is simply tried again.
  }
}

/** Whether the element is, or has been, near the screen. */
function useNear(): [(node: HTMLElement | null) => void, boolean] {
  const [near, setNear] = useState(false);
  const [node, setNode] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!node || near) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some(({ isIntersecting }) => isIntersecting)) setNear(true);
      },
      { rootMargin: "600px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, near]);
  return [setNode, near];
}

function Frame({ visual, page, library, onBroken }: {
  visual: TurnVisual;
  page: VisualPage;
  library?: string;
  onBroken: (why: string) => void;
}) {
  const { resolvedTheme } = useTheme();
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(240);
  const dark = resolvedTheme !== "light";
  const source = useMemo(
    () => visualDocument({ html: page.html, theme: pageTheme(dark), ...(library ? { library } : {}) }),
    [page.html, dark, library],
  );
  const broken = useRef(onBroken);
  useEffect(() => {
    broken.current = onBroken;
  });
  useEffect(() => {
    let ready = false;
    setStalled(visual.id, true);
    const giveUp = setTimeout(() => {
      if (!ready) broken.current("It took too long to load.");
    }, PATIENCE_MS);
    const listen = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const message = readVisualMessage(event.data);
      if (message?.type === "height") setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(message.height))));
      else if (message?.type === "ready") {
        ready = true;
        clearTimeout(giveUp);
        setStalled(visual.id, false);
      } else if (message?.type === "error" && !ready) broken.current(message.message);
    };
    window.addEventListener("message", listen);
    return () => {
      clearTimeout(giveUp);
      window.removeEventListener("message", listen);
      // Left before it finished: that says nothing about the page.
      setStalled(visual.id, false);
    };
  }, [visual.id, source]);
  return (
    <iframe
      ref={frame}
      title={visual.title}
      sandbox={VISUAL_SANDBOX}
      srcDoc={source}
      referrerPolicy="no-referrer"
      className="block w-full border-0 bg-transparent"
      style={{ height, colorScheme: dark ? "dark" : "light" }}
    />
  );
}

function Notice({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-card border border-border bg-muted px-3 py-2 text-sm text-foreground">
      <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-highlight" />
      <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</p>
      {action}
    </div>
  );
}

export function ChatVisual({ visual }: { visual: TurnVisual }) {
  const [box, near] = useNear();
  const textId = useId();
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState<string | null>(null);
  // Read once: a visual that starts now marks itself.
  const [paused, setPaused] = useState(() => stalled(visual.id));
  const page = useQuery({
    queryKey: ["chat-visual", visual.id],
    queryFn: () => readPage(visual.url),
    enabled: near,
    staleTime: Infinity,
    // One of a reply under way is announced a moment before it is saved.
    retry: (attempt, error) => !(error instanceof Gone) && attempt < 3,
    retryDelay: (attempt) => 500 * 2 ** attempt,
  });
  const library = useQuery({
    queryKey: ["chat-visual-library"],
    queryFn: readLibrary,
    enabled: page.data?.chart === true,
    staleTime: Infinity,
  });
  const agreed = useMemo(() => (page.data ? browserAgrees(page.data.html) : true), [page.data]);
  const error = page.error ?? library.error;
  const failure = !agreed ? "It holds something that cannot be shown safely." : broken;
  const waiting = !page.data || (page.data.chart && !library.data);
  const showText = open || Boolean(failure);
  return (
    <figure ref={box} className="my-4 min-w-0" aria-label={visual.title}>
      <figcaption className="mb-1 text-sm font-medium text-foreground">{visual.title}</figcaption>
      {error ? (
        <Notice>{error instanceof Gone ? "This visual is no longer available." : error.message}</Notice>
      ) : failure ? (
        <Notice>This visual didn’t work, so here it is in words. {failure}</Notice>
      ) : paused ? (
        <Notice
          action={
            <Button type="button" variant="outline" size="sm" className={COARSE} onClick={() => setPaused(false)}>
              Show it
            </Button>
          }
        >
          This visual didn’t finish loading last time.
        </Notice>
      ) : waiting ? (
        <div role="status" className="flex h-60 items-center justify-center rounded-card border border-border text-sm text-muted-foreground">
          Loading the visual…
        </div>
      ) : (
        <Frame visual={visual} page={page.data!} library={library.data} onBroken={setBroken} />
      )}
      {page.data ? (
        <>
          {failure ? null : (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={textId}
              onClick={() => setOpen(!open)}
              className={cn(
                "mt-1 inline-flex min-h-8 items-center gap-1 rounded-button px-1 text-[13px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                COARSE,
              )}
            >
              <ChevronRight aria-hidden="true" className={cn("size-3.5 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
              In words
            </button>
          )}
          <p id={textId} hidden={!showText} className="mt-1 whitespace-pre-wrap text-sm text-subtle-foreground [overflow-wrap:anywhere]">
            {page.data.description}
          </p>
        </>
      ) : null}
    </figure>
  );
}

/** `![…](visual:3fa85f64)` in an answer: this chat's visual, or its words when there is no such one. */
export function VisualReference({ id, alt }: { id: string; alt?: string }) {
  const visual = useContext(ChatVisualsContext).get(id);
  return visual ? (
    <ChatVisual visual={visual} />
  ) : (
    <span className="text-muted-foreground">{alt?.trim() || "Visual"}</span>
  );
}

/** What a reply made and its answer does not place itself. */
export function TurnVisuals({ visuals, answer }: { visuals: readonly TurnVisual[]; answer: string }) {
  const rest = visuals.filter((visual) => !answer.includes(`](${visualRef(visual)})`));
  return rest.map((visual) => <ChatVisual key={visual.id} visual={visual} />);
}
