"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import dynamic from "next/dynamic";
import Link from "next/link";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  FileText,
  House,
  PanelsTopLeft,
  ShieldCheck,
  Menu,
  Pause,
  Play,
} from "lucide-react";
import { SignLoopWordmark } from "@/components/brand";
import { findScrollParent } from "@/components/scroll-parent";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import styles from "./landing-hero.module.css";

// The canvas is decoration drawn behind the tour: load its code after the page, in the browser
// only, so it never delays the tour's first paint or hydration.
const Constellation = dynamic(
  () => import("@/components/constellation").then((module) => module.Constellation),
  { ssr: false },
);

const chapters = ["Overview", "Fine print", "Documents", "Analysis", "Questions", "Start a review"];
const lastChapter = chapters.length - 1;

const smoothstep = (edge0: number, edge1: number, value: number) => {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

// Maps the scroller position to a fractional constellation stage. Each section holds its shape
// while it is centred and morphs to the next shape across nearly the whole gap between section
// centres, so a slide glide spends almost all of its time mid-morph.
function useScrollStage(rootRef: React.RefObject<HTMLDivElement | null>) {
  const stageRef = useRef(0);
  const [chapter, setChapter] = useState(0);
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);

  useEffect(() => {
    const root = rootRef.current;
    const scroller = root ? findScrollParent(root) : null;
    if (!root || !scroller) return;

    // Publish the stage in the scroll event so a paused canvas has the right
    // position on its single scheduled paint (before the next animation frame).
    const update = () => {
      const scrollerRect = scroller.getBoundingClientRect();
      const height = scroller.clientHeight;
      const sections = Array.from(root.querySelectorAll<HTMLElement>("[data-stage]"));
      const anchors = sections.map((section) => {
        const rect = section.getBoundingClientRect();
        return rect.top - scrollerRect.top + scroller.scrollTop + rect.height / 2 - height / 2;
      });
      const position = scroller.scrollTop;
      let stage = 0;
      if (anchors.length > 1 && position > anchors[0]!) {
        stage = anchors.length - 1;
        for (let index = 0; index < anchors.length - 1; index += 1) {
          const start = anchors[index]!;
          const end = anchors[index + 1]!;
          if (position < end) {
            stage = index + smoothstep(0.05, 0.95, (position - start) / Math.max(1, end - start));
            break;
          }
        }
      }
      const nextChapter = Math.round(stage);
      if (nextChapter !== Math.round(stageRef.current)) setChapter(nextChapter);
      stageRef.current = stage;
    };
    const resizeObserver = new ResizeObserver(() => {
      setViewportHeight(scroller.clientHeight);
      update();
    });
    resizeObserver.observe(scroller);
    resizeObserver.observe(root);
    scroller.addEventListener("scroll", update, { passive: true });
    update();

    return () => {
      resizeObserver.disconnect();
      scroller.removeEventListener("scroll", update);
    };
  }, [rootRef]);

  return { stageRef, chapter, viewportHeight };
}

// Long and evenly paced so the morph between shapes gets room to play out.
const GLIDE_MS = 1000;
const SETTLE_MS = 330;
const easeInOutSine = (t: number) => -(Math.cos(Math.PI * t) - 1) / 2;

// Scroll range in which a slide is at rest. A slide that fits the viewport rests at one position
// (centred); a taller one rests anywhere from its top edge to its bottom edge.
type Slide = { start: number; end: number };

// Small amounts of overflow only trim the section padding.
const PADDING_OVERFLOW = 36;

