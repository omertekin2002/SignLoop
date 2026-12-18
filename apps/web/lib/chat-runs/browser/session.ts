import { createHash } from "node:crypto";
import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
import type { NewCapture } from "../artifacts";
import { reserveUsage, type TaskUsage } from "../budget";
import { cleanPassage, cleanTitle, publicUrl } from "../research";
import { clip } from "../text";
import type { RunAction } from "../types";
import { MAX_SCREENSHOT } from "./png";
import { messages, type BrowserMessage } from "./messages";
import {
  actInput,
  browserReceipt,
  captureSteps,
  OPTION_REF,
  openInput,
  SESSION_LIMITS,
  SESSION_TOOLS,
  type AddressGuard,
  type BrowserReceipt,
  type CaptureSteps,
  type Fingerprint,
  type PathStep,
  type SessionResult,
  type SessionStep,
  type SessionTool,
  type Step,
  type StepState,
} from "./session-types";

// The pure half of open-web browser sessions (WP4 §2.3, §2.4, §2.7, §2.8): which sessions a run
// has, what a call may do and costs, the labels and state of a capture, the receipt, the
// model-facing output and the `browser` evidence block. No I/O and no environment.

const KiB = 1024;

/** What every session call reserves: one VM and what a capture stores (the screenshot, a passage
 * of up to 12,000 characters, the receipt, the steps and the address). */
export const SESSION_BASE: Readonly<Partial<TaskUsage>> = Object.freeze({
  sandboxSeconds: SESSION_LIMITS.vmSeconds,
  storedBytes: MAX_SCREENSHOT + 160 * KiB,
});

export const isSessionTool = (tool: string): tool is SessionTool =>
  (SESSION_TOOLS as readonly string[]).includes(tool);

/** The refusals a call can meet before any fetch or launch. */
export type SessionRefusal = Extract<
  BrowserMessage,
  | "invalid"
  | "missing"
  | "blocked"
  | "steps"
  | "onePage"
  | "notPublic"
  | "privateText"
  | "allowance"
>;

// ---------------------------------------------------------------------------------------------
// Sessions and observations

export type Observation = {
  /** Counts the session's succeeded calls from 1, in (batch, ordinal) order. */
  number: number;
  action: RunAction;
  receipt: BrowserReceipt;
};
export type Session = {
  /** The `browser_open` action's ID. */
  id: string;
  /** Valid observations, oldest first. A succeeded call whose receipt does not match keeps its
   * number but is not listed. */
  observations: Observation[];
  /** Succeeded calls so far; the next call's observation is `count + 1`. */
  count: number;
};

const order = (a: RunAction, b: RunAction) =>
  a.batch - b.batch || a.ordinal - b.ordinal;

/** The session a stored session action belongs to. */
export function sessionOf(action: Pick<RunAction, "id" | "tool" | "input">) {
  if (action.tool === "browser_open") return action.id;
  if (action.tool === "browser_act")
    return actInput.safeParse(action.input).data?.session;
  return undefined;
}

/** The run's sessions: each succeeded `browser_open` whose `browser-v2` receipt is valid starts
 * one, of any goal version. A failed call consumes no number. */
export function sessionsOf(actions: readonly RunAction[]): Session[] {
  const sessions = new Map<string, Session>();
  for (const action of actions
    .filter((a) => a.state === "succeeded" && isSessionTool(a.tool))
    .sort(order)) {
    const id = sessionOf(action);
    if (!id) continue;
    let session = sessions.get(id);
    if (action.tool === "browser_open") {
      if (session) continue;
      session = { id, observations: [], count: 0 };
      sessions.set(id, session);
    } else if (!session) continue;
    const number = ++session.count;
    const receipt = browserReceipt.safeParse(action.receipt).data;
    if (receipt?.session === id && receipt.observation === number)
      session.observations.push({ number, action, receipt });
  }
  return [...sessions.values()].filter(
    (s) => s.observations[0]?.number === 1,
  );
}

type ReceiptDocument = BrowserReceipt["documents"][number];

/** Every document a receipt of this run froze, by its final and its requested address. */
function frozenDocuments(sessions: readonly Session[]) {
  const known = new Map<string, ReceiptDocument>();
  for (const session of sessions)
    for (const { receipt } of session.observations)
      for (const document of receipt.documents) {
        if (!known.has(document.url)) known.set(document.url, document);
        if (!known.has(document.requested))
          known.set(document.requested, document);
      }
  return known;
}

// ---------------------------------------------------------------------------------------------
// Names

const BILLING_NAME =
  /^(?:(?:pay|bill(?:ed)?) )?(?:monthly|annual(?:ly)?|yearly)(?: billing)?$/i;
