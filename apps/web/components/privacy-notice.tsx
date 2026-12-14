"use client";

import { ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  acknowledgePrivacyConsent,
  hasPrivacyConsent,
} from "@/lib/privacy-consent";

export function PrivacyNotice() {
  const { loading, user } = useAuth();
  const isLoaded = !loading;
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  // Reading the tour, sample or policy sends nothing to a model. Ask before entering
  // the workspace, including a temporary chat opened directly from a shared draft.
  const params = useSearchParams();
  const isPublicReading =
    (pathname === "/" &&
      params.get("chat") !== "1" &&
      !params.get("q")?.trim()) ||
    pathname === "/sample" ||
    pathname.startsWith("/sign-in") ||
    pathname.startsWith("/sign-up") ||
    pathname === "/privacy";

  useEffect(() => {
    if (!isLoaded || isPublicReading) {
      setOpen(false);
      return;
    }

    setOpen(!hasPrivacyConsent(user?.id));
  }, [isPublicReading, isLoaded, user?.id]);

  const handleAcknowledge = () => {
    acknowledgePrivacyConsent(user?.id);
    setOpen(false);
  };

  if (!isLoaded) return null;

  return (
    <AlertDialog open={open}>
      <AlertDialogContent className="max-h-[90dvh] gap-6 overflow-y-auto">
        <AlertDialogHeader className="space-y-3 text-left">
          <AlertDialogTitle className="flex items-center gap-2.5">
            <ShieldCheck
              className="size-5 shrink-0 text-primary-text"
              aria-hidden
            />
            SignLoop Privacy Notice
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3">
              <p>
                SignLoop sends your messages and document content to third-party
                AI providers. This includes temporary chats.
              </p>
              {user ? (
                <p>
                  While you’re signed in, chat can also send your stored analyses,
                  contract notes and decisions to AI providers. In a saved chat,
                  you approve each proposed contract change before it runs.
                </p>
              ) : null}
              <p>
                Providers may store, process or publish your prompts and
                responses, or use them to train models.
              </p>
              <p className="rounded-md bg-muted px-3 py-2.5 font-medium text-foreground">
                Remove personal and sensitive information before sharing
                anything.
              </p>
              <Link
                href="/privacy"
                className="inline-block text-[13px] text-subtle-foreground underline underline-offset-4 hover:text-foreground"
              >
                Read the privacy policy
              </Link>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="gap-y-2">
          <AlertDialogCancel asChild>
            <Link href="/">Back to home</Link>
          </AlertDialogCancel>
          <AlertDialogAction onClick={handleAcknowledge}>
            I Understand and Accept
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