// Pages the landing one slide at a time so it never rests between shapes. Wheels, trackpads, and
// keys glide to the next slide, and one gesture moves one slide however hard it flicks; scrollbar
// drags and focus or find-in-page jumps settle onto the nearest slide. Touch devices use native
// CSS snapping instead (`.landing-snap`), which feels right under a finger.
function useSlideSnap(rootRef: React.RefObject<HTMLDivElement | null>) {
  const navigate = useRef<(index: number) => void>(() => {});
  useEffect(() => {
    const root = rootRef.current;
    const scroller = root ? findScrollParent(root) : null;
    if (!root || !scroller) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (window.matchMedia("(pointer: coarse)").matches) {
      scroller.classList.add("landing-snap");
      navigate.current = (index) => {
        root.querySelector<HTMLElement>(`[data-stage="${index}"]`)?.scrollIntoView({
          block: "center",
          behavior: reducedMotion.matches ? "instant" : "smooth",
        });
      };
      return () => scroller.classList.remove("landing-snap");
    }
    // Frame-by-frame scrollTop writes would each start a smooth scroll under `scroll-smooth`.
    const previousBehavior = scroller.style.scrollBehavior;
    scroller.style.scrollBehavior = "auto";

    let animation = 0;
    let animating = false;
    let settleTimer = 0;
    let draggingScrollbar = false;
    // Wheel gesture tracking: after a page turn, further events belong to the same gesture (or its
    // trackpad momentum) until the wheel goes quiet or a fresh, stronger swipe begins.
    let locked = false;
    let lastWheel = 0;
    let accumulated = 0;
    const recentDeltas: number[] = [];

    const slides = (): Slide[] => {
      const height = scroller.clientHeight;
      const max = scroller.scrollHeight - height;
      const offset = scroller.scrollTop - scroller.getBoundingClientRect().top;
      const clamp = (value: number) => Math.min(max, Math.max(0, value));
      return Array.from(root.querySelectorAll<HTMLElement>("[data-stage]"), (section) => {
        const rect = section.getBoundingClientRect();
        const top = rect.top + offset;
        if (rect.height <= height + PADDING_OVERFLOW) {
          const anchor = clamp(top + rect.height / 2 - height / 2);
          return { start: anchor, end: anchor };
        }
        return { start: clamp(top), end: clamp(top + rect.height - height) };
      });
    };

    const glideTo = (target: number, duration = GLIDE_MS) => {
      cancelAnimationFrame(animation);
      const from = scroller.scrollTop;
      const distance = target - from;
      if (Math.abs(distance) < 1 || duration <= 0 || reducedMotion.matches) {
        scroller.scrollTop = target;
        animating = false;
        return;
      }
      animating = true;
      const startedAt = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - startedAt) / duration);
        const position = from + distance * easeInOutSine(t);
        // Release the wheel as soon as the destination is within a pixel.
        if (Math.abs(target - position) < 1) {
          scroller.scrollTop = target;
          animating = false;
        } else {
          scroller.scrollTop = position;
          animation = requestAnimationFrame(step);
        }
      };
      animation = requestAnimationFrame(step);
    };

    navigate.current = (index) => {
      const target = slides()[index];
      if (target) glideTo(target.start);
    };

    // Moves one step: through the rest of a tall slide first (by `amount`), then to the next slide.
    // Returns "inside" when it only scrolled within the current slide.
    const advance = (direction: 1 | -1, amount: number, smooth: boolean) => {
      const list = slides();
      const position = scroller.scrollTop;
      const current = list.find(
        (slide) => position >= slide.start - 2 && position <= slide.end + 2,
      );
      if (current) {
        const edge = direction > 0 ? current.end : current.start;
        if ((edge - position) * direction > 2) {
          const target =
            direction > 0 ? Math.min(edge, position + amount) : Math.max(edge, position - amount);
          if (smooth) glideTo(target, SETTLE_MS);
          else scroller.scrollTop = target;
          return "inside";
        }
      }
      // The next slide in this direction, whether we are at rest on a slide or between two.
      const next =
        direction > 0
          ? list.find((slide) => slide.start > position + 2)
          : list.filter((slide) => slide.end < position - 2).at(-1);
      if (next) glideTo(direction > 0 ? next.start : next.end);
      return "page";
    };

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.preventDefault();
      const now = performance.now();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1;
      const delta = event.deltaY * unit;
      const magnitude = Math.abs(delta);
      const quiet = now - lastWheel > 160;
      const average =
        recentDeltas.reduce((sum, value) => sum + value, 0) / Math.max(1, recentDeltas.length);
      // Momentum only decays, so a delta well above the recent average is a new swipe.
      const surge = recentDeltas.length > 0 && magnitude > 20 && magnitude > average * 1.6;
      lastWheel = now;
      recentDeltas.push(magnitude);
      if (recentDeltas.length > 6) recentDeltas.shift();

      if (animating) return;
      if (quiet || surge) {
        locked = false;
        accumulated = 0;
      }
      if (locked) return;
      accumulated += delta;
      if (Math.abs(accumulated) < 8) return;
      const direction = accumulated > 0 ? 1 : -1;
      if (advance(direction, Math.abs(accumulated), false) === "inside") {
        accumulated = 0;
        return;
      }
      locked = true;
      accumulated = 0;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (!scroller.getClientRects().length) return;
      // Only when nothing else owns the keyboard: focus is on the page body or the landing itself.
      const active = document.activeElement;
      if (active && active !== document.body && !scroller.parentElement?.contains(active)) return;
      if (event.key === " " && active?.closest("button, a, [role=button]")) return;

      const page = scroller.clientHeight * 0.85;
      const down =
        event.key === "ArrowDown" ||
        event.key === "PageDown" ||
        (event.key === " " && !event.shiftKey);
      const up =
        event.key === "ArrowUp" || event.key === "PageUp" || (event.key === " " && event.shiftKey);
      if (down) advance(1, page, true);
      else if (up) advance(-1, page, true);
      else if (event.key === "Home") glideTo(slides()[0]?.start ?? 0);
      else if (event.key === "End") glideTo(slides().at(-1)?.end ?? scroller.scrollTop);
      else return;
      event.preventDefault();
    };

    // Anything that leaves the page between slides (scrollbar, focus, find-in-page, resize) settles.
    const settle = (duration = SETTLE_MS) => {
      if (animating || draggingScrollbar) return;
      const list = slides();
      const position = scroller.scrollTop;
      if (list.some((slide) => position >= slide.start - 1 && position <= slide.end + 1)) {
        return;
      }
      let target = position;
      let best = Infinity;
      for (const slide of list) {
        const edge = position < slide.start ? slide.start : slide.end;
        if (Math.abs(edge - position) < best) {
          best = Math.abs(edge - position);
          target = edge;
        }
      }
      glideTo(target, duration);
    };

    const onScroll = () => {
      if (animating) return;
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => settle(), 160);
    };

    const onPointerDown = (event: PointerEvent) => {
      // Presses right of the content box land on the scrollbar.
      const rect = scroller.getBoundingClientRect();
      if (event.clientX - rect.left >= scroller.clientWidth) draggingScrollbar = true;
    };
    const onPointerUp = () => {
      if (!draggingScrollbar) return;
      draggingScrollbar = false;
      settle();
    };

    const resizeObserver = new ResizeObserver(() => settle(0));
    resizeObserver.observe(scroller);
    resizeObserver.observe(root);

    const shell = scroller.parentElement!;
    shell.addEventListener("wheel", onWheel, { passive: false });
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("keydown", onKeyDown);

    return () => {
      cancelAnimationFrame(animation);
      window.clearTimeout(settleTimer);
      resizeObserver.disconnect();
      shell.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("keydown", onKeyDown);
      scroller.style.scrollBehavior = previousBehavior;
    };
  }, [rootRef]);
  return (index: number) => navigate.current(index);
}

