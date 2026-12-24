// Whether someone is at this page. A page may be left open and visible for days, and every question it
// asks wakes the database for about five minutes, so repeated reads stop once nobody has been there for
// a while, and go on at the first sign of life.

/** How long after the last input repeated reads go on. See docs/agent-loop-capacity.md. */
export const AWAY_MS = 20 * 60_000;

const INPUT = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "focus"] as const;
/** `returned`: they came back to this window, from another one or another tab. */
type Listener = (returned: boolean) => void;
const listeners = new Set<Listener>();
let last = Date.now();
let watching = false;

const input = ({ type, target, currentTarget }: Event) => {
  if (document.visibilityState !== "visible") return;
  last = Date.now();
  const returned = type === "visibilitychange" || (type === "focus" && target === currentTarget);
  for (const listener of [...listeners]) listener(returned);
};

/**
 * Calls back at every sign of life: input, focus, or the page being shown again. Called often, so do
 * little unless something waits for it.
 */
export function onPresence(listener: Listener): () => void {
  if (!watching) {
    watching = true;
    last = Date.now();
    for (const type of INPUT) window.addEventListener(type, input, { passive: true, capture: true });
    document.addEventListener("visibilitychange", input);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    // A component that only subscribes again, as after an answer, is no sign of anyone.
    queueMicrotask(() => {
      if (listeners.size || !watching) return;
      watching = false;
      for (const type of INPUT) window.removeEventListener(type, input, { capture: true });
      document.removeEventListener("visibilitychange", input);
    });
  };
}

/** Whether a read this far ahead would find nobody here, if nobody comes back before. */
export const awayIn = (ms: number) =>
  watching && Date.now() + ms - last > AWAY_MS;
