/** PostgreSQL JSONB requires well-formed Unicode. Never split a surrogate
 * pair while bounding provider input, a checkpoint or user-visible feedback. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\ud800-\udbff]/.test(text[max - 1] ?? "") ? max - 1 : max;
  return text.slice(0, end);
}

export const storableText = (text: string) =>
  !text.includes("\0") && !/\p{Cs}/u.test(text);