// Fades and lifts `[data-reveal]` children into place, and starts `[data-lit]` paragraphs lighting
// word by word, the first time they enter the scroller.
function useReveal(rootRef: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.setAttribute("data-shown", "");
          observer.unobserve(entry.target);
        }
      },
      { root: findScrollParent(root), threshold: 0.25 },
    );
    for (const element of root.querySelectorAll("[data-reveal], [data-lit]"))
      observer.observe(element);
    return () => observer.disconnect();
  }, [rootRef]);
}

function Reveal({
  children,
  delay = 0,
  className,
}: {
  children: ReactNode;
  delay?: number;
  className?: string;
}) {
  return (
    <div
      data-reveal=""
      className={cn("landing-reveal", className)}
      style={{ "--reveal-delay": `${delay}ms` } as CSSProperties}
    >
      {children}
    </div>
  );
}

// Words light up in reading order once the paragraph is shown (see `.landing-lit` in globals.css).
function LitParagraph({
  text,
  delay = 0,
  className,
}: {
  text: string;
  delay?: number;
  className?: string;
}) {
  const words = text.split(" ");
  return (
    <p
      data-lit=""
      className={cn("landing-lit", className)}
      style={{ "--reveal-delay": `${delay}ms` } as CSSProperties}
    >
      {words.map((word, index) => (
        <span
          key={index}
          className="landing-lit-word"
          style={{ "--i": (index / words.length).toFixed(3) } as CSSProperties}
        >
          {word}{" "}
        </span>
      ))}
    </p>
  );
}

function Section({
  stage,
  chapter,
  children,
}: {
  stage: number;
  chapter: number;
  children: ReactNode;
}) {
  return (
    <section
      data-stage={stage}
      inert={stage !== chapter}
      tabIndex={-1}
      aria-label={chapters[stage]}
      className={cn(styles.section, stage % 2 === 1 && styles.right)}
    >
      <div className={styles.copy}>{children}</div>
    </section>
  );
}

