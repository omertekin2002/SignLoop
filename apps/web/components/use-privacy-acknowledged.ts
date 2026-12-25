"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { hasPrivacyConsent, PRIVACY_CONSENT_EVENT } from "@/lib/privacy-consent";

/** Whether this person has accepted the privacy notice; false until sign-in is known. */
export function usePrivacyAcknowledged(): boolean {
  const { loading, user } = useAuth();
  const [acknowledged, setAcknowledged] = useState(false);
  useEffect(() => {
    if (loading) {
      setAcknowledged(false);
      return;
    }
    const sync = () => setAcknowledged(hasPrivacyConsent(user?.id));
    sync();
    window.addEventListener(PRIVACY_CONSENT_EVENT, sync);
    return () => window.removeEventListener(PRIVACY_CONSENT_EVENT, sync);
  }, [loading, user?.id]);
  return acknowledged;
}
