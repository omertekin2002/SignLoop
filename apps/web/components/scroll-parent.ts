/**
 * Nearest ancestor that scrolls vertically; both the canvas and tour share this viewport. Its own
 * module, so the tour can find it without loading the canvas code.
 */
export function findScrollParent(element: HTMLElement): HTMLElement | null {
  let current = element.parentElement;
  while (current) {
    const { overflowY } = getComputedStyle(current);
    if (overflowY === "auto" || overflowY === "scroll") return current;
    current = current.parentElement;
  }
  return null;
}