const DENIED_NAME =
  /\b(?:buy|purchase|check ?out|order|pay|subscribe|sign ?up|register|join|log ?in|sign ?in|log ?out|sign ?out|submit|send|share|delete|remove|unsubscribe|upgrade|downgrade|cancel|start(?: (?:a|your|my))?(?: free)? trial|try (?:it )?(?:for )?free|get started|request(?: an?)? (?:demo|quote|call)|book|contact|talk to|add to (?:cart|basket|bag)|download|install|accept|agree|allow|consent|apply|redeem|claim|confirm|continue to|proceed)\b/i;

const normalName = (name: string) =>
  name.normalize("NFC").replace(/\s+/g, " ").trim();

/** A control that could start a purchase, sign-in or other change. Billing names are exempt.
 * Such controls are never offered, and a step naming one is refused (`blocked`). */
export function deniedName(name: string) {
  const text = normalName(name);
  return !BILLING_NAME.test(text) && DENIED_NAME.test(text);
}

/** A page-supplied name in a label: whitespace collapsed, controls removed, at most 48
 * characters plus "…". */
export function labelName(name: string) {
  const text = normalName(name.replace(/[\p{Cc}\p{Cf}]/gu, " "));
  return text.length > SESSION_LIMITS.labelName
    ? clip(text, SESSION_LIMITS.labelName).trimEnd() + "…"
    : text;
}

const quoted = (name: string) => "“" + labelName(name) + "”";

// ---------------------------------------------------------------------------------------------
// Labels and state

export type LabelInput =
  | { kind: "open"; requested?: string; url?: string }
  | { kind: "follow"; text?: string }
  | { kind: "click"; name?: string; state?: StepState }
  | { kind: "choose"; name?: string; option?: string }
  | { kind: "scroll"; name?: string; direction?: "down" | "up" | "top" };

/** The owner-facing label of one step (WP4 §2.4, exact). */
export function stepLabel(step: LabelInput): string {
  switch (step.kind) {
    case "open": {
      const from = step.requested ? publicUrl(step.requested) : null;
      if (!from || !step.url || from.href === step.url)
        return "Opened the page";
      const path =
        from.pathname.length > 40
          ? clip(from.pathname, 39) + "…"
          : from.pathname;
      return `Opened the page (redirected from ${from.host}${path})`;
    }
    case "follow":
      return step.text && labelName(step.text)
        ? "Followed " + quoted(step.text)
        : "Followed a link";
    case "click": {
      const name = quoted(step.name ?? "");
      switch (step.state) {
        case "selected":
          return "Selected " + name;
        case "cleared":
          return "Cleared " + name;
        case "on":
          return "Turned on " + name;
        case "off":
          return "Turned off " + name;
        case "expanded":
          return "Expanded " + name;
        case "collapsed":
          return "Collapsed " + name;
        default:
          return "Pressed " + name;
      }
    }
    case "choose": {
      const option = quoted(step.option ?? "");
      return step.name && labelName(step.name)
        ? `Chose ${option} in ${quoted(step.name)}`
        : `Chose ${option}`;
    }
    case "scroll":
      return step.direction === "down"
        ? "Scrolled down"
        : step.direction === "up"
          ? "Scrolled up"
          : step.direction === "top"
            ? "Scrolled to the top"
            : "Scrolled to " + quoted(step.name ?? "");
  }
}

/** `browser_state`: the billing label when exactly one billing control is selected (Phase D's
 * labels, so `requiredViews` keeps working), else the last step's label, else the page as
 * opened. */
export function captureState(
  billing: "monthly" | "annual" | null,
  path: readonly Pick<PathStep, "kind" | "label">[],
) {
  if (billing === "monthly") return "Monthly billing selected";
  if (billing === "annual") return "Annual billing selected";
  const last = path.at(-1);
  return last && last.kind !== "open" ? last.label : "Public page as opened";
}

/** The page's `Math.random` seed for a session (32 bits, stable across replays). */
export function sessionSeed(session: string) {
  return parseInt(
    createHash("sha256").update(session).digest("hex").slice(0, 8),
    16,
  );
}

// ---------------------------------------------------------------------------------------------
// Resolving a call

/** A document on the call's path, in order: the opened page, then each followed page. */
export type PlannedDocument = {
  /** The address asked for: the opened URL or the link's URL, normalized. */
  requested: string;
  /** The frozen document's final URL; unknown for the call's new document until it is fetched. */
  url?: string;
  /** A receipt of this run froze it. */
  known: boolean;
  /** Known documents: as their receipt recorded them. */
  digest?: string;
  hops?: number;
};

