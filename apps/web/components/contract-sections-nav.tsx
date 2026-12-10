"use client";

import { Button } from "@/components/ui/button";
import {
  followSectionLink,
  useContractSectionDisclosure,
} from "@/components/contract-section-disclosure";
import {
  isCollapsibleSection,
  type ContractSectionLink,
} from "@/lib/contract-sections";

/**
 * "Contract sections": in-page links to the sections the page renders (`contractSectionLinks`), in
 * page order, between the page's header and its first section. A link opens its section if it is
 * collapsed, scrolls to it as any fragment link does, and moves focus to it, so keyboard and
 * screen-reader users continue reading from there. Beside it, when the page has collapsible cards
 * (and a `ContractSectionDisclosureProvider`), one ghost button opens them all ("Expand all") or,
 * once all are open, closes them all ("Collapse all").
 */
export function ContractSectionsNav({ links }: { links: readonly ContractSectionLink[] }) {
  const disclosure = useContractSectionDisclosure();
  if (!links.length) return null;
  const collapsible = links.flatMap((link) => (isCollapsibleSection(link.key) ? [link.key] : []));
  const allOpen = disclosure ? collapsible.every((key) => disclosure.isOpen(key)) : true;
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-5 gap-y-2">
      <nav aria-label="Contract sections">
        <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
          {links.map((link) => (
            <li key={link.id}>
              <a
                href={`#${link.id}`}
                // The browser still follows the link, which scrolls to the section and updates the URL.
                onClick={() => followSectionLink(disclosure, link.id)}
                className="inline-flex min-h-8 items-center text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {link.label}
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
          className="shrink-0"
          onClick={() => disclosure.setAll(!allOpen)}
        >
          {allOpen ? "Collapse all" : "Expand all"}
        </Button>
      ) : null}
    </div>
  );
}
