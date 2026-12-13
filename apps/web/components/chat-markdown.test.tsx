import { describe, expect, it } from "vitest";
import { Lexer, marked } from "marked";
import { normalizeAssistantMarkdown } from "@/lib/assistant-markdown";
import {
  MarkdownBlockSplitter,
  parseMarkdownIntoBlocks,
} from "./chat-markdown";

/** The split before block-only lexing: `marked.lexer` with its inline pass. */
function lexerBlocks(markdown: string): string[] {
  if (!markdown) return [];
  if (/^ {0,3}\[[^\]\n]+\]:/m.test(markdown)) return [markdown];
  return marked
    .lexer(markdown)
    .map((token) => token.raw)
    .filter((raw) => raw.trim().length > 0);
}

function expected(raw: string): string[] {
  return parseMarkdownIntoBlocks(normalizeAssistantMarkdown(raw));
}

const SNIPPETS = [
  "Plain paragraph with **bold** and `code`.",
  "Second line of the same paragraph",
  "# Heading",
  "Setext heading\n===",
  "Another\n---",
  "- item one\n- item two",
  "- loose item\n\n- next loose item",
  "  indented continuation of a list item",
  "1. first\n2. second",
  "3",
  "3. third after a gap",
  "* star bullet",
  "-",
  "> quoted text\n> more quote",
  "> quote with lazy\ncontinuation",
  "```ts\nconst a = 1;\n\nconst b = 2;\n```",
  "```\nunclosed fence\n\nstill code",
  "~~~\ntilde fence\n\n~~~",
  "- ```\n  fenced in a list\n\n  ```",
  "    indented code\n\n    more code",
  "| a | b |\n| - | - |\n| 1 | 2 |",
  "<div>\nhtml block\n</div>",
  "<script>\nlet x = 1;\n\nlet y = 2;\n</script>",
  "<!-- comment\n\nstill comment -->",
  "$$\nx^2\n\ny^2\n$$",
  "Inline \\(x + y\\) math and display \\[a = b\\]",
  "A \\[ display that\nspans lines \\] here",
  "line<br>break and <br/> another",
  "``double `tick` span``",
  "a ` stray backtick",
  "***",
  "Text with a colon: here",
  "Tabs\tinside\ttext",
  "Carriage\r\nreturns\r\nhere",
  "Unicode é 😀 and   separators",
  "![image](data:image/png;base64,AAAA)",
  "[link](https://example.com)",
];
const DEFINITION_SNIPPETS = [
  "[ref]: https://example.com",
  "Footnote[^1]\n\n[^1]: The note.",
  "[multi\nline]: /url",
];
const SEPARATORS = ["\n", "\n\n", "\n\n\n", "\n \n", "\n\t\n", "\n  \n\n"];

/** A small deterministic PRNG so failures reproduce. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function document(seed: number, pool: readonly string[]): string {
  const next = random(seed);
  const parts: string[] = [];
  const count = 4 + Math.floor(next() * 10);
  for (let index = 0; index < count; index += 1) {
    parts.push(pool[Math.floor(next() * pool.length)]!);
    parts.push(SEPARATORS[Math.floor(next() * SEPARATORS.length)]!);
  }
  return parts.join("");
}

function streamAndCompare(text: string, step: (index: number) => number) {
  const splitter = new MarkdownBlockSplitter();
  for (let end = 0; end <= text.length; end += step(end)) {
    const prefix = text.slice(0, end);
    expect(splitter.split(prefix), JSON.stringify(prefix)).toEqual(
      expected(prefix),
    );
  }
  expect(splitter.split(text)).toEqual(expected(text));
}

describe("parseMarkdownIntoBlocks", () => {
  it("returns the same blocks as marked.lexer with its inline pass", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const markdown = normalizeAssistantMarkdown(
        document(seed, [...SNIPPETS, ...DEFINITION_SNIPPETS]),
      );
      expect(parseMarkdownIntoBlocks(markdown)).toEqual(lexerBlocks(markdown));
    }
  });
});

describe("MarkdownBlockSplitter", () => {
  it("matches a whole-message split at every streamed character", () => {
    for (let seed = 1; seed <= 40; seed += 1)
      streamAndCompare(document(seed, SNIPPETS), () => 1);
  });

  it("matches a whole-message split for uneven streamed chunks", () => {
    for (let seed = 100; seed <= 160; seed += 1) {
      const next = random(seed * 7);
      streamAndCompare(document(seed, SNIPPETS), () => 1 + Math.floor(next() * 12));
    }
  });

  it("falls back to one block once a reference definition appears", () => {
    for (let seed = 200; seed <= 230; seed += 1)
      streamAndCompare(
        document(seed, [...SNIPPETS, ...DEFINITION_SNIPPETS]),
        () => 3,
      );
  });

  it("starts over when the text is rewritten rather than extended", () => {
    const splitter = new MarkdownBlockSplitter();
    const first = "One paragraph.\n\nTwo paragraph.\n\nThree";
    expect(splitter.split(first)).toEqual(expected(first));
    const rewritten = "# Different\n\nText entirely.\n\n- list";
    expect(splitter.split(rewritten)).toEqual(expected(rewritten));
    expect(splitter.split("")).toEqual([]);
  });

  it("only lexes and normalizes the unsettled tail while streaming", () => {
    const paragraphs = Array.from(
      { length: 200 },
      (_, index) => `Paragraph ${index} with some **text** and \\(x_${index}\\).`,
    );
    const text = paragraphs.join("\n\n");
    // Measure the input of every block lex during a streamed reply.
    const original = Lexer.prototype.blockTokens;
    const sizes: number[] = [];
    Lexer.prototype.blockTokens = function (
      this: Lexer,
      src: string,
      tokens?: Parameters<typeof original>[1],
      clipped?: boolean,
    ) {
      // Lists and blockquotes lex their contents with blockTokens too; only count top-level calls.
      if (tokens === undefined) sizes.push(src.length);
      return original.call(this, src, tokens, clipped);
    } as typeof original;
    try {
      const splitter = new MarkdownBlockSplitter();
      let blocks: string[] = [];
      for (let end = 0; end <= text.length; end += 7)
        blocks = splitter.split(text.slice(0, end));
      blocks = splitter.split(text);
      const streamed = sizes.slice(-50);
      expect(blocks).toEqual(expected(text));
      // Without settling, the last lexes would cover the whole reply (~12k characters).
      expect(Math.max(...streamed)).toBeLessThan(400);
    } finally {
      Lexer.prototype.blockTokens = original;
    }
  });
});
