// Characters that change how text looks without being seen: direction overrides, zero-width and tag
// characters, controls. A model could use them to show one thing and mean another, or to carry data.
// Imports nothing.

// Line breaks, tabs and the joiner inside one emoji are what they look like.
const HIDDEN =
  /(?!\r?\n|\t|(?<=\p{Extended_Pictographic}[\ufe0f\p{Emoji_Modifier}]?)\u200d(?=\p{Extended_Pictographic}))[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{e0100}-\u{e01ef}]/gu;

export const hasHiddenText = (text: string): boolean =>
  text.search(HIDDEN) >= 0 || /[\ufe00-\ufe0f]{2}/u.test(text);

/** The same value with every hidden character spelled out, for a card its owner reads. */
export function revealHidden<T>(value: T): T {
  if (typeof value === "string")
    return value.replace(
      HIDDEN,
      (character) =>
        `⟨U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`,
    ) as T;
  if (Array.isArray(value)) return value.map(revealHidden) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, revealHidden(item)]),
    ) as T;
  return value;
}
