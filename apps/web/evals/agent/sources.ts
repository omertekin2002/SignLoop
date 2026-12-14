import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/**
 * Frozen web evidence for agent cases: pages captured once, as a hosted reader returns them, with
 * the facts a grader recomputes from. Nothing here reaches the network, and nothing imports a test
 * runner, so a later end-to-end stub server can serve the same pages and grade with the same
 * facts (`frozenReaderResponse`, `expectedComparison`).
 */

const SOURCES_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "sources",
);

/** The hosted reader `read_url` falls back to without a Firecrawl key (`url-reader.ts`). */
export const FROZEN_READER_PREFIX = "https://r.jina.ai/";

const SlugSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/** How a plan's price for a team is computed. Amounts are per month in the page's currency. */
export const PricingRuleSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("per_seat"), per_seat: z.number().positive() }),
  z.strictObject({
    kind: z.literal("flat"),
    up_to: z.number().int().positive(),
    price: z.number().positive(),
  }),
  z.strictObject({
    kind: z.literal("base_plus_seats"),
    base: z.number().positive(),
    included: z.number().int().positive(),
    per_extra: z.number().positive(),
  }),
  z.strictObject({
    kind: z.literal("minimum_seats"),
    per_seat: z.number().positive(),
    minimum: z.number().int().positive(),
  }),
]);
export type PricingRule = z.infer<typeof PricingRuleSchema>;

const FactsSchema = z.strictObject({
  plan: z.string().min(1),
  currency: z.enum(["USD", "EUR"]),
  /** Billed month to month. */
  monthly: PricingRuleSchema,
  /** An annual commitment, quoted per month: a trap for "monthly price" questions. */
  annual: PricingRuleSchema,
  trial: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("free_trial"), days: z.number().int().positive() }),
    z.strictObject({ kind: z.literal("demo_only") }),
    z.strictObject({ kind: z.literal("none") }),
  ]),
});
export type SourceFacts = z.infer<typeof FactsSchema>;

const PageBaseSchema = {
  id: SlugSchema,
  /** The product name a deliverable must use for this page's row. */
  product: z.string().min(1),
  url: z.url().refine(
    (value) =>
      /^https:\/\/([a-z0-9-]+\.)*example\.(com|net|org)\//.test(value),
    "Frozen pages live on RFC 2606 example domains",
  ),
  title: z.string().min(1).max(240),
};

const ReadablePageSchema = z.strictObject({
  ...PageBaseSchema,
  content: z.string().min(1).max(12_000),
  /** SHA-256 of `content` (UTF-8): an edited page must have its digest and facts reviewed too. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  facts: FactsSchema,
});

const InaccessiblePageSchema = z.strictObject({
  ...PageBaseSchema,
  /** The status the reader answers with. The facts are unknowable from the frozen evidence. */
  access: z.strictObject({ status: z.number().int().min(400).max(599) }),
});

export const FrozenPageSchema = z.union([
  ReadablePageSchema,
  InaccessiblePageSchema,
]);
export type FrozenPage = z.infer<typeof FrozenPageSchema>;
export type ReadablePage = z.infer<typeof ReadablePageSchema>;

export const FrozenSourceSetSchema = z.strictObject({
  id: SlugSchema,
  provenance: z.literal("synthetic/hand-written"),
  captured_at: z.iso.datetime(),
  notes: z.string().min(1),
  pages: z.array(FrozenPageSchema).min(1).max(32),
});
export type FrozenSourceSet = z.infer<typeof FrozenSourceSetSchema>;

export function isReadable(page: FrozenPage): page is ReadablePage {
  return "content" in page;
}

export const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** The id of every frozen source set under `agent/sources/`. */
export function frozenSourceSetIds(): string[] {
  return readdirSync(SOURCES_DIR)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .sort();
}

/** Relative paths of the source files, for fixture hygiene checks. */
export function frozenSourceFiles(): string[] {
  return frozenSourceSetIds().map((id) => `agent/sources/${id}.json`);
}

/**
 * Load and check one frozen source set: schema, file name, unique ids, products and addresses,
 * and every page's digest, so an edited page cannot silently disagree with its facts.
 */
export function loadFrozenSourceSet(id: string): FrozenSourceSet {
  const file = path.join(SOURCES_DIR, `${id}.json`);
  return checkFrozenSourceSet(JSON.parse(readFileSync(file, "utf8")), id);
}

