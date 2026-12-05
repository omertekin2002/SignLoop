"use client";

import type { ContractSectionLink } from "@/lib/contract-sections";

/**
 * "Contract sections": in-page links to the sections the page renders (`contractSectionLinks`), in
 * page order, between the page's header and its first section. A link scrolls to its section as any
 * fragment link does, and also moves focus to the section, so keyboard and screen-reader users
 * continue reading from there.
 */
export function ContractSectionsNav({ links }: { links: readonly ContractSectionLink[] }) {
  if (!links.length) return null;
  return (
    <nav aria-label="Contract sections">
      <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
        {links.map((link) => (
          <li key={link.id}>
            <a
              href={`#${link.id}`}
              // The browser still follows the link, which scrolls to the section and updates the URL.
              onClick={() => document.getElementById(link.id)?.focus({ preventScroll: true })}
              className="inline-flex min-h-8 items-center text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {link.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
