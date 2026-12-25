import { useCallback } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { forgetPush } from "@/lib/push-client";

/** Signs out, after ending this browser's notifications while the session can still do that. */
export function useSignOut() {
  const { signOut } = useAuth();
  return useCallback(async () => {
    await forgetPush();
    await signOut({ returnTo: `${window.location.origin}/` });
  }, [signOut]);
}