function Eyebrow({ children }: { children: ReactNode }) {
  return (
    <p className={styles.eyebrow}>
      <span aria-hidden="true" />
      {children}
    </p>
  );
}

function ReviewActions() {
  return (
    <div className={styles.actions}>
      <Button asChild size="lg" className="group">
        <Link href="/?chat=1">
          Start a review
          <ArrowRight className="transition-transform motion-safe:group-hover:translate-x-1" />
        </Link>
      </Button>
      <Button asChild size="lg" variant="outline" className="bg-transparent">
        <Link href="/sample">
          <FileText />
          View sample
        </Link>
      </Button>
    </div>
  );
}

function TourHeader({ chapter, goTo }: { chapter: number; goTo: (index: number) => void }) {
  const { user } = useAuth();
  return (
    <header className={styles.header}>
      <button type="button" onClick={() => goTo(0)} aria-label="SignLoop home">
        <SignLoopWordmark className="max-sm:text-xl max-[359px]:text-lg" />
      </button>
      <nav className={styles.navigation} aria-label="Main">
        <button
          type="button"
          aria-current={chapter === 0 ? "page" : undefined}
          onClick={() => goTo(0)}
        >
          Overview
        </button>
        <button
          type="button"
          aria-current={chapter > 0 ? "page" : undefined}
          onClick={() => goTo(1)}
        >
          How it works
        </button>
        <Link href="/privacy">Privacy</Link>
      </nav>
      <div className="flex items-center gap-1 sm:gap-4">
        <ThemeToggle iconOnly />
        <Button variant="outline" asChild className="gap-2 bg-transparent px-4 max-[359px]:px-3">
          {user ? (
            <Link href="/dashboard" prefetch={false}>
              Workspace <ArrowUpRight />
            </Link>
          ) : (
            <a href="/sign-in">
              Sign in <ArrowUpRight />
            </a>
          )}
        </Button>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Open navigation"
              className="-mr-2 md:hidden"
            >
              <Menu />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem onSelect={() => goTo(0)} aria-current={chapter === 0 ? "page" : undefined}>
              <House aria-hidden /> Overview
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => goTo(1)} aria-current={chapter > 0 ? "page" : undefined}>
              <PanelsTopLeft aria-hidden /> How it works
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <Link href="/?chat=1"><ArrowRight aria-hidden /> Start a review</Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href="/sample">
                <FileText aria-hidden /> View sample
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href="/privacy"><ShieldCheck aria-hidden /> Privacy</Link>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}

