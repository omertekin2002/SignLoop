import type { RunAction } from "../types";

export const messages = {
  login: "The page needs sign-in or permission. The browser cannot sign in.",
  redirect:
    "The public page redirected. Only the exact permitted address can be read.",
  navigation:
    "The page changed address or opened another frame. Only the requested page can be captured.",
  oversize: "The screenshot exceeded 512 KiB. No observation was saved.",
  control:
    "The selected billing option could not be confirmed. No observation was saved.",
  unstable: "The page changed during capture. No observation was saved.",
  unavailable:
    "The isolated browser did not return a verified view. Request a new view or report the gap.",
  refused: "This browser request is outside the permitted scope.",
  limit:
    "The daily limit for isolated sessions has been reached. It resets at 00:00 UTC.",
};

/** Expose only known barriers. Never include raw page text or operator data. */
export function browserBarrier(actions: RunAction[], goalVersion: number) {
  const failed = [...actions]
    .reverse()
    .find(
      (a) =>
        a.tool === "browse_page" &&
        a.goalVersion === goalVersion &&
        a.state === "failed",
    );
  const result = failed?.result;
  return result && typeof result === "object" && "error" in result
    ? Object.values(messages).find((message) => message === result.error)
    : undefined;
}