export type SessionPlan = {
  tool: SessionTool;
  session: string;
  /** The call's new observation number. */
  observation: number;
  /** `browser_act`: the session's fixed clock, from its receipts. */
  time?: number;
  /** `browser_act`: the observation the call continues from. */
  from?: Observation;
  /** The recorded steps the VM replays first. */
  replayed: PathStep[];
  /** The call's new steps; `browser_open` starts with its `open`. The new document's `url` is
   * set once it is fetched. */
  steps: SessionStep[];
  /** The path's documents, replayed ones first. */
  documents: PlannedDocument[];
  /** The index in `documents` of the one document no receipt froze. */
  fresh?: number;
  /** Model-supplied names and option labels, for the egress guard. */
  names: string[];
  /** Addresses the call requests or follows (the open URL as written), for `sessionAddress`. */
  addresses: string[];
};

type Resolved = SessionPlan | { refusal: SessionRefusal };
const refuse = (refusal: SessionRefusal) => ({ refusal });

type Ref = { observation: number; kind: "c" | "l" | "h"; index: number };
function parseRef(ref: string): Ref {
  const [observation, rest] = ref.split(".") as [string, string];
  return {
    observation: Number(observation),
    kind: rest[0] as Ref["kind"],
    index: Number(rest.slice(1)),
  };
}
const isOptionRef = (option?: string): option is string =>
  !!option && OPTION_REF.test(option);

/** The field combinations WP4 §2.4 allows; `opening` steps cannot use refs. */
function validShape(step: Step, opening: boolean) {
  const named = step.role !== undefined || step.name !== undefined;
  if (named && (step.role === undefined || step.name === undefined))
    return false;
  if (opening && (step.ref !== undefined || isOptionRef(step.option)))
    return false;
  const kind = step.ref ? parseRef(step.ref).kind : undefined;
  const targets = Number(!!step.ref) + Number(named);
  switch (step.action) {
    case "click":
      return (
        targets === 1 &&
        (!step.ref || kind === "c") &&
        step.option === undefined &&
        step.direction === undefined &&
        step.url === undefined
      );
    case "choose":
      return (
        targets === 1 &&
        (!step.ref || kind === "c") &&
        (!named || step.role === "combobox") &&
        step.option !== undefined &&
        (!isOptionRef(step.option) ||
          (!!step.ref && step.option.startsWith(step.ref + ".o"))) &&
        step.direction === undefined &&
        step.url === undefined
      );
    case "scroll":
      return (
        targets + Number(step.direction !== undefined) === 1 &&
        (!step.ref || kind === "c" || kind === "h") &&
        step.option === undefined &&
        step.url === undefined
      );
    case "follow":
      return (
        Number(!!step.ref) + Number(step.url !== undefined) === 1 &&
        !named &&
        (!step.ref || kind === "l") &&
        step.option === undefined &&
        step.direction === undefined
      );
  }
}

/** Plans a call against the run's sessions: limits, the denylist, refs and `from`, follow targets
 * and the one new document. With a guard it also refuses model-supplied names (`invalid`) and
 * addresses (`notPublic`, `privateText`) the egress guard flags. */
export function resolveCall(
  action: Pick<RunAction, "id" | "tool" | "input">,
  sessions: readonly Session[],
  guard?: AddressGuard,
): Resolved {
  const plan = planCall(action, sessions);
  if ("refusal" in plan || !guard) return plan;
  const flagged = screenCall(plan, guard);
  return flagged ? refuse(flagged) : plan;
}

/** The egress checks a plan still needs at run time. */
export function screenCall(
  plan: SessionPlan,
  guard: AddressGuard,
): SessionRefusal | undefined {
  if (plan.names.some((name) => guard.check(name))) return "invalid";
  for (const address of plan.addresses) {
    const url = publicUrl(address);
    if (!url) return "notPublic";
    if (guard.check(address) || guard.check(url.href)) return "privateText";
  }
  return undefined;
}

