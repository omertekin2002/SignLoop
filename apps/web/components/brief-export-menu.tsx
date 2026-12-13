"use client";

import { ChevronDown, Download, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useDownloadBrief, type BriefSource } from "@/components/download-brief";
import { usePrintBrief } from "@/components/print-brief";

/**
 * The decision brief's outline **Export** menu (Download brief, Print brief), shared by the contract
 * page's header and `/sample`. It renders nothing until the brief would render.
 *
 * The printed brief is portalled from here into <body>, outside the menu, so it is mounted for
 * Ctrl/Cmd+P whether or not the menu is open.
 */
export function BriefExportMenu({ brief }: { brief: BriefSource }) {
  const download = useDownloadBrief(brief);
  const { print, brief: printedBrief } = usePrintBrief(brief);

  return (
    <>
      {/* Not modal: a modal menu hides the page from assistive technology (aria-hidden) while its
          controls stay focusable, which axe reports. */}
      {download && print ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">
              <Download aria-hidden />
              Export
              <ChevronDown className="text-muted-foreground" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" collisionPadding={16} className="w-52">
            <DropdownMenuLabel>Decision brief</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={download}>
              <Download aria-hidden />
              Download brief
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={print}>
              <Printer aria-hidden />
              Print brief
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {printedBrief}
    </>
  );
}