// A single canvas sits behind all six scenes. Scrolling, paging and the chapter
// buttons drive the same fractional stage, including when the viewport resizes.
export function LandingHero() {
  const rootRef = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState(false);
  const { stageRef, chapter, viewportHeight } = useScrollStage(rootRef);
  const goTo = useSlideSnap(rootRef);
  useReveal(rootRef);
  const atEnd = chapter === lastChapter;
  // A scene's own "next" button turns inert with its scene, which would drop keyboard focus on the
  // page body; move focus to the scene it leads to once that scene is active.
  const focusOnArrival = useRef<number | null>(null);
  const advanceTo = (index: number) => {
    focusOnArrival.current = index;
    goTo(index);
  };
  useEffect(() => {
    const target = focusOnArrival.current;
    if (target === null) return;
    focusOnArrival.current = null;
    if (target !== chapter) return;
    rootRef.current
      ?.querySelector<HTMLElement>(`[data-stage="${chapter}"]`)
      ?.focus({ preventScroll: true });
  }, [chapter]);

  return (
    <main className={styles.tour}>
      <Constellation
        className={styles.canvas}
        stageRef={stageRef}
        interactionRef={rootRef}
        paused={paused}
      />
      <TourHeader chapter={chapter} goTo={goTo} />
      <div className={styles.viewport}>
        <div
          ref={rootRef}
          style={
            { "--landing-vh": viewportHeight ? `${viewportHeight}px` : undefined } as CSSProperties
          }
        >
          <Section chapter={chapter} stage={0}>
            <div className={styles.intro}>
              <Eyebrow>AI contract review</Eyebrow>
              <h1 className={styles.title}>
                Know what
                <br />
                you <em className="signature">sign.</em>
              </h1>
              <p className={styles.description}>
                Spot hidden risks, understand key terms, and get clear answers about your contracts
                in plain English.
              </p>
              <ReviewActions />
            </div>
          </Section>
          <Section chapter={chapter} stage={1}>
            <Reveal>
              <Eyebrow>The fine print</Eyebrow>
            </Reveal>
            <Reveal delay={60}>
              <h2 className={styles.heading}>
                What did you
                <br />
                just agree to?
              </h2>
            </Reveal>
            <LitParagraph
              className={styles.description}
              text="A renewal that rolls over automatically. A late fee that compounds every month. A way out that only works for the other side."
            />
            <Reveal delay={180}>
              <button className={styles.next} onClick={() => advanceTo(2)} type="button">
                See how it works <ArrowDown />
              </button>
            </Reveal>
          </Section>
          <Section chapter={chapter} stage={2}>
            <Reveal>
              <Eyebrow>01 / Documents</Eyebrow>
            </Reveal>
            <Reveal delay={60}>
              <h2 className={styles.heading}>
                Start with
                <br />
                the original.
              </h2>
            </Reveal>
            <Reveal delay={120}>
              <p className={styles.description}>
                Paste a clause into chat or sign in to upload a PDF, Word document, scan or photo.
                SignLoop flags pages it can’t read.
              </p>
            </Reveal>
            <Reveal delay={180}>
              <button type="button" onClick={() => advanceTo(3)} className={styles.next}>
                Explore the analysis <ArrowDown />
              </button>
            </Reveal>
          </Section>
          <Section chapter={chapter} stage={3}>
            <Reveal>
              <Eyebrow>02 / Analysis</Eyebrow>
            </Reveal>
            <Reveal delay={60}>
              <h2 className={styles.heading}>
                See what’s
                <br />
                at stake.
              </h2>
            </Reveal>
            <Reveal delay={120}>
              <p className={styles.description}>
                Review risks, payment terms and deadlines. Pick your side to see what you owe, what
                you’re owed and how you can exit.
              </p>
            </Reveal>
            <Reveal delay={180}>
              <Link href="/sample#before-you-sign" className={styles.next}>
                See sample findings <ArrowUpRight />
              </Link>
            </Reveal>
          </Section>
          <Section chapter={chapter} stage={4}>
            <Reveal>
              <Eyebrow>03 / Follow-up</Eyebrow>
            </Reveal>
            <Reveal delay={60}>
              <h2 className={styles.heading}>
                Ask about
                <br />
                any clause.
              </h2>
            </Reveal>
            <Reveal delay={120}>
              <p className={styles.description}>
                Ask a question in your own words. Check quotations against the contract, compare
                drafts and keep a record of what you’ve decided.
              </p>
            </Reveal>
            <Reveal delay={180}>
              <Link href="/?chat=1" className={styles.next}>
                Ask SignLoop <ArrowUpRight />
              </Link>
            </Reveal>
          </Section>
          <Section chapter={chapter} stage={5}>
            <Reveal>
              <Eyebrow>Get started</Eyebrow>
            </Reveal>
            <Reveal delay={60}>
              <h2 className={styles.heading}>
                Read it with
                <br />
                fresh eyes.
              </h2>
            </Reveal>
            <Reveal delay={120}>
              <p className={styles.description}>
                Try a temporary chat without an account, or explore a fictional agreement from
                either side.
              </p>
            </Reveal>
            <Reveal delay={180}>
              <ReviewActions />
            </Reveal>
          </Section>
        </div>
      </div>
      <footer className={styles.footer}>
        <button
          type="button"
          className={cn(styles.scroll, !atEnd && !paused && "landing-scroll-cue")}
          onClick={() => goTo(atEnd ? 0 : chapter + 1)}
        >
          <span>{atEnd ? <ArrowUp /> : <ArrowDown />}</span>
          {atEnd ? "Back to top" : "Scroll to explore"}
        </button>
        <nav aria-label="Tour chapters" className={styles.chapters}>
          <span>0{chapter + 1}</span>
          {chapters.map((name, index) => (
            <button
              key={name}
              type="button"
              aria-label={`Go to ${name}`}
              title={name}
              aria-current={chapter === index ? "step" : undefined}
              onClick={() => goTo(index)}
            />
          ))}
          <span>0{chapters.length}</span>
        </nav>
        <button
          type="button"
          className={styles.pause}
          aria-label={paused ? "Play animation" : "Pause animation"}
          onClick={() => setPaused(!paused)}
        >
          {paused ? <Play /> : <Pause />}
        </button>
      </footer>
    </main>
  );
}