function planCall(
  action: Pick<RunAction, "id" | "tool" | "input">,
  sessions: readonly Session[],
): Resolved {
  if (!isSessionTool(action.tool)) return refuse("invalid");
  const known = frozenDocuments(sessions);
  const names: string[] = [];
  const addresses: string[] = [];
  let steps: Step[];
  let session: Session | undefined;
  let from: Observation | undefined;
  const documents: PlannedDocument[] = [];
  const planned: SessionStep[] = [];
  let observation: number;
  let fresh: number | undefined;
  /** Adds a path document; refuses a second new one. */
  const addDocument = (requested: string) => {
    const frozen = known.get(requested);
    if (frozen) {
      documents.push({
        requested,
        url: frozen.url,
        known: true,
        digest: frozen.digest,
        hops: frozen.hops,
      });
      return true;
    }
    const earlier = fresh === undefined ? undefined : documents[fresh];
    if (earlier && earlier.requested !== requested) return false;
    documents.push({ requested, known: false });
    fresh ??= documents.length - 1;
    return true;
  };
  if (action.tool === "browser_open") {
    const data = openInput.safeParse(action.input).data;
    if (!data) return refuse("invalid");
    steps = data.steps ?? [];
    if (steps.some((step) => !validShape(step, true))) return refuse("invalid");
    const url = publicUrl(data.url);
    if (!url) return refuse("notPublic");
    addresses.push(data.url);
    observation = 1;
    addDocument(url.href);
    planned.push({
      kind: "open",
      observation,
      url: documents[0]!.url,
      requested: url.href,
    });
    session = { id: action.id, observations: [], count: 0 };
  } else {
    const data = actInput.safeParse(action.input).data;
    if (!data) return refuse("invalid");
    steps = data.steps;
    if (steps.some((step) => !validShape(step, false)))
      return refuse("invalid");
    session = sessions.find((s) => s.id === data.session);
    if (!session) return refuse("invalid");
    const referenced = new Set(
      steps.flatMap((step) => [
        ...(step.ref ? [parseRef(step.ref).observation] : []),
        ...(isOptionRef(step.option)
          ? [parseRef(step.option).observation]
          : []),
      ]),
    );
    if (referenced.size > 1) return refuse("invalid");
    const [byRef] = referenced;
    if (data.from !== undefined && byRef !== undefined && byRef !== data.from)
      return refuse("invalid");
    const number = data.from ?? byRef ?? session.observations.at(-1)!.number;
    from = session.observations.find((o) => o.number === number);
    if (!from) return refuse("invalid");
    observation = session.count + 1;
    if (observation > SESSION_LIMITS.observationsPerSession)
      return refuse("steps");
    for (const document of from.receipt.documents)
      documents.push({
        requested: document.requested,
        url: document.url,
        known: true,
        digest: document.digest,
        hops: document.hops,
      });
  }
  const menu = from?.receipt.menu;
  for (const step of steps) {
    const target = step.ref ? parseRef(step.ref) : undefined;
    let fingerprint: Fingerprint | undefined;
    let option: PathStep["option"];
    if (target && menu) {
      const ref = step.ref!;
      if (target.kind === "l") {
        const link = menu.links.find((l) => l.ref === ref);
        if (!link) return refuse("missing");
        fingerprint = { url: link.url, text: link.text, nth: link.nth };
      } else if (target.kind === "h") {
        const section = menu.sections.find((s) => s.ref === ref);
        if (!section) return refuse("missing");
        fingerprint = { role: "heading", name: section.name, nth: section.nth };
      } else {
        const control = menu.controls.find((c) => c.ref === ref);
        if (!control) return refuse("missing");
        if (deniedName(control.name)) return refuse("blocked");
        if (step.action === "choose" && control.role !== "combobox")
          return refuse("invalid");
        fingerprint = {
          role: control.role,
          name: control.name,
          nth: control.nth,
        };
        if (isOptionRef(step.option)) {
          const chosen = control.options?.find((o) => o.ref === step.option);
          if (!chosen) return refuse("missing");
          if (deniedName(chosen.label)) return refuse("blocked");
          option = { index: chosen.index };
        }
      }
    } else if (step.role && step.name) {
      if (deniedName(step.name)) return refuse("blocked");
      names.push(step.name);
      fingerprint = { role: step.role, name: step.name, nth: null };
    }
    if (step.action === "choose" && !option) {
      const label = step.option!;
      if (deniedName(label)) return refuse("blocked");
      names.push(label);
      option = { label };
    }
    if (step.action === "follow") {
      const raw =
        fingerprint && "url" in fingerprint ? fingerprint.url : step.url!;
      const url = publicUrl(raw);
      if (!url) return refuse("notPublic");
      addresses.push(raw);
      if (!fingerprint) fingerprint = { url: url.href, nth: null };
      if (!addDocument(url.href)) return refuse("onePage");
      planned.push({
        kind: "follow",
        observation,
        target: fingerprint,
        url: documents.at(-1)!.url,
        requested: url.href,
      });
      continue;
    }
    planned.push({
      kind: step.action,
      observation,
      ...(fingerprint ? { target: fingerprint } : {}),
      ...(option ? { option } : {}),
      ...(step.direction ? { direction: step.direction } : {}),
    });
  }
  const replayed = from ? from.receipt.path : [];
  const moves =
    [...replayed, ...planned].filter((s) => s.kind !== "open").length;
  if (
    moves > SESSION_LIMITS.stepsPerPath ||
    documents.length > SESSION_LIMITS.documentsPerPath
  )
    return refuse("steps");
  return {
    tool: action.tool,
    session: session.id,
    observation,
    ...(from ? { time: from.receipt.time, from } : {}),
    replayed,
    steps: planned.map(({ url, ...step }) => (url ? { ...step, url } : step)),
    documents,
    ...(fresh !== undefined ? { fresh } : {}),
    names,
    addresses,
  };
}

