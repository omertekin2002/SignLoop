// Which figures of an answer were printed by the reply's own program. That says where a figure comes
// from, never that it is right: a program can print any number. So they are labelled "In the output".

const NUMBER = /\d{1,3}(?:[.,\u00a0\u202f ]\d{3})+(?:[.,]\d+)?|\d+[.,]\d+|\d{4,}/g;

/** The value of a written number, in either convention: 1,234.50 and 1.234,50. */
function valueOf(raw: string): { value: number; decimals: number } {
  const text = raw.replace(/[\u00a0\u202f ]/g, "");
  const last = Math.max(text.lastIndexOf("."), text.lastIndexOf(","));
  const kinds = new Set(text.replace(/\d/g, ""));
  const after = last < 0 ? 0 : text.length - last - 1;
  // One kind of mark before exactly three digits groups them, except in 0.125.
  const isDecimal =
    last >= 0 && (kinds.size > 1 || (text.split(text[last]!).length === 2 && (after !== 3 || /^0?[.,]/.test(text))));
  const digits = (part: string) => part.replace(/[.,]/g, "");
  return isDecimal
    ? { value: Number(`${digits(text.slice(0, last))}.${text.slice(last + 1)}`), decimals: after }
    : { value: Number(digits(text)), decimals: 0 };
}

/** Prose without code, links' addresses and headings' numbers. */
const prose = (markdown: string) =>
  markdown.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/`[^`\n]*`/g, " ").replace(/\]\([^)\n]*\)/g, "] ").replace(/https?:\/\/\S+/g, " ");

const isYear = (raw: string) => /^(?:19|20)\d\d$/.test(raw);

export function figuresInOutput(answer: string, outputs: readonly string[]): string[] {
  const text = prose(answer);
  const found = [...new Set(text.match(NUMBER) ?? [])].filter((raw) => !isYear(raw));
  if (!found.length) return [];
  const printed = [...new Set(outputs.join("\n").match(/\d[\d.,]*\d|\d/g) ?? [])].flatMap((raw) => [
    valueOf(raw).value,
    // Programs write 1.125 for one and an eighth.
    ...(/^\d+\.\d+$/.test(raw) ? [Number(raw)] : []),
  ]);
  return found.filter((raw) => {
    const { value, decimals } = valueOf(raw);
    const scale = 10 ** decimals;
    return printed.some((other) => Math.round(other * scale) === Math.round(value * scale) && (other !== 0 || value === 0));
  });
}
