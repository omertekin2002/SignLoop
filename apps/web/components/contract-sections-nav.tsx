"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronsDownUp, ChevronsUpDown, ChevronDown, List } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  followSectionLink,
  useContractSectionDisclosure,
} from "@/components/contract-section-disclosure";
import { isCollapsibleSection, type ContractSectionLink } from "@/lib/contract-sections";
import { cn } from "@/lib/utils";

// The links are in reading order. Mark the last section to pass the top of
// the viewport, or the last one on reaching the bottom of a long report.
function useCurrentSection(links: readonly ContractSectionLink[]) {
  const [current, setCurrent] = useState(links[0]?.id);
  useEffect(() => {
    if (!links.length) return;
    const reverseOrder = [...links].reverse();
    let frame = 0;
    const update = () => {
      frame = 0;
      const atEnd =
        window.scrollY > 0 &&
        window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
      const threshold = Math.max(84, window.innerHeight * 0.24);
      const active = atEnd
        ? links.at(-1)
        : reverseOrder.find(({ id }) => {
            const section = document.getElementById(id);
            return section && section.getBoundingClientRect().top <= threshold;
          });
      // Several short sections may share the last viewport, or one row (the compact party and
      // jurisdiction cards). Keep the link the reader followed selected while its target holds
      // focus there.
      const target = document.activeElement;
      const targetTop = target?.getBoundingClientRect().top ?? -1;
      const focused =
        target && targetTop >= 0 && (atEnd || targetTop <= threshold)
          ? links.find(({ id }) => id === target.id)
          : undefined;
      setCurrent(focused?.id ?? active?.id ?? links[0]?.id);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    document.addEventListener("focusin", schedule);
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      document.removeEventListener("focusin", schedule);
      cancelAnimationFrame(frame);
    };
  }, [links]);
  return current;
}

export function ContractLayout({
  links,
  children,
}: {
  links: readonly ContractSectionLink[];
  children: ReactNode;
}) {
  return (
    <div className="contract-layout">
      <ContractSectionsNav links={links} />
      <div className="min-w-0 space-y-4">{children}</div>
    </div>
  );
}

export function ContractSectionsNav({ links }: { links: readonly ContractSectionLink[] }) {
  const disclosure = useContractSectionDisclosure();
  const current = useCurrentSection(links);
  const [mobileOpen, setMobileOpen] = useState(false);
  const menuId = useId();
  const controls = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!mobileOpen) return;
    // When the bar first comes into view it can be near the bottom of the phone.
    // Make space below it for the menu without moving the report under a sticky bar.
    if (
      controls.current &&
      controls.current.getBoundingClientRect().bottom > window.innerHeight * 0.4
    ) {
      controls.current.scrollIntoView({ block: "start" });
    }
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !controls.current?.contains(event.target)) {
        setMobileOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMobileOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [mobileOpen]);

  if (!links.length) return null;
  const collapsible = links.flatMap((link) => (isCollapsibleSection(link.key) ? [link.key] : []));
  const allOpen = disclosure ? collapsible.every((key) => disclosure.isOpen(key)) : true;
  return (
    <div
      ref={controls}
      className="sticky top-0 z-20 flex w-full min-w-0 flex-wrap items-center justify-between gap-y-2 self-start bg-background py-2 max-lg:border-b lg:top-5 lg:max-h-[calc(100dvh-2.5rem)] lg:overflow-y-auto lg:overscroll-contain lg:py-0 lg:pr-1"
    >
      <div className="hidden w-full items-center gap-2 border-b px-2 pb-3 pt-2 text-[13px] font-medium text-muted-foreground lg:flex">
        <List className="size-4" aria-hidden="true" /> Sections
      </div>
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        className="px-3 lg:hidden"
        aria-expanded={mobileOpen}
        aria-controls={menuId}
        onClick={() => setMobileOpen(!mobileOpen)}
      >
        <List /> Sections <ChevronDown className={cn(mobileOpen && "rotate-180")} />
      </Button>
      <nav
        aria-label="Contract sections"
        id={menuId}
        className={cn(
          "w-full max-lg:absolute max-lg:inset-x-0 max-lg:top-full max-lg:max-h-[60dvh] max-lg:overflow-y-auto max-lg:overscroll-contain max-lg:menu-surface max-lg:mt-1 max-lg:p-1 lg:block",
          !mobileOpen && "hidden",
        )}
      >
        <ul className="grid gap-0.5">
          {links.map(({ id, label }, index) => (
            <li key={id}>
              <a
                href={`#${id}`}
                aria-current={id === current ? "location" : undefined}
                onClick={() => {
                  followSectionLink(disclosure, id);
                  setMobileOpen(false);
                }}
                className={cn(
                  "relative flex min-h-11 items-baseline gap-3 rounded-md px-3 py-2.5 text-[14px] leading-5 transition-colors focus-visible:outline-offset-[-2px] lg:min-h-9 lg:py-2",
                  id === current
                    ? "bg-secondary font-medium text-foreground before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:bg-primary-text"
                    : "text-subtle-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                <span
                  className={cn("font-mono text-caption tabular-nums before:content-[attr(data-number)]", id === current ? "text-primary-text" : "text-muted-foreground")}
                  data-number={String(index + 1).padStart(2, "0")}
                  aria-hidden="true"
                />
                {label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      {disclosure && collapsible.length ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="gap-2 px-3 text-subtle-foreground lg:mt-1 lg:h-9 lg:w-full lg:justify-start"
          onClick={() => disclosure.setAll(!allOpen)}
        >
          {allOpen ? <ChevronsDownUp /> : <ChevronsUpDown />}
          {allOpen ? "Collapse all" : "Expand all"}
        </Button>
      ) : null}
    </div>
  );
}