export type SessionAmount =
  | { amount: Partial<TaskUsage>; plan: SessionPlan; refusal?: undefined }
  | { amount: Partial<TaskUsage>; refusal: SessionRefusal; plan?: undefined };

/** What a call reserves, from receipts only, so the claim and the call plan the same work: the
 * base amount, plus one page read when it needs a document no receipt froze. A refusal, or an
 * amount that does not fit, reserves nothing (`allowance` for the latter). */
export function sessionAmount(
  action: Pick<RunAction, "id" | "tool" | "input">,
  actions: readonly RunAction[],
  usage: TaskUsage,
): SessionAmount {
  const resolved = resolveCall(action, sessionsOf(actions));
  if ("refusal" in resolved) return { amount: {}, refusal: resolved.refusal };
  const amount: Partial<TaskUsage> = {
    ...SESSION_BASE,
    ...(resolved.fresh !== undefined ? { pageReads: 1 } : {}),
  };
  if (!reserveUsage(usage, amount))
    return { amount: {}, refusal: "allowance" };
  return { amount, plan: resolved };
}

// ---------------------------------------------------------------------------------------------
// Observations: receipt, capture and output

export type SessionSuccess = Extract<SessionResult, { final: unknown }>;
type Final = SessionSuccess["final"];
type ReceiptMenu = BrowserReceipt["menu"];

/** A path document when the observation is saved. */
export type ObservedDocument = {
  url: string;
  requested: string;
  digest: string;
  hops: number;
  /** Entries of its resource list now. */
  resources: number;
};

export type MenuControl = {
  ref: string;
  role: string;
  name: string;
  state?: string;
  options?: { ref: string; label: string; selected?: true }[];
};
export type MenuLink = { ref: string; text: string; url: string };
export type MenuSection = { ref: string; name: string };
export type SessionMenu = {
  controls: MenuControl[];
  links: MenuLink[];
  sections: MenuSection[];
  more?: { controls?: number; links?: number; sections?: number };
  excerpt?: string;
};

/** The model-facing result of a call. App-controlled fields come first; page text is fenced. */
export type SessionOutput = {
  sourceId: string;
  session: string;
  observation: number;
  url: string;
  screenshot: true;
  summary: string;
  stopped?: { step: number; reason: string };
  menu: string;
};

type Item = { kind: "control" | "link" | "section"; index: number };
type Offer = { controls: number[]; links: number[]; sections: number[] };

const display = (text: string, max: number) =>
  text.length > max ? clip(text, max - 1) + "…" : text;