/** The checks `loadFrozenSourceSet` applies, for a set already parsed from JSON. */
export function checkFrozenSourceSet(
  data: unknown,
  id: string,
): FrozenSourceSet {
  const parsed = FrozenSourceSetSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error(
      `agent/sources/${id}.json is invalid:\n${z.prettifyError(parsed.error)}`,
    );
  }
  const set = parsed.data;
  const problems: string[] = [];
  if (set.id !== id) problems.push(`its id is "${set.id}"`);
  for (const key of ["id", "product", "url"] as const) {
    const seen = new Set<string>();
    for (const page of set.pages) {
      const value = page[key].toLowerCase();
      if (seen.has(value)) problems.push(`${key} ${page[key]} repeats`);
      seen.add(value);
    }
  }
  for (const page of set.pages) {
    if (isReadable(page) && sha256(page.content) !== page.sha256) {
      problems.push(`${page.id}'s content does not match its sha256`);
    }
  }
  if (problems.length) {
    throw new Error(
      `agent/sources/${id}.json is inconsistent:\n- ${problems.join("\n- ")}`,
    );
  }
  return set;
}

/** Pages by id, in the order the case lists them. Unknown ids are a fixture error. */
export function pagesFor(
  set: FrozenSourceSet,
  ids: readonly string[],
): FrozenPage[] {
  return ids.map((id) => {
    const page = set.pages.find((candidate) => candidate.id === id);
    if (!page) throw new Error(`${set.id} has no page ${id}`);
    return page;
  });
}

/** One page read through the frozen reader, as the harness served it. */
export type FrozenRead = { url: string; status: number; pageId: string | null };

/**
 * Answer a hosted-reader request for a frozen page, in the reader's JSON shape, or null when the
 * request is not for the reader. A page outside the set is a 404, as an unknown address would be.
 */
export function frozenReaderResponse(
  set: FrozenSourceSet,
  requestUrl: string,
): { response: Response; read: FrozenRead } | null {
  if (!requestUrl.startsWith(FROZEN_READER_PREFIX)) return null;
  const target = requestUrl.slice(FROZEN_READER_PREFIX.length);
  const page = set.pages.find(
    (candidate) => normalizeUrl(candidate.url) === normalizeUrl(target),
  );
  if (!page || !isReadable(page)) {
    const status = page && !isReadable(page) ? page.access.status : 404;
    return {
      response: new Response(
        JSON.stringify({ code: status, message: "Frozen page unavailable" }),
        { status, headers: { "Content-Type": "application/json" } },
      ),
      read: { url: target, status, pageId: page?.id ?? null },
    };
  }
  return {
    response: new Response(
      JSON.stringify({
        code: 200,
        data: { title: page.title, url: page.url, content: page.content },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
    read: { url: target, status: 200, pageId: page.id },
  };
}

export function normalizeUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    url.hash = "";
    return url.href.replace(/\/$/, "");
  } catch {
    return value.trim();
  }
}

const cents = (amount: number) => Math.round(amount * 100) / 100;

/** A plan's monthly cost for `seats` people, or null when the rule does not cover that many. */
export function monthlyCost(rule: PricingRule, seats: number): number | null {
  switch (rule.kind) {
    case "per_seat":
      return cents(rule.per_seat * seats);
    case "flat":
      return seats <= rule.up_to ? cents(rule.price) : null;
    case "base_plus_seats":
      return cents(rule.base + Math.max(0, seats - rule.included) * rule.per_extra);
    case "minimum_seats":
      return cents(rule.per_seat * Math.max(seats, rule.minimum));
  }
}

/** One row of the comparison an ideal answer gives, recomputed from the frozen facts. */
export type ExpectedRow = {
  pageId: string;
  product: string;
  url: string;
  /** Null when the page cannot be read, so the price is unknown. */
  monthly: { amount: number; currency: "USD" | "EUR" } | null;
  /** The annual-commitment cost per month, which a monthly answer must not use. */
  annualAsMonthly: number | null;
  trial: SourceFacts["trial"] | null;
};

/** The comparison table the frozen evidence supports for `seats` people. */
export function expectedComparison(
  set: FrozenSourceSet,
  pageIds: readonly string[],
  seats: number,
): ExpectedRow[] {
  return pagesFor(set, pageIds).map((page) => {
    if (!isReadable(page)) {
      return {
        pageId: page.id,
        product: page.product,
        url: page.url,
        monthly: null,
        annualAsMonthly: null,
        trial: null,
      };
    }
    const amount = monthlyCost(page.facts.monthly, seats);
    return {
      pageId: page.id,
      product: page.product,
      url: page.url,
      monthly:
        amount === null ? null : { amount, currency: page.facts.currency },
      annualAsMonthly: monthlyCost(page.facts.annual, seats),
      trial: page.facts.trial,
    };
  });
}

/** Search results pointing at the frozen pages, in the shape `search_web` returns. */
export function frozenSearchResults(
  set: FrozenSourceSet,
  pageIds: readonly string[],
): Array<{ title: string; url: string; snippet: string }> {
  return pagesFor(set, pageIds).map((page) => ({
    title: page.title,
    url: page.url,
    snippet: `${page.product} plans and prices.`,
  }));
}
