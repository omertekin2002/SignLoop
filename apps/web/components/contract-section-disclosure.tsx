"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import {
  COLLAPSIBLE_SECTION_DEFAULTS,
  type CollapsibleSectionKey,
} from "@/lib/contract-sections";

/** The attribute a collapsible card's root carries, naming its section, with `data-state`. */
export const COLLAPSIBLE_SECTION_ATTRIBUTE = "data-collapsible-section";

type OpenSections = Record<CollapsibleSectionKey, boolean>;

type ContractSectionDisclosure = {
  isOpen: (key: CollapsibleSectionKey) => boolean;
  setOpen: (key: CollapsibleSectionKey, open: boolean) => void;
  /** Opens (true) or collapses (false) every collapsible card: Expand all and Collapse all. */
  setAll: (open: boolean) => void;
  /**
   * For a click on an in-page link: opens the card holding the element with this id, at once, so
   * the browser's own jump that follows the click finds it on screen. Returns the element, if any.
   */
  reveal: (id: string) => HTMLElement | null;
  /**
   * Opens the card holding the address's fragment target, then scrolls to and focuses that target,
   * when the browser could not (it was collapsed). Each fragment is handled once: a collapsible card
   * calls this as it mounts, since the contract page renders its cards only once data arrives.
   */
  openFromHash: () => void;
};

const DisclosureContext = createContext<ContractSectionDisclosure | null>(null);

/** The page's open and closed cards, or null where no `ContractSectionDisclosureProvider` is above. */
export function useContractSectionDisclosure(): ContractSectionDisclosure | null {
  return useContext(DisclosureContext);
}

/** The collapsible card holding `element` (or being it), and whether that card is closed. */
function holdingCard(element: HTMLElement | null) {
  const card = element?.closest<HTMLElement>(`[${COLLAPSIBLE_SECTION_ATTRIBUTE}]`);
  const key = card?.getAttribute(COLLAPSIBLE_SECTION_ATTRIBUTE);
  if (!card || !key || !Object.hasOwn(COLLAPSIBLE_SECTION_DEFAULTS, key)) return null;
  return {
    key: key as CollapsibleSectionKey,
    closed: card.getAttribute("data-state") === "closed",
  };
}

function hashTargetId(hash: string): string | null {
  if (hash.length < 2) return null;
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return hash.slice(1);
  }
}

/**
 * Which of the contract page's (or `/sample`'s) reference cards are open, shared by the cards, the
 * "Contract sections" nav and its Expand all button, and Before you sign's finding links, so a jump
 * always opens its target. The state lives only here: nothing is stored, and the address changes
 * only as the browser follows a link. It also opens the card holding the fragment the page loads
 * with, or a later `hashchange` names.
 */
export function ContractSectionDisclosureProvider({ children }: { children: ReactNode }) {
  const [open, setOpenSections] = useState<OpenSections>({ ...COLLAPSIBLE_SECTION_DEFAULTS });
  // The fragment target to scroll to and focus once the card holding it has rendered open.
  const pending = useRef<string | null>(null);
  // The last fragment handled, so a card mounting again does not jump back to it.
  const handledHash = useRef<string | null>(null);

  const setOpen = useCallback((key: CollapsibleSectionKey, value: boolean) => {
    setOpenSections((current) => (current[key] === value ? current : { ...current, [key]: value }));
  }, []);

  const setAll = useCallback((value: boolean) => {
    setOpenSections((current) => {
      const next = { ...current };
      for (const key of Object.keys(next) as CollapsibleSectionKey[]) next[key] = value;
      return next;
    });
  }, []);

  const reveal = useCallback(
    (id: string) => {
      const target = document.getElementById(id);
      const card = holdingCard(target);
      if (card?.closed) flushSync(() => setOpen(card.key, true));
      return target;
    },
    [setOpen],
  );

  const openFromHash = useCallback(() => {
    const hash = window.location.hash;
    const id = hashTargetId(hash);
    if (!id || handledHash.current === hash) return;
    const target = document.getElementById(id);
    // Not rendered yet: the card that holds it tries again as it mounts.
    if (!target) return;
    handledHash.current = hash;
    const card = holdingCard(target);
    // An open card's target was already in reach of the browser's own jump.
    if (!card?.closed) return;
    pending.current = id;
    setOpen(card.key, true);
  }, [setOpen]);

  useEffect(() => {
    if (!pending.current) return;
    const target = document.getElementById(pending.current);
    // This runs on mount too, after the cards' own effects asked to open; wait for that render.
    if (holdingCard(target)?.closed) return;
    pending.current = null;
    target?.scrollIntoView({ block: "start" });
    target?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    openFromHash();
    const onHashChange = () => {
      handledHash.current = null;
      openFromHash();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [openFromHash]);

  const value = useMemo<ContractSectionDisclosure>(
    () => ({
      isOpen: (key) => open[key],
      setOpen,
      setAll,
      reveal,
      openFromHash,
    }),
    [open, setOpen, setAll, reveal, openFromHash],
  );

  return <DisclosureContext.Provider value={value}>{children}</DisclosureContext.Provider>;
}

/**
 * Follows an in-page link to `id` from a click: opens the card holding it (if collapsed) before the
 * browser's own jump, and moves focus to it, so keyboard and screen-reader users continue reading
 * from there. Works without a provider too, where nothing is collapsed.
 */
export function followSectionLink(
  disclosure: ContractSectionDisclosure | null,
  id: string,
): void {
  const target = disclosure ? disclosure.reveal(id) : document.getElementById(id);
  target?.focus({ preventScroll: true });
}