function controlState(control: Final["controls"][number]) {
  const parts = [
    control.selected === undefined
      ? ""
      : control.selected
        ? "selected"
        : "not selected",
    control.checked === undefined
      ? ""
      : control.checked
        ? "checked"
        : "not checked",
    control.expanded === undefined
      ? ""
      : control.expanded
        ? "expanded"
        : "collapsed",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : undefined;
}

/** What may be offered, in the order WP4 §2.3 fills the menu: controls in view, links in view,
 * other controls, sections, other links. Denied controls are never offered. */
function offerable(final: Final): Item[] {
  const controls = final.controls
    .map((control, index) => ({ control, index }))
    .filter(({ control }) => !deniedName(control.name));
  const links = final.links.map((link, index) => ({ link, index }));
  return [
    ...controls
      .filter(({ control }) => control.inView)
      .map(({ index }) => ({ kind: "control" as const, index })),
    ...links
      .filter(({ link }) => link.inView)
      .map(({ index }) => ({ kind: "link" as const, index })),
    ...controls
      .filter(({ control }) => !control.inView)
      .map(({ index }) => ({ kind: "control" as const, index })),
    ...final.headings.map((_, index) => ({
      kind: "section" as const,
      index,
    })),
    ...links
      .filter(({ link }) => !link.inView)
      .map(({ index }) => ({ kind: "link" as const, index })),
  ];
}

const LIMIT: Record<Item["kind"], number> = {
  control: SESSION_LIMITS.menuControls,
  link: SESSION_LIMITS.menuLinks,
  section: SESSION_LIMITS.menuSections,
};
const KEY = { control: "controls", link: "links", section: "sections" } as const;

function renderMenu(
  final: Final,
  observation: number,
  offer: Offer,
  items: readonly Item[],
  excerpt: string,
): SessionMenu {
  const sorted = (indices: number[]) => [...indices].sort((a, b) => a - b);
  const more: NonNullable<SessionMenu["more"]> = {};
  for (const kind of ["control", "link", "section"] as const) {
    const left =
      items.filter((item) => item.kind === kind).length -
      offer[KEY[kind]].length;
    if (left) more[KEY[kind]] = left;
  }
  return {
    controls: sorted(offer.controls).map((index) => {
      const control = final.controls[index]!;
      const ref = `${observation}.c${index + 1}`;
      const state = controlState(control);
      return {
        ref,
        role: control.role,
        name: control.name,
        ...(state ? { state } : {}),
        ...(control.options
          ? {
              options: control.options.map((option, o) => ({
                ref: `${ref}.o${o + 1}`,
                label: option.label,
                ...(option.selected ? { selected: true as const } : {}),
              })),
            }
          : {}),
      };
    }),
    links: sorted(offer.links).map((index) => {
      const link = final.links[index]!;
      return {
        ref: `${observation}.l${index + 1}`,
        text: display(link.text, SESSION_LIMITS.menuLinkText),
        url: display(link.url, SESSION_LIMITS.menuLinkUrl),
      };
    }),
    sections: sorted(offer.sections).map((index) => ({
      ref: `${observation}.h${index + 1}`,
      name: final.headings[index]!.name,
    })),
    ...(Object.keys(more).length ? { more } : {}),
    excerpt,
  };
}

function receiptMenu(final: Final, observation: number, offer: Offer) {
  const sorted = (indices: number[]) => [...indices].sort((a, b) => a - b);
  return {
    controls: sorted(offer.controls).map((index) => {
      const control = final.controls[index]!;
      const ref = `${observation}.c${index + 1}`;
      return {
        ref,
        role: control.role,
        name: control.name,
        nth: control.nth,
        ...(control.options
          ? {
              options: control.options.map((option, o) => ({
                ref: `${ref}.o${o + 1}`,
                label: option.label,
                index: o,
              })),
            }
          : {}),
      };
    }),
    links: sorted(offer.links).map((index) => {
      const link = final.links[index]!;
      return {
        ref: `${observation}.l${index + 1}`,
        url: link.url,
        text: link.text,
        nth: link.nth,
      };
    }),
    sections: sorted(offer.sections).map((index) => {
      const heading = final.headings[index]!;
      return {
        ref: `${observation}.h${index + 1}`,
        name: heading.name,
        nth: heading.nth,
      };
    }),
  } satisfies ReceiptMenu;
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export type SummaryInput = {
  location: string;
  title: string;
  state: string;
  steps: readonly string[];
};

/** The model-facing output of an observation. The header and summary normally fit the
 * 1,500-character excerpt the history keeps; the menu appears in full in the `browser` block. */
export function observationOutput(
  header: Pick<SessionOutput, "sourceId" | "session" | "observation" | "url">,
  summary: SummaryInput,
  menu: SessionMenu,
  stopped?: number,
): SessionOutput {
  return {
    ...header,
    screenshot: true,
    summary: fenceUntrusted(
      JSON.stringify({
        location: display(summary.location, 300),
        title: display(summary.title, SESSION_LIMITS.summaryTitle),
        state: summary.state,
        steps: summary.steps,
      }),
    ),
    ...(stopped ? { stopped: { step: stopped, reason: messages.missing } } : {}),
    menu: fenceUntrusted(JSON.stringify(menu)),
  };
}

export type ObservationInput = {
  plan: SessionPlan;
  /** The plan's documents as saved, aligned with `plan.documents`. */
  documents: readonly ObservedDocument[];
  result: SessionSuccess;
  screenshot: Buffer;
  sourceId: string;
  time: number;
  fetched: BrowserReceipt["fetched"];
};
export type BuiltObservation = {
  receipt: BrowserReceipt;
  capture: NewCapture;
  output: SessionOutput;
  message: string;
};

/** The model-facing step number (1-based among the call's new steps) for a 0-based path index,
 * or undefined for the implicit open and replayed steps. */
export function modelStep(plan: SessionPlan, pathIndex: number) {
  const first = plan.replayed.length + (plan.tool === "browser_open" ? 1 : 0);
  return pathIndex >= first ? pathIndex - first + 1 : undefined;
}

/** Turns a validated VM result into the capture, its `browser-v2` receipt and the output, all
 * bounded (receipt ≤ 96 KiB, output ≤ 16 KiB, menu ≤ 12,000 characters). */
export function buildObservation(
  input: ObservationInput,
): BuiltObservation | { refusal: "large" | "replay" | "unavailable" } {
  const { plan, result } = input;
  const { final } = result;
  const replayed = plan.replayed.length;
  const executed = result.steps.length;
  const total = replayed + plan.steps.length;
  if (
    executed < Math.max(replayed, plan.tool === "browser_open" ? 1 : 0) ||
    executed > total ||
    (result.stopped
      ? result.stopped.step !== executed || executed === total
      : executed !== total)
  )
    return { refusal: "unavailable" };
  if (
    plan.replayed.some(
      (step, index) => result.steps[index]!.signature !== step.signature,
    )
  )
    return { refusal: "replay" };
  let documentCount = replayed
    ? plan.replayed.filter((s) => s.kind === "open" || s.kind === "follow")
        .length
    : 0;
  const executedNew = plan.steps.slice(0, executed - replayed);
  documentCount += executedNew.filter(
    (s) => s.kind === "open" || s.kind === "follow",
  ).length;
  const documents = input.documents.slice(0, documentCount);
  if (
    !documents.length ||
    documents.length !== documentCount ||
    documents.at(-1)!.url !== final.url
  )
    return { refusal: "unavailable" };
  const counts = documents.map((d) => d.resources);
  let document = replayed
    ? plan.replayed.filter((s) => s.kind === "open" || s.kind === "follow")
        .length - 1
    : -1;
  const added: PathStep[] = [];
  for (const [offset, step] of executedNew.entries()) {
    const vm = result.steps[replayed + offset]!;
    if (step.kind === "open" || step.kind === "follow") document++;
    const saved = documents[document]!;
    const label = stepLabel(
      step.kind === "open"
        ? { kind: "open", requested: saved.requested, url: saved.url }
        : step.kind === "follow"
          ? {
              kind: "follow",
              text:
                vm.name ??
                (step.target && "text" in step.target
                  ? step.target.text
                  : undefined),
            }
          : step.kind === "click"
            ? {
                kind: "click",
                name: vm.name ?? targetName(step.target),
                state: vm.state,
              }
            : step.kind === "choose"
              ? {
                  kind: "choose",
                  name: vm.name ?? targetName(step.target),
                  option: vm.option ?? step.option?.label,
                }
              : {
                  kind: "scroll",
                  name: vm.name ?? targetName(step.target),
                  direction: step.direction,
                },
    );
    added.push({
      kind: step.kind,
      label,
      signature: vm.signature,
      observation: plan.observation,
      ...(step.target ? { target: step.target } : {}),
      ...(step.option ? { option: step.option } : {}),
      ...(step.direction ? { direction: step.direction } : {}),
      ...(step.kind === "open" || step.kind === "follow"
        ? { url: saved.url, requested: step.requested ?? saved.requested }
        : {}),
      resources: counts,
    });
  }
  const path = [...plan.replayed, ...added];
  const state = captureState(final.billing, path);
  const { passage } = cleanPassage(final.text);
  if (!passage) return { refusal: "unavailable" };
  let host: string;
  try {
    host = new URL(final.url).hostname;
  } catch {
    return { refusal: "unavailable" };
  }
  const title = cleanTitle(final.title, host);
  const stopped = result.stopped
    ? modelStep(plan, result.stopped.step)
    : undefined;
  if (result.stopped && !stopped) return { refusal: "unavailable" };
  const header = {
    sourceId: input.sourceId,
    session: plan.session,
    observation: plan.observation,
    url: final.url,
  };
  const summary = {
    location: final.location,
    title,
    state,
    steps: path.map((s) => s.label),
  };
  const excerpt = clip(passage, SESSION_LIMITS.excerptCharacters);
  const items = offerable(final);
  const offer: Offer = { controls: [], links: [], sections: [] };
  const fits = (candidate: Offer) => {
    const output = observationOutput(
      header,
      summary,
      renderMenu(final, plan.observation, candidate, items, excerpt),
      stopped,
    );
    return (
      output.menu.length <= SESSION_LIMITS.menuCharacters &&
      bytes(output) <= SESSION_LIMITS.outputBytes
    );
  };
  if (!fits(offer)) return { refusal: "large" };
  for (const item of items) {
    const list = offer[KEY[item.kind]];
    if (list.length >= LIMIT[item.kind]) continue;
    list.push(item.index);
    if (!fits(offer)) list.pop();
  }
  const screenshotDigest = createHash("sha256")
    .update(input.screenshot)
    .digest("hex");
  const receiptFor = (candidate: Offer): BrowserReceipt => ({
    kind: "browser-v2",
    session: plan.session,
    observation: plan.observation,
    sourceId: input.sourceId,
    url: final.url,
    location: final.location,
    state,
    billing: final.billing,
    time: input.time,
    path,
    documents: documents.map(({ url, requested, digest, hops, resources }) => ({
      url,
      requested,
      digest,
      hops,
      resources,
    })),
    menu: receiptMenu(final, plan.observation, candidate),
    screenshotDigest,
    fetched: input.fetched,
    sends: result.steps.map((s) => s.sends),
    ...(stopped ? { stopped: { step: stopped, reason: "missing" as const } } : {}),
  });
  // Trim the offered refs links first, then sections, then controls, until the receipt fits.
  let receipt = receiptFor(offer);
  while (bytes(receipt) > SESSION_LIMITS.receiptBytes) {
    const list = offer.links.length
      ? offer.links
      : offer.sections.length
        ? offer.sections
        : offer.controls;
    if (!list.length) return { refusal: "large" };
    list.pop();
    receipt = receiptFor(offer);
  }
  const parsed = browserReceipt.safeParse(receipt);
  if (!parsed.success) return { refusal: "unavailable" };
  const output = observationOutput(
    header,
    summary,
    renderMenu(final, plan.observation, offer, items, excerpt),
    stopped,
  );
  const moved = added.filter((s) => s.kind !== "open").length;
  const capture: NewCapture = {
    id: input.sourceId,
    url: final.url,
    title,
    status: 200,
    passage,
    browserState: state,
    screenshot: input.screenshot,
    browserSession: plan.session,
    browserLocation: final.location,
    browserSteps: captureSteps(path),
  };
  return {
    receipt: parsed.data,
    capture,
    output,
    message: !moved
      ? "Captured a public page and its visible state"
      : moved === 1
        ? "Captured the page after 1 step"
        : `Captured the page after ${moved} steps`,
  };
}

function targetName(target?: Fingerprint) {
  return target && "name" in target ? target.name : undefined;
}

// ---------------------------------------------------------------------------------------------
// The `browser` evidence block (F1)

const [UNTRUSTED_BEGIN, UNTRUSTED_END] = fenceUntrusted("\u0000").split(
  "\n\u0000\n",
) as [string, string];

/** The JSON a stored output fenced, or undefined. */
function unfence(text: unknown): unknown {
  if (
    typeof text !== "string" ||
    !text.startsWith(UNTRUSTED_BEGIN + "\n") ||
    !text.endsWith("\n" + UNTRUSTED_END)
  )
    return undefined;
  try {
    return JSON.parse(
      text.slice(UNTRUSTED_BEGIN.length + 1, -UNTRUSTED_END.length - 1),
    );
  } catch {
    return undefined;
  }
}

function storedMenu(result: unknown) {
  if (!result || typeof result !== "object" || !("menu" in result))
    return undefined;
  const menu = unfence(result.menu);
  if (
    !menu ||
    typeof menu !== "object" ||
    !Array.isArray((menu as SessionMenu).controls) ||
    !Array.isArray((menu as SessionMenu).links) ||
    !Array.isArray((menu as SessionMenu).sections)
  )
    return undefined;
  const { controls, links, sections, more } = menu as SessionMenu;
  return { controls, links, sections, ...(more ? { more } : {}) };
}

/** Every session's observations and the full menu of the latest observation of the two most
 * recent sessions, for the decision prompt (inside `evidenceContext`'s fence). Undefined for a
 * run without sessions, so its prompts stay byte-identical. */
export function sessionContext(actions: readonly RunAction[]) {
  const sessions = sessionsOf(actions);
  if (!sessions.length) return undefined;
  const recent = sessions
    .map((session) => ({ session, last: session.observations.at(-1)! }))
    .sort((a, b) => order(b.last.action, a.last.action))
    .slice(0, SESSION_LIMITS.sessionsShown);
  return {
    sessions: recent.map(({ session, last }, index) => {
      const menu =
        index < SESSION_LIMITS.menusShown
          ? storedMenu(last.action.result)
          : undefined;
      return {
        session: session.id,
        observations: session.observations
          .slice(-SESSION_LIMITS.observationsShown)
          .map(({ number, receipt }) => ({
            number,
            sourceId: receipt.sourceId,
            url: receipt.url,
            location: receipt.location,
            state: receipt.state,
            steps: receipt.path.map((step) => step.label),
          })),
        ...(menu ? { latest: { number: last.number, ...menu } } : {}),
      };
    }),
  };
}

/** The capture steps a receipt binds, for verification. */
export const receiptSteps = (receipt: BrowserReceipt): CaptureSteps =>
  captureSteps(receipt.path);
